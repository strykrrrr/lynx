// Resumable scanning: read a coin's history in short chunks, saving progress
// after each one, so a coin with 24 hours of trades can be read by many small
// function calls instead of one that times out.
import { scan } from "../../site/js/engine.mjs";
import {
  bundleFlows, candlesFor, devPastLaunches, helius, marketFor, parseActivity, rebuildHolders, rugcheckFor,
} from "../functions/scan.mjs";
import { gatherSocial } from "./social-fetch.mjs";
import { readJob as defaultRead, saveJob as defaultSave } from "./store.mjs";

const STEP_MS = 5_000;          // work per call, leaving room to save inside a 10s limit
const PAGE_LIMIT = 25;          // pages of history per step, at most
const FUNDERS_PER_STEP = 40;
// The whole job is saved after every step, so it has to stay small. A few
// thousand trades is plenty to judge a launch: the first minutes are what matter.
const MAX_TRADES = 6_000;
const MAX_WANTED = 150;         // wallets traced for funding

const env = (k) => globalThis.Netlify?.env?.get?.(k) ?? process.env[k];
const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export function progressOf(job) {
  if (!job) return "";
  if (job.state === "collecting")
    return `read ${job.pagesRead} pages, ${job.trades.length} trades so far`;
  if (job.state === "enriching" && job.capped)
    return `read the first ${job.trades.length} trades (enough to judge the launch), now tracing wallets`;
  if (job.state === "enriching")
    return `tracing wallets (${Object.keys(job.funders || {}).length} of ${job.wanted?.length || 0})`;
  if (job.state === "done") return "finished";
  return job.state;
}

export async function startJob({ mint, minutes = 60 }, io = {}) {
  const saveJob = io.saveJob || defaultSave;
  const id = newId();
  const job = {
    id, mint, minutes, state: "new", created: Date.now(),
    pagesRead: 0, cursor: null, trades: [], transfers: [], liquidity: [], poolCounts: {},
    funders: {}, fundedAt: {}, wanted: null, funderIndex: 0,
  };
  const ok = await saveJob(id, job);
  return ok ? job : null;
}

// One short slice of work. Call it again until state is "done" or "failed".
export async function stepJob(id, io = {}) {
  const saveJob = io.saveJob || defaultSave;
  const readJob = io.readJob || defaultRead;
  const job = await readJob(id);
  if (!job || job.state === "done" || job.state === "failed") return job;
  const key = env("HELIUS_API_KEY");
  const h = helius(key);
  const until = Date.now() + STEP_MS;

  try {
    // 1. first call: token info and the launch, which sets the replay cutoff
    if (job.state === "new") {
      const info = await h.mintInfo(job.mint);
      const first = await h.history(job.mint, 1, true, until);
      if (!first.length) throw new Error("No transactions found for this token");
      job.supply = info.supply;
      job.mintAuthority = info.mintAuthority;
      job.freezeAuthority = info.freezeAuthority;
      job.launchTs = first[0].timestamp;
      job.launchSlot = first[0].slot;
      job.dev = first[0].feePayer;
      job.asOf = job.minutes > 0 ? job.launchTs + job.minutes * 60 : Math.floor(Date.now() / 1000);
      job.state = "collecting";
      await saveJob(id, job);
      return job;
    }

    // 2. walk forward through history, a few pages at a time
    if (job.state === "collecting") {
      let pages = 0;
      while (Date.now() < until && pages < PAGE_LIMIT) {
        const page = await h.history(job.mint, 1, true, until, job.cursor);
        pages++;
        job.pagesRead++;
        if (!page.length) { job.state = "enriching"; break; }
        const { trades, transfers, counterparties, liquidity } = parseActivity(page, job.mint);
        job.liquidity = job.liquidity || [];
        for (const l of liquidity || []) if (l.ts <= job.asOf) job.liquidity.push(l);
        for (const t of trades) if (t.ts <= job.asOf) job.trades.push(t);
        for (const t of transfers) if (t.ts <= job.asOf) job.transfers.push(t);
        // count per trade, across every page, so the pool is found reliably
        for (const [w, n] of Object.entries(counterparties || {}))
          job.poolCounts[w] = (job.poolCounts[w] || 0) + n;
        job.cursor = page[page.length - 1].signature;
        const last = page[page.length - 1].timestamp;
        if (job.trades.length > MAX_TRADES) { job.capped = true; job.state = "enriching"; break; }
        if (last > job.asOf || page.length < 100) { job.state = "enriching"; break; }
      }
      await saveJob(id, job);
      return job;
    }

    // 3. trace the wallets that matter, in batches
    if (job.state === "enriching") {
      const pools = new Set(Object.entries(job.poolCounts)
        .filter(([, n]) => n >= Math.max(20, 0.05 * job.trades.length)).map(([w]) => w));
      if (!job.wanted) {
        const early = job.trades.filter((t) => t.side === "buy" && t.slot <= job.launchSlot + 1).map((t) => t.wallet);
        const sellers = job.trades.filter((t) => t.side === "sell").map((t) => t.wallet);
        job.wanted = [...new Set([job.dev, ...early, ...sellers])].filter((w) => w && !pools.has(w)).slice(0, MAX_WANTED);
      }
      const slice = job.wanted.slice(job.funderIndex, job.funderIndex + FUNDERS_PER_STEP);
      if (slice.length) {
        const { funders, fundedAt } = await h.fundings(slice);
        Object.assign(job.funders, funders);
        Object.assign(job.fundedAt, fundedAt);
        job.funderIndex += slice.length;
        await saveJob(id, job);
        return job;
      }
      job.state = "finishing";
      await saveJob(id, job);
      return job;
    }

    // 4. the extras, then score it
    if (job.state === "finishing") {
      // the curve and, after graduation, the AMM pool: any counterparty on a
      // meaningful share of trades
      const minHits = Math.max(20, 0.05 * job.trades.length);
      const pools = Object.entries(job.poolCounts).filter(([, n]) => n >= minHits).map(([w]) => w);
      const poolSet = new Set(pools);
      const launchWallets = [...new Set(job.trades
        .filter((t) => t.side === "buy" && t.slot <= job.launchSlot + 1).map((t) => t.wallet))]
        .filter((w) => w !== job.dev && !poolSet.has(w)).slice(0, 20);

      const live = job.minutes === 0;
      const [mk, flows, past, candles, rc, social] = await Promise.all([
        marketFor(job.mint).catch(() => ({ market: null, name: "", symbol: "", pool: null, info: null })),
        bundleFlows(h, launchWallets, job.mint).catch(() => ({})),
        devPastLaunches(h, job.dev, job.mint).catch(() => null),
        null,
        live ? rugcheckFor(job.mint).catch(() => null) : null,
        live ? gatherSocial({ mint: job.mint, name: "", symbol: "", dexInfo: null,
          env: (k) => env(k) }).catch(() => null) : null,
      ]);
      const chartCandles = await candlesFor(mk.pool, job.mint, live ? null : job.asOf).catch(() => null);

      const token = {
        mint: job.mint, chain: "solana", name: mk.name, symbol: mk.symbol,
        totalSupply: job.supply, devWallet: job.dev,
        launchSlot: job.launchSlot, launchTs: job.launchTs, nowTs: job.asOf,
        mintAuthority: job.mintAuthority, freezeAuthority: job.freezeAuthority,
        trades: job.trades, transfers: job.transfers,
        holders: rebuildHolders(job.trades, job.transfers, job.supply, poolSet),
        funders: job.funders, fundedAt: job.fundedAt,
        balances: {}, bundleFlows: flows, pastLaunches: past,
        exclude: pools, market: live ? mk.market : null, social, candles: chartCandles,
        rugcheck: rc, launch: null,
        liquidityEvents: job.liquidity || [],
      };
      const result = { ...scan(token), replayedAt: job.asOf, minutesAfterLaunch: job.minutes || null, chunked: true,
        sampled: !!job.capped, tradesRead: job.trades.length };
      const finished = { ...job, state: "done", finished: Date.now(), result,
        trades: [], transfers: [], liquidity: [], wanted: null };   // drop the bulk, keep the answer
      await saveJob(id, finished);
      return finished;
    }
    return job;
  } catch (e) {
    const failed = { ...job, state: "failed", error: String(e?.message || e).slice(0, 200),
      trades: [], transfers: [], wanted: null };
    await saveJob(id, failed);
    return failed;
  }
}
