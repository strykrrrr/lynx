// /api/wallet — judge a trader rather than a coin.
//
//   GET  /api/wallet?address=...&chain=solana|ethereum|base|bsc|robinhood[&full=1]
//   POST /api/wallet {address}  → starts a full-history read of a Solana wallet
//   POST /api/wallet {id}       → does the next few seconds of that read
//
// Solana wallets can have years of history, far more than one request can read,
// so the full read works in chunks like the backtest does.
import { accumulate, buildWalletProfile, enrich } from "../shared/wallet-profile.mjs";
import { buildEvmWalletProfile } from "../shared/evm-wallet.mjs";
import { EVM_CHAINS } from "../shared/evm.mjs";
import { helius } from "./scan.mjs";
import { readJob, saveJob } from "../shared/store.mjs";
import {
  botSignals, copyVerdict, describeWallet, positionPnl, summarise, walletNotes,
} from "../../site/js/walletscore.mjs";
import { LruMap, clientKey, rateLimiter } from "../shared/limits.mjs";

const SOL_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EVM_RE = /^0x[a-fA-F0-9]{40}$/;
const cache = new LruMap(200);
const TTL_MS = 5 * 60 * 1000;
const take = rateLimiter({ burst: 8, perMinute: 6 });
const steps = rateLimiter({ burst: 60, perMinute: 120 });
const env = (k) => globalThis.Netlify?.env?.get?.(k) ?? process.env[k];
const MAX_PAGES = 150;          // 15,000 transactions at most per full read
const STEP_MS = 5000;
const MAX_POSITIONS = 400;

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});
const r2 = (x) => Math.round(x * 100) / 100;

// Turn a profile into what the page shows. Shared by every chain and mode.
export function walletBody(address, profile, { chain = "solana", unit = "SOL", full = false } = {}) {
  const stats = summarise(profile.positions);
  const bot = botSignals(profile.positions, {
    firstSeen: profile.firstSeen, lastSeen: profile.lastSeen,
    trades: profile.txs, cheapFeeShare: profile.cheapFeeShare,
  });
  const positions = [...profile.positions]
    .sort((a, b) => (b.lastTs || b.firstBuy || 0) - (a.lastTs || a.firstBuy || 0))
    .slice(0, MAX_POSITIONS)
    .map((p) => {
      const pnl = positionPnl(p);
      return {
        mint: p.mint, symbol: p.symbol || "", status: pnl.status,
        spent: r2(p.spent), received: r2(p.received),
        realized: pnl.realized, unrealized: pnl.unrealized, pnl: pnl.total, pnlPct: pnl.pct,
        valueNow: pnl.valueNow, soldShare: pnl.soldShare,
        dead: p.dead ?? null,
        heldSec: p.lastSell && p.firstBuy ? p.lastSell - p.firstBuy : null,
        firstBuy: p.firstBuy, lastTs: p.lastTs || null,
        secondsAfterLaunch: p.secondsAfterLaunch ?? null,
      };
    });
  return {
    address, chain, unit,
    kind: describeWallet(stats, bot),
    ...copyVerdict(stats, bot),
    bot, stats,
    notes: walletNotes(stats, bot),
    positions,
    // kept for older pages
    recent: positions.slice(0, 8),
    readTransactions: profile.txs,
    complete: !!profile.complete,
    full,
    disclaimer: full
      ? "Based on the wallet's full history as far as Lynx could read it. Not financial advice."
      : "Based on the recent history Lynx could read. Not financial advice.",
  };
}

// ---- full-history job (Solana) ------------------------------------------------
export async function startWalletJob(address, io = {}) {
  const save = io.saveJob || saveJob;
  const id = `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const job = { id, address, state: "reading", cursor: null, pages: 0, txs: 0, byMint: {},
    firstSeen: null, lastSeen: null, fees: 0, cheapFees: 0, started: Date.now() };
  return (await save(id, job)) ? job : null;
}

export async function stepWalletJob(id, io = {}) {
  const save = io.saveJob || saveJob;
  const read = io.readJob || readJob;
  const job = await read(id);
  if (!job || job.state === "done" || job.state === "failed") return job;
  const h = helius(env("HELIUS_API_KEY"));
  const until = Date.now() + STEP_MS;
  try {
    if (job.state === "reading") {
      while (Date.now() < until && job.pages < MAX_PAGES) {
        const page = await h.history(job.address, 1, false, until, job.cursor);
        job.pages++;
        if (!page.length) { job.state = "pricing"; break; }
        accumulate(job.byMint, page, job.address);
        job.txs += page.length;
        for (const t of page) {
          if (typeof t.fee === "number") { job.fees++; if (t.fee <= 10_000) job.cheapFees++; }
          job.lastSeen = Math.max(job.lastSeen || 0, t.timestamp || 0);
          job.firstSeen = job.firstSeen == null ? t.timestamp : Math.min(job.firstSeen, t.timestamp || job.firstSeen);
        }
        job.cursor = page[page.length - 1].signature;
        if (page.length < 100) { job.state = "pricing"; job.complete = true; break; }
      }
      if (job.pages >= MAX_PAGES && job.state === "reading") job.state = "pricing";
      await save(id, job);
      return job;
    }
    if (job.state === "pricing") {
      const positions = Object.values(job.byMint).filter((p) => p.spent > 0 || p.received > 0);
      await enrich(positions);
      const body = walletBody(job.address, {
        positions, txs: job.txs, firstSeen: job.firstSeen, lastSeen: job.lastSeen,
        cheapFeeShare: job.fees >= 10 ? job.cheapFees / job.fees : null, complete: !!job.complete,
      }, { full: true });
      const done = { id, address: job.address, state: "done", pages: job.pages, txs: job.txs, result: body };
      await save(id, done);
      return done;
    }
    return job;
  } catch (e) {
    const failed = { id, address: job.address, state: "failed", error: String(e?.message || e).slice(0, 160) };
    await save(id, failed);
    return failed;
  }
}

export function jobProgress(job) {
  if (!job) return "";
  if (job.state === "reading") return `read ${job.txs.toLocaleString("en-US")} transactions, ${Object.keys(job.byMint || {}).length} coins so far`;
  if (job.state === "pricing") return "looking up prices for every coin";
  return job.state;
}

export default async (req) => {
  const url = new URL(req.url);

  if (req.method === "POST") {
    let body = {};
    try { body = await req.json(); } catch { /* empty */ }
    if (body.id) {
      if (!steps(clientKey(req)).ok) return json({ error: "Slow down a moment." }, 429);
      const job = await stepWalletJob(String(body.id));
      if (!job) return json({ state: "unknown" }, 404);
      return json({ id: job.id, state: job.state, progress: jobProgress(job), error: job.error || null, result: job.result || null });
    }
    const address = String(body.address || "").trim();
    if (!SOL_RE.test(address)) return json({ error: "Full history reads are for Solana wallets." }, 400);
    if (!take(clientKey(req)).ok) return json({ error: "Too many lookups. Wait a minute." }, 429);
    if (!env("HELIUS_API_KEY")) return json({ error: "HELIUS_API_KEY isn't set." }, 503);
    const job = await startWalletJob(address);
    if (!job) return json({ error: "Storage isn't available, so a full read can't run here." }, 503);
    return json({ id: job.id, state: job.state }, 202);
  }

  const address = (url.searchParams.get("address") || "").trim();
  const isEvm = EVM_RE.test(address);
  let chain = (url.searchParams.get("chain") || (isEvm ? "ethereum" : "solana")).toLowerCase();
  if (isEvm && (chain === "solana" || chain === "auto")) chain = "ethereum";
  const full = url.searchParams.get("full") === "1";
  if (!isEvm && !SOL_RE.test(address)) return json({ error: "That doesn't look like a wallet address." }, 400);
  if (isEvm && !EVM_CHAINS[chain]) return json({ error: "Lynx doesn't cover that chain for wallets yet." }, 400);
  if (!take(clientKey(req)).ok) return json({ error: "Too many lookups. Wait a minute." }, 429);

  const cacheKey = `${chain}:${address.toLowerCase()}:${full ? "full" : "quick"}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < TTL_MS) return json({ ...hit.body, cached: true });

  try {
    let body;
    if (isEvm) {
      const profile = await buildEvmWalletProfile({ chain, address, env, full });
      if (!profile.positions.length)
        return json({ address, chain, error: "No token trades found for this wallet on that chain." }, 404);
      body = walletBody(address, profile, { chain, unit: profile.unit, full });
    } else {
      const key = env("HELIUS_API_KEY");
      if (!key) return json({ error: "HELIUS_API_KEY isn't set." }, 503);
      const profile = await buildWalletProfile(key, address);
      if (!profile.positions.length)
        return json({ address, error: "No token trades found for this wallet in the history Lynx can read." }, 404);
      body = walletBody(address, profile, { chain: "solana", unit: "SOL" });
    }
    cache.set(cacheKey, { at: Date.now(), body });
    return json(body);
  } catch (e) {
    return json({ error: `Couldn't read that wallet: ${String(e?.message || e).slice(0, 160)}` }, 502);
  }
};

export const config = { path: "/api/wallet" };
