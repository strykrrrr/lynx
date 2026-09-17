// Live scan endpoint: GET /api/scan?mint=<solana token address>
// Needs the HELIUS_API_KEY environment variable (set it in the Netlify dashboard,
// never in code).
import { scan } from "../../site/js/engine.mjs";
import { gatherSocial } from "../shared/social-fetch.mjs";

const LAMPORTS = 1_000_000_000;
const MIN_SWAP_SOL = 0.001;
const REQUEST_TIMEOUT_MS = 12_000;
const RESULT_TTL_MS = 5 * 60 * 1000;
const MAX_FUNDER_LOOKUPS = 60;
const MAX_BALANCE_LOOKUPS = 25;
const MAX_BUNDLE_HISTORIES = 10;
const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

// Warm-instance caches. They reset when Netlify recycles the function,
// which is fine for now; move to Netlify Blobs later for a shared cache.
const resultCache = new Map();
const funderCache = new Map();

const env = (k) => globalThis.Netlify?.env?.get?.(k) ?? process.env[k];

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extra },
  });
}

async function getJson(url, opts = {}) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  return res;
}

// ---- Helius ------------------------------------------------------------------
function helius(key) {
  const rpcUrl = `https://mainnet.helius-rpc.com/?api-key=${key}`;

  async function rpc(method, params) {
    const res = await getJson(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (!res.ok) throw new Error(`Helius RPC ${res.status}`);
    const body = await res.json();
    if (body.error) throw new Error(body.error.message || "Helius RPC error");
    return body.result;
  }

  async function history(address, pages, oldestFirst) {
    const out = [];
    let cursor = null;
    for (let p = 0; p < pages; p++) {
      const u = new URL(`https://mainnet.helius-rpc.com/v0/addresses/${address}/transactions`);
      u.searchParams.set("api-key", key);
      u.searchParams.set("limit", "100");
      u.searchParams.set("sort-order", oldestFirst ? "asc" : "desc");
      if (cursor) u.searchParams.set(oldestFirst ? "after-signature" : "before-signature", cursor);
      const res = await getJson(u);
      if (!res.ok) throw new Error(`Helius history ${res.status}`);
      const batch = await res.json();
      if (!Array.isArray(batch) || !batch.length) break;
      out.push(...batch);
      cursor = batch[batch.length - 1].signature;
      if (batch.length < 100) break;
    }
    return out;
  }

  // First funding of a wallet: who sent the SOL and when.
  // Exchanges and known entities don't count as a shared funder,
  // since strangers withdraw from the same exchange.
  async function funding(wallet) {
    if (funderCache.has(wallet)) return funderCache.get(wallet);
    try {
      const res = await getJson(`https://api.helius.xyz/v1/wallet/${wallet}/funded-by`, {
        headers: { "X-Api-Key": key },
      });
      let result = { funder: null, ts: null };
      if (res.status === 200) {
        const data = await res.json();
        const known = data.funderType || data.funderName;
        result = { funder: known ? null : data.funder || null, ts: data.timestamp ?? null };
      } else if (res.status !== 404) {
        return null; // temporary error: don't cache
      }
      funderCache.set(wallet, result);
      return result;
    } catch {
      return null;
    }
  }

  async function pool(items, fn, concurrency = 8) {
    const out = new Map();
    let i = 0;
    const worker = async () => {
      while (i < items.length) {
        const item = items[i++];
        out.set(item, await fn(item));
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    return out;
  }

  async function fundings(wallets) {
    const found = await pool(wallets, funding);
    const funders = {}, fundedAt = {};
    for (const [w, f] of found) {
      if (!f) continue;
      if (f.funder) funders[w] = f.funder;
      if (f.ts != null) fundedAt[w] = f.ts;
    }
    return { funders, fundedAt };
  }

  // Live token balance of each wallet for this mint.
  async function balances(wallets, mint) {
    const found = await pool(wallets, async (w) => {
      try {
        const res = await rpc("getTokenAccountsByOwner", [w, { mint }, { encoding: "jsonParsed" }]);
        return (res?.value || []).reduce(
          (s, a) => s + Number(a?.account?.data?.parsed?.info?.tokenAmount?.uiAmount || 0), 0);
      } catch {
        return null;
      }
    });
    const out = {};
    for (const [w, amount] of found) if (amount != null) out[w] = amount;
    return out;
  }

  async function mintInfo(mint) {
    const acc = await rpc("getAccountInfo", [mint, { encoding: "jsonParsed" }]);
    const info = acc?.value?.data?.parsed?.info;
    if (!info || info.decimals === undefined) throw new Error("This address isn't a Solana token");
    return {
      supply: Number(info.supply) / 10 ** info.decimals,
      mintAuthority: info.mintAuthority || null,
      freezeAuthority: info.freezeAuthority || null,
    };
  }

  async function topHolders(mint) {
    const accounts = (await rpc("getTokenLargestAccounts", [mint]))?.value || [];
    if (!accounts.length) return [];
    const parsed = (await rpc("getMultipleAccounts", [accounts.map((a) => a.address), { encoding: "jsonParsed" }]))?.value || [];
    return accounts
      .map((a, i) => ({ wallet: parsed[i]?.data?.parsed?.info?.owner, amount: Number(a.uiAmount || 0) }))
      .filter((h) => h.wallet && h.amount > 0);
  }

  return { history, fundings, balances, mintInfo, topHolders };
}

// ---- DEX Screener -------------------------------------------------------------
async function dexPairs(addresses, chain = "solana") {
  const res = await getJson(`https://api.dexscreener.com/tokens/v1/${chain}/${addresses.join(",")}`);
  if (!res.ok) throw new Error(`DEX Screener ${res.status}`);
  return (await res.json()) || [];
}

async function marketFor(mint) {
  try {
    const pairs = (await dexPairs([mint])).filter((p) => p?.baseToken?.address === mint);
    if (!pairs.length) return { market: { listed: false }, name: "", symbol: "", info: null };
    const liq = (p) => p?.liquidity?.usd ?? null;
    const best = pairs.reduce((a, b) => ((liq(b) || 0) > (liq(a) || 0) ? b : a));
    const hasLiq = pairs.some((p) => liq(p) !== null);
    const tx = (w) => { const t = best?.txns?.[w]; return t ? (t.buys || 0) + (t.sells || 0) : null; };
    return {
      market: {
        listed: true,
        liquidityUsd: hasLiq ? pairs.reduce((s, p) => s + (liq(p) || 0), 0) : null,
        marketCapUsd: best.marketCap ?? best.fdv ?? null,
        volumeH1Usd: best?.volume?.h1 ?? null,
        volumeH24Usd: best?.volume?.h24 ?? null,
        txnsH1: tx("h1"),
        buysH1: best?.txns?.h1?.buys ?? null,
        sellsH1: best?.txns?.h1?.sells ?? null,
        txnsH24: tx("h24"),
        pairCreatedTs: best.pairCreatedAt ? Math.floor(best.pairCreatedAt / 1000) : null,
        dex: best.dexId || null,
      },
      name: best?.baseToken?.name || "",
      symbol: best?.baseToken?.symbol || "",
      info: pairs.find((p) => p.info)?.info || null,
      pool: best.pairAddress || null,
    };
  } catch {
    return { market: null, name: "", symbol: "", info: null };
  }
}

// ---- GeckoTerminal: 1-minute candles (free, about 30 calls a minute) ------------
const candleCache = new Map();
export function parseOhlcv(body) {
  const list = body?.data?.attributes?.ohlcv_list || [];
  return list
    .map(([t, o, h, l, c, v]) => ({ t: Number(t), o: Number(o), h: Number(h), l: Number(l), c: Number(c), v: Number(v) }))
    .filter((x) => x.t && x.h > 0)
    .sort((a, b) => a.t - b.t);
}

async function candlesFor(pool, mint) {
  if (!pool) return null;
  const hit = candleCache.get(pool);
  if (hit && Date.now() - hit.at < 60_000) return hit.candles;
  try {
    const u = new URL(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/ohlcv/minute`);
    u.searchParams.set("aggregate", "1");
    u.searchParams.set("limit", "300");
    u.searchParams.set("currency", "usd");
    u.searchParams.set("token", mint);
    const res = await getJson(u, { headers: { accept: "application/json" } });
    if (!res.ok) return null;
    const candles = parseOhlcv(await res.json());
    candleCache.set(pool, { at: Date.now(), candles });
    return candles;
  } catch {
    return null;
  }
}

// ---- RugCheck (free public API) ---------------------------------------------------
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const CURVE_TYPES = /pump_?fun(?!_?amm)|launch_?lab|moonshot|bonk_?fun|boop|believe|heaven|curve/i;

export function parseRugcheck(body) {
  if (!body || typeof body !== "object") return null;
  const risks = (body.risks || []).map((k) => ({
    name: String(k.name || ""), level: k.level || null, description: k.description || "",
  })).filter((k) => k.name);
  const markets = Array.isArray(body.markets) ? body.markets : [];
  const lockedValues = markets
    .map((m) => m?.lp?.lpLockedPct)
    .filter((x) => typeof x === "number");
  const lpLockedPct = typeof body.lpLockedPct === "number" ? body.lpLockedPct
    : lockedValues.length ? Math.max(...lockedValues) : null;
  const creator = body.creator || null;
  return {
    score: typeof body.score_normalised === "number" ? Math.round(body.score_normalised) : null,
    risks: risks.slice(0, 12),
    rugged: body.rugged === true,
    holders: typeof body.totalHolders === "number" ? body.totalHolders : null,
    incomplete: body.totalHolders === 0 || !creator || creator.startsWith(SYSTEM_PROGRAM.slice(0, 20)),
    marketTypes: markets.map((m) => m?.marketType).filter(Boolean),
    lpLockedPct,
  };
}

async function rugcheckFor(mint) {
  try {
    const res = await getJson(`https://api.rugcheck.xyz/v1/tokens/${mint}/report`, {
      headers: { accept: "application/json" },
    });
    if (!res.ok) return null;
    return parseRugcheck(await res.json());
  } catch {
    return null;
  }
}

// Is the coin still on a launchpad curve, or trading in a normal pool?
export function launchStage(dexId, rc) {
  const types = rc?.marketTypes || [];
  const venue = types[0] || dexId || null;
  let stage = null;
  if (types.length) stage = types.every((t) => CURVE_TYPES.test(t)) ? "curve" : "pool";
  else if (dexId) stage = CURVE_TYPES.test(dexId) || /^pumpfun$/i.test(dexId) ? "curve" : "pool";
  return {
    stage,
    venue: venue ? String(venue).replace(/_/g, " ") : null,
    lpLockedPct: stage === "pool" ? rc?.lpLockedPct ?? null : null,
  };
}

async function aliveSet(addresses) {
  const live = new Set();
  for (let i = 0; i < addresses.length; i += 30) {
    const pairs = await dexPairs(addresses.slice(i, i + 30));
    for (const p of pairs) {
      const l = p?.liquidity?.usd || 0;
      const mc = p?.marketCap || 0;
      if (l >= 1000 || mc >= 10_000) live.add(p.baseToken.address);
    }
  }
  return live;
}

// ---- parsing ------------------------------------------------------------------
export function parseActivity(txs, mint) {
  const trades = [], transfers = [], counter = new Map();
  for (const tx of txs) {
    if (tx.transactionError) continue;
    const payer = tx.feePayer;
    const moves = (tx.tokenTransfers || []).filter((t) => t.mint === mint);
    if (!moves.length) continue;
    const delta =
      moves.filter((t) => t.toUserAccount === payer).reduce((s, t) => s + t.tokenAmount, 0) -
      moves.filter((t) => t.fromUserAccount === payer).reduce((s, t) => s + t.tokenAmount, 0);
    const acc = (tx.accountData || []).find((a) => a.account === payer);
    const sol = (acc?.nativeBalanceChange || 0) / LAMPORTS;
    const feeSol = typeof tx.fee === "number" ? tx.fee / LAMPORTS : null;
    const isSwap = tx.type === "SWAP" || Math.abs(sol) > MIN_SWAP_SOL;
    if (delta !== 0 && isSwap) {
      const side = delta > 0 ? "buy" : "sell";
      const size = side === "buy" ? Math.abs(sol) - (feeSol || 0) : Math.abs(sol) + (feeSol || 0);
      trades.push({
        sig: tx.signature, wallet: payer, ts: tx.timestamp, slot: tx.slot, side,
        tokenAmount: Math.abs(delta), solAmount: Math.max(size, 0), feeSol,
      });
      for (const t of moves) {
        const other = side === "buy" ? t.fromUserAccount : t.toUserAccount;
        if (other && other !== payer) counter.set(other, (counter.get(other) || 0) + 1);
      }
    } else {
      for (const t of moves)
        if (t.fromUserAccount && t.toUserAccount)
          transfers.push({ sig: tx.signature, ts: tx.timestamp, slot: tx.slot,
            src: t.fromUserAccount, dst: t.toUserAccount, amount: t.tokenAmount });
    }
  }
  const pools = [...counter.entries()]
    .filter(([, n]) => trades.length && n >= 0.2 * trades.length)
    .map(([w]) => w);
  return { trades, transfers, pools };
}

// For each launch wallet: how much it sold vs. sent to other wallets.
// Reads the wallet's latest 100 transactions.
export function flowsFor(wallet, txs, mint) {
  const { trades, transfers } = parseActivity(txs, mint);
  const sold = trades
    .filter((t) => t.wallet === wallet && t.side === "sell")
    .reduce((s, t) => s + t.tokenAmount, 0);
  const out = transfers.filter((t) => t.src === wallet && t.dst !== wallet);
  return {
    sold,
    sentOut: out.reduce((s, t) => s + t.amount, 0),
    recipients: [...new Set(out.map((t) => t.dst))].slice(0, 200),
  };
}

async function bundleFlows(h, wallets, mint) {
  const out = {};
  await Promise.all(wallets.map(async (w) => {
    try {
      out[w] = flowsFor(w, await h.history(w, 1, false), mint);
    } catch { /* skip this wallet */ }
  }));
  return out;
}

async function devPastLaunches(h, dev, mint) {
  try {
    const txs = await h.history(dev, 2, false);
    const mints = [];
    for (const tx of txs) {
      if (!["CREATE", "TOKEN_MINT"].includes(tx.type) || tx.feePayer !== dev) continue;
      for (const t of tx.tokenTransfers || [])
        if (t.mint?.endsWith("pump") && t.mint !== mint && !mints.includes(t.mint)) mints.push(t.mint);
    }
    if (!mints.length) return [];
    const live = await aliveSet(mints);
    return mints.map((m) => ({ mint: m, dead: !live.has(m) }));
  } catch {
    return null; // unknown rather than wrong
  }
}

const socialEnv = () => ({
  HELIUS_API_KEY: env("HELIUS_API_KEY"),
  X_BEARER_TOKEN: env("X_BEARER_TOKEN"),
  ANTHROPIC_API_KEY: env("ANTHROPIC_API_KEY"),
});

export async function buildToken(key, mint) {
  const h = helius(key);
  const [info, early, recent, holders, mk] = await Promise.all([
    h.mintInfo(mint),
    h.history(mint, 3, true),
    h.history(mint, 3, false),
    h.topHolders(mint),
    marketFor(mint),
  ]);
  if (!early.length) throw new Error("No transactions found for this token");

  const seen = new Set(), txs = [];
  for (const tx of [...early, ...recent])
    if (!seen.has(tx.signature)) { seen.add(tx.signature); txs.push(tx); }

  const first = early[0];
  const dev = first.feePayer;
  const { trades, transfers, pools } = parseActivity(txs, mint);
  const poolSet = new Set(pools);

  const important = [
    dev,
    ...holders.map((x) => x.wallet),
    ...trades.filter((t) => t.slot <= first.slot + 1).map((t) => t.wallet),
    ...trades.filter((t) => t.side === "sell").map((t) => t.wallet),
  ];
  const wanted = [...new Set(important)].filter((w) => !poolSet.has(w)).slice(0, MAX_FUNDER_LOOKUPS);

  // dev + everyone who bought in the first blocks: check what they hold now
  const earlyBuyers = trades
    .filter((t) => t.side === "buy" && t.slot <= first.slot + 1)
    .map((t) => t.wallet);
  const toCheck = [...new Set([dev, ...earlyBuyers])]
    .filter((w) => !poolSet.has(w)).slice(0, MAX_BALANCE_LOOKUPS);

  const launchWallets = [...new Set(earlyBuyers)]
    .filter((w) => w !== dev && !poolSet.has(w)).slice(0, MAX_BUNDLE_HISTORIES);

  const [{ funders, fundedAt }, liveBalances, flows, pastLaunches, social, candles, rugcheck] = await Promise.all([
    h.fundings(wanted),
    h.balances(toCheck, mint),
    bundleFlows(h, launchWallets, mint),
    devPastLaunches(h, dev, mint),
    gatherSocial({ mint, name: mk.name, symbol: mk.symbol, dexInfo: mk.info, env: socialEnv() })
      .catch(() => null),
    candlesFor(mk.pool, mint),
    rugcheckFor(mint),
  ]);

  return {
    mint, chain: "solana", name: mk.name, symbol: mk.symbol,
    totalSupply: info.supply, devWallet: dev,
    launchSlot: first.slot, launchTs: first.timestamp,
    nowTs: Math.floor(Date.now() / 1000),
    mintAuthority: info.mintAuthority, freezeAuthority: info.freezeAuthority,
    trades, transfers, holders, funders, fundedAt, balances: liveBalances, bundleFlows: flows, pastLaunches,
    exclude: pools, market: mk.market, social, candles,
    rugcheck, launch: launchStage(mk.market?.dex, rugcheck),
  };
}

// ---- handler ------------------------------------------------------------------
export default async (req) => {
  const mint = (new URL(req.url).searchParams.get("mint") || "").trim();
  if (!MINT_RE.test(mint))
    return json({ error: "That doesn't look like a Solana contract address. Check it and try again." }, 400);

  const key = env("HELIUS_API_KEY");
  if (!key)
    return json({ error: "Live scans aren't set up yet. Add HELIUS_API_KEY in the Netlify environment variables." }, 503);

  const fresh = new URL(req.url).searchParams.get("fresh") === "1";
  const cached = resultCache.get(mint);
  if (!fresh && cached && Date.now() - cached.at < RESULT_TTL_MS)
    return json({ ...cached.result, cached: true });

  try {
    const token = await buildToken(key, mint);
    const result = scan(token);
    resultCache.set(mint, { at: Date.now(), result });
    return json(result);
  } catch (e) {
    const msg = String(e?.message || e);
    const status = /isn't a Solana token|No transactions/.test(msg) ? 404 : 502;
    return json({ error: status === 404 ? msg : "The scan couldn't finish because a data source didn't respond. Try again in a minute." }, status);
  }
};

export const config = { path: "/api/scan" };
