// Live scan endpoint: GET /api/scan?mint=<solana token address>
// Needs the HELIUS_API_KEY environment variable (set it in the Netlify dashboard,
// never in code).
import { scan } from "../../site/js/engine.mjs";
import { gatherSocial } from "../shared/social-fetch.mjs";
import { recordInsiders, recordScan } from "../shared/store.mjs";
import { EVM_CHAINS, buildEvmToken } from "../shared/evm.mjs";
import { LruMap, clientKey, rateLimiter } from "../shared/limits.mjs";

const LAMPORTS = 1_000_000_000;
const MIN_SWAP_SOL = 0.001;
const REQUEST_TIMEOUT_MS = 4_500;
const RESULT_TTL_MS = 5 * 60 * 1000;
const MAX_FUNDER_LOOKUPS = 30;
const RETRIES = 2;
const MAX_SECOND_HOP = 12;
// Netlify kills a function at 10s on the default plan, so everything has to fit
// inside that. Raise SCAN_TIME_BUDGET_MS if your plan allows longer.
const scanBudgetMs = () => Number(env("SCAN_TIME_BUDGET_MS") || 8_500);
const MAX_BALANCE_LOOKUPS = 12;
const MAX_BUNDLE_HISTORIES = 5;
const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EVM_RE = /^0x[a-fA-F0-9]{40}$/;

// Warm-instance caches. They reset when Netlify recycles the function,
// which is fine for now; move to Netlify Blobs later for a shared cache.
const resultCache = new LruMap(300);
const funderCache = new LruMap(20_000);   // a wallet's first funder never changes
const takeToken = rateLimiter({ burst: 10, perMinute: 8 });

const env = (k) => globalThis.Netlify?.env?.get?.(k) ?? process.env[k];

function stageError(stage, cause) {
  const err = new Error(`${stage} didn't respond (${String(cause?.message || cause).slice(0, 80)})`);
  err.stage = stage;
  return err;
}

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extra },
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Free API tiers rate-limit bursts. Back off and try again instead of giving up.
async function getJson(url, opts = {}, tries = RETRIES) {
  let lastError;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (res.status === 429 || res.status >= 500) {
        lastError = new Error(`HTTP ${res.status}`);
        if (attempt < tries - 1) { await wait(400 * 2 ** attempt + Math.random() * 250); continue; }
      }
      return res;
    } catch (e) {
      lastError = e;
      if (attempt < tries - 1) await wait(400 * 2 ** attempt + Math.random() * 250);
    }
  }
  throw lastError || new Error("request failed");
}

// ---- Helius ------------------------------------------------------------------
export function helius(key) {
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

  // Helius has two hosts for parsed history and not every plan takes every
  // option, so try the variants rather than giving up on the first refusal.
  const HISTORY_HOSTS = [
    "https://mainnet.helius-rpc.com/v0/addresses",
    "https://api.helius.xyz/v0/addresses",
  ];
  let historyHost = 0;
  let sortSupported = true;

  async function historyPage(address, { cursor, oldestFirst }) {
    let lastStatus = 0;
    for (let hostTry = 0; hostTry < HISTORY_HOSTS.length; hostTry++) {
      const host = HISTORY_HOSTS[(historyHost + hostTry) % HISTORY_HOSTS.length];
      for (const withSort of sortSupported ? [true, false] : [false]) {
        const u = new URL(`${host}/${address}/transactions`);
        u.searchParams.set("api-key", key);
        u.searchParams.set("limit", "100");
        if (withSort && oldestFirst) u.searchParams.set("sort-order", "asc");
        if (cursor) u.searchParams.set(oldestFirst && withSort ? "after-signature" : "before-signature", cursor);
        const res = await getJson(u);
        if (res.ok) {
          historyHost = (historyHost + hostTry) % HISTORY_HOSTS.length;
          const batch = await res.json();
          return { batch: Array.isArray(batch) ? batch : [], ascending: withSort && oldestFirst };
        }
        lastStatus = res.status;
        if (res.status === 400 && withSort) { sortSupported = false; continue; }  // plan doesn't take sort-order
        if (res.status === 401 || res.status === 403) throw new Error(`Helius rejected the API key (${res.status})`);
        break;   // try the other host
      }
    }
    throw new Error(`Helius history returned ${lastStatus || "no response"}`);
  }

  async function history(address, pages, oldestFirst, deadline = Infinity, startCursor = null) {
    const out = [];
    let cursor = startCursor;
    let ascending = false;
    for (let p = 0; p < pages; p++) {
      if (Date.now() > deadline) break;
      let page;
      try {
        page = await historyPage(address, { cursor, oldestFirst });
      } catch (e) {
        if (out.length) break;    // keep what we already have
        throw e;
      }
      ascending = page.ascending;
      if (!page.batch.length) break;
      out.push(...page.batch);
      cursor = page.batch[page.batch.length - 1].signature;
      if (page.batch.length < 100) break;
    }
    // if the oldest-first option wasn't available, sort what we got instead
    if (oldestFirst && !ascending) out.sort((a, b) => (a.slot || 0) - (b.slot || 0));
    return out;
  }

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

  async function pool(items, fn, concurrency = 4) {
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

  // Who owns the big holder accounts? Supply locked in a vesting program or held
  // by a multisig treasury isn't the same as a whale that can sell today.
  const LOCKERS = {
    strmRqUCoQUgGUan5YhzUZa6KqdzwX5L6FpUxfmKg5m: "Streamflow vesting",
    LocpQgucEQHbqNABEYvBvwoxCPsSbG91A1QaQhQQqjn: "Jupiter Lock",
    SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf: "Squads multisig",
  };
  async function holderOwners(holders) {
    const top = holders.slice(0, 10);
    if (!top.length) return holders;
    try {
      const info = (await rpc("getMultipleAccounts", [top.map((h) => h.wallet), { encoding: "base64" }]))?.value || [];
      top.forEach((h, i) => {
        const program = info[i]?.owner;
        if (program && LOCKERS[program]) h.lockedBy = LOCKERS[program];
      });
    } catch { /* leave them unlabelled */ }
    return holders;
  }

  return { history, fundings, balances, mintInfo, topHolders, holderOwners };
}

// ---- DEX Screener -------------------------------------------------------------
async function dexPairs(addresses, chain = "solana") {
  const res = await getJson(`https://api.dexscreener.com/tokens/v1/${chain}/${addresses.join(",")}`);
  if (!res.ok) throw new Error(`DEX Screener ${res.status}`);
  return (await res.json()) || [];
}

export async function marketFor(mint) {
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
const candleCache = new LruMap(200);
export function parseOhlcv(body) {
  const list = body?.data?.attributes?.ohlcv_list || [];
  return list
    .map(([t, o, h, l, c, v]) => ({ t: Number(t), o: Number(o), h: Number(h), l: Number(l), c: Number(c), v: Number(v) }))
    .filter((x) => x.t && x.h > 0)
    .sort((a, b) => a.t - b.t);
}

export async function candlesFor(pool, mint, before = null, network = "solana") {
  if (!pool) return null;
  const key = `${network}:${pool}:${before || ""}`;
  const hit = candleCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.candles;
  try {
    const u = new URL(`https://api.geckoterminal.com/api/v2/networks/${network}/pools/${pool}/ohlcv/minute`);
    u.searchParams.set("aggregate", "1");
    u.searchParams.set("limit", "300");
    u.searchParams.set("currency", "usd");
    u.searchParams.set("token", mint);
    if (before) u.searchParams.set("before_timestamp", String(before));
    const res = await getJson(u, { headers: { accept: "application/json" } });
    if (!res.ok) return null;
    const candles = parseOhlcv(await res.json());
    candleCache.set(key, { at: Date.now(), candles });
    return candles;
  } catch {
    return null;
  }
}

// ---- which chain is this address on? ------------------------------------------
// DEX Screener indexes every chain, so one lookup tells us where a token trades.
const chainCache = new LruMap(500);

export function chainFromPairs(pairs, address) {
  const mine = (pairs || []).filter((p) =>
    p?.baseToken?.address && p.baseToken.address.toLowerCase() === address.toLowerCase());
  if (!mine.length) return null;
  const totals = new Map();
  for (const p of mine) totals.set(p.chainId, (totals.get(p.chainId) || 0) + (p?.liquidity?.usd || 0));
  const [best] = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  return best?.[0] || null;
}

export function chainKeyFor(dexChainId, env = () => null) {
  if (!dexChainId) return null;
  if (dexChainId === "solana") return "solana";
  for (const [key, cfg] of Object.entries(EVM_CHAINS)) {
    const id = (cfg.dexEnv && env(cfg.dexEnv)) || cfg.dex;
    if (id === dexChainId) return key;
  }
  return null;
}

async function detectChain(address) {
  const cached = chainCache.get(address);
  if (cached) return cached;
  let dexChainId = null;
  try {
    const res = await getJson(`https://api.dexscreener.com/latest/dex/tokens/${address}`, {}, 2);
    if (res.ok) dexChainId = chainFromPairs((await res.json())?.pairs, address);
  } catch { /* fall back to the address format */ }
  const key = chainKeyFor(dexChainId, env);
  const guess = key || (EVM_RE.test(address) ? null : MINT_RE.test(address) ? "solana" : null);
  const result = { chain: guess, dexChainId };
  if (guess) chainCache.set(address, result);
  return result;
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

export async function rugcheckFor(mint) {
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
export function rebuildHolders(trades, transfers, supply, poolSet) {
  poolSet = new Set(poolSet);
  // Graduation: the bonding curve hands its tokens to the new pool as a plain
  // transfer. Whatever a pool sends a large amount to is a pool as well.
  let grew = true;
  while (grew) {
    grew = false;
    for (const t of transfers)
      if (poolSet.has(t.src) && !poolSet.has(t.dst) && supply && t.amount / supply >= 0.05) {
        poolSet.add(t.dst);
        grew = true;
      }
  }
  const bal = new Map();
  const add = (w, n) => bal.set(w, Math.max(0, (bal.get(w) || 0) + n));
  const events = [...trades.map((t) => ({ ...t, kind: "trade" })), ...transfers.map((t) => ({ ...t, kind: "move" }))]
    .sort((a, b) => a.slot - b.slot || a.ts - b.ts);
  for (const e of events) {
    if (e.kind === "trade") add(e.wallet, e.side === "buy" ? e.tokenAmount : -e.tokenAmount);
    else { add(e.src, -e.amount); add(e.dst, e.amount); }
  }
  for (const [w, a] of bal)
    if (supply && a / supply > 0.5) poolSet.add(w);   // nobody real holds half at launch hour
  return [...bal.entries()]
    .filter(([w, a]) => a > 0 && !poolSet.has(w))
    .map(([wallet, amount]) => ({ wallet, amount }))
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 50);
}

const QUOTE_MINTS = new Set([
  "So11111111111111111111111111111111111111112",   // wrapped SOL
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",  // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",  // USDT
]);
const LIQUIDITY_TYPES = /LIQUIDITY|POSITION|POOL|DEPOSIT|WITHDRAW/i;

export function parseActivity(txs, mint) {
  const trades = [], transfers = [], counter = new Map();
  // Liquidity added or pulled. A swap pays one side and receives the other;
  // withdrawing liquidity hands back BOTH the token and the quote at once.
  const liquidity = [];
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

    // liquidity in or out, before treating anything as a trade
    const WSOL = "So11111111111111111111111111111111111111112";
    const quoteMoves = (tx.tokenTransfers || []).filter((t) => QUOTE_MINTS.has(t.mint));
    const stableIn = quoteMoves.filter((t) => t.toUserAccount === payer && t.mint !== WSOL)
      .reduce((s2, t) => s2 + (t.tokenAmount || 0), 0);
    const stableOut = quoteMoves.filter((t) => t.fromUserAccount === payer && t.mint !== WSOL)
      .reduce((s2, t) => s2 + (t.tokenAmount || 0), 0);
    const quoteIn = sol > MIN_SWAP_SOL * 5 || stableIn > 1;
    const quoteOut = sol < -MIN_SWAP_SOL * 5 || stableOut > 1;
    const liquidityType = tx.type !== "SWAP" && LIQUIDITY_TYPES.test(tx.type || "");
    const lp = (kind, tokens) => liquidity.push({
      sig: tx.signature, wallet: payer, ts: tx.timestamp, slot: tx.slot, kind,
      tokenAmount: tokens,
      quoteSol: Math.round(Math.abs(sol) * 1000) / 1000,
      quoteUsd: Math.round(kind === "remove" ? stableIn : stableOut),
    });

    if (delta > 0 && quoteIn) { lp("remove", delta); continue; }       // got both sides back
    if (delta > 0 && liquidityType && !quoteOut) { lp("remove", delta); continue; }
    if (delta < 0 && liquidityType && !quoteIn) { lp("add", -delta); continue; }
    if (delta < 0 && quoteOut) { lp("add", -delta); continue; }          // put both sides in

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
  // raw counts too, so callers reading history in chunks can add them up
  return { trades, transfers, pools, liquidity, counterparties: Object.fromEntries(counter) };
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

export async function bundleFlows(h, wallets, mint) {
  const out = {};
  await Promise.all(wallets.map(async (w) => {
    try {
      out[w] = flowsFor(w, await h.history(w, 1, false), mint);
    } catch { /* skip this wallet */ }
  }));
  return out;
}

export async function devPastLaunches(h, dev, mint) {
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

// `asOf` replays a coin as it looked at that moment: only the history up to
// then, no present-day market or socials. Used to test Lynx against coins
// that already rugged.
export async function buildToken(key, mint, { asOf = null, budgetMs = null, pages = null } = {}) {
  const h = helius(key);
  const deadline = Date.now() + (budgetMs || scanBudgetMs());
  const deep = !!budgetMs && budgetMs > 20_000;
  // Read a deep slice of history: the launch, and as much recent activity as
  // the time budget allows (100 transactions per page).
  const [infoRes, earlyRes, recentRes, holdersRes, marketRes] = await Promise.allSettled([
    h.mintInfo(mint),
    h.history(mint, pages?.early ?? (deep ? 20 : 2), true, deadline),
    h.history(mint, pages?.recent ?? (deep ? 30 : 3), false, deadline),
    h.topHolders(mint),
    marketFor(mint),
  ]);
  // these two are the scan; the rest just make it better
  if (infoRes.status === "rejected") throw stageError("Solana RPC (token info)", infoRes.reason);
  const recentOk = recentRes.status === "fulfilled" && recentRes.value.length;
  if (earlyRes.status === "rejected" && !recentOk)
    throw stageError("Solana transaction history", earlyRes.reason);
  const info = infoRes.value;
  const recent = recentRes.status === "fulfilled" ? recentRes.value : [];
  // no launch history? fall back to the oldest recent transactions we have
  const earlyMissing = earlyRes.status === "rejected" || !earlyRes.value?.length;
  const early = earlyMissing
    ? [...recent].sort((a, b) => (a.slot || 0) - (b.slot || 0))
    : earlyRes.value;
  const holders = holdersRes.status === "fulfilled" ? await h.holderOwners(holdersRes.value) : [];
  const mk = marketRes.status === "fulfilled" ? marketRes.value
    : { market: null, name: "", symbol: "", info: null, pool: null };
  if (!early.length) throw new Error("No transactions found for this token");

  const seen = new Set(), txs = [];
  for (const tx of [...early, ...recent])
    if (!seen.has(tx.signature)) { seen.add(tx.signature); txs.push(tx); }

  const first = early[0];
  const dev = first.feePayer;
  const all = parseActivity(txs, mint);
  const liquidityEvents = asOf ? all.liquidity.filter((t) => t.ts <= asOf) : all.liquidity;
  const trades = asOf ? all.trades.filter((t) => t.ts <= asOf) : all.trades;
  const transfers = asOf ? all.transfers.filter((t) => t.ts <= asOf) : all.transfers;
  const pools = all.pools;
  const poolSet = new Set(pools);

  const important = [
    dev,
    ...holders.map((x) => x.wallet),
    ...trades.filter((t) => t.slot <= first.slot + 1).map((t) => t.wallet),
    ...trades.filter((t) => t.side === "sell").map((t) => t.wallet),
  ];
  const wanted = [...new Set(important)].filter((w) => !poolSet.has(w))
    .slice(0, deep ? MAX_FUNDER_LOOKUPS * 6 : MAX_FUNDER_LOOKUPS);

  // dev + everyone who bought in the first blocks: check what they hold now
  const earlyBuyers = trades
    .filter((t) => t.side === "buy" && t.slot <= first.slot + 1)
    .map((t) => t.wallet);
  const toCheck = [...new Set([dev, ...earlyBuyers])]
    .filter((w) => !poolSet.has(w)).slice(0, deep ? MAX_BALANCE_LOOKUPS * 5 : MAX_BALANCE_LOOKUPS);

  const launchWallets = [...new Set(earlyBuyers)]
    .filter((w) => w !== dev && !poolSet.has(w)).slice(0, deep ? MAX_BUNDLE_HISTORIES * 4 : MAX_BUNDLE_HISTORIES);

  const timeLeft = () => deadline - Date.now();
  const skip = (ms, run, fallback) => (timeLeft() > ms ? run() : Promise.resolve(fallback));

  const optional = await Promise.allSettled([
    skip(2500, () => h.fundings(wanted), { funders: {}, fundedAt: {} }),
    skip(2000, () => h.balances(toCheck, mint), {}),
    skip(2500, () => bundleFlows(h, launchWallets, mint), {}),
    skip(2500, () => devPastLaunches(h, dev, mint), null),
    asOf ? null : skip(2500, () => gatherSocial({ mint, name: mk.name, symbol: mk.symbol, dexInfo: mk.info, env: socialEnv() })
      .catch(() => null), null),
    skip(1500, () => candlesFor(mk.pool, mint, asOf), null),
    asOf ? null : skip(1500, () => rugcheckFor(mint), null),
  ]);
  const value = (i, fallback) => (optional[i].status === "fulfilled" && optional[i].value != null ? optional[i].value : fallback);
  const firstHop = value(0, { funders: {}, fundedAt: {} });
  const liveBalances = value(1, {});
  const flows = value(2, {});
  const pastLaunches = optional[3].status === "fulfilled" ? optional[3].value : null;
  const social = value(4, null);
  const candles = value(5, null);
  const rugcheck = value(6, null);

  // second hop: who funded the funders, so A→B→C chains group together
  const hopTwo = [...new Set(Object.values(firstHop.funders))]
    .filter((f) => f && !firstHop.funders[f])
    .slice(0, MAX_SECOND_HOP);
  const second = timeLeft() > 1500 && hopTwo.length
    ? await h.fundings(hopTwo).catch(() => ({ funders: {}, fundedAt: {} }))
    : { funders: {}, fundedAt: {} };
  const funders = { ...second.funders, ...firstHop.funders };
  const fundedAt = { ...second.fundedAt, ...firstHop.fundedAt };

  return {
    mint, chain: "solana", name: mk.name, symbol: mk.symbol,
    totalSupply: info.supply, devWallet: dev,
    launchSlot: first.slot, launchTs: first.timestamp,
    mintAuthority: info.mintAuthority, freezeAuthority: info.freezeAuthority,
    trades, transfers,
    // replay can't know who held what back then, so holdings are rebuilt from trades
    holders: asOf || !holders.length ? rebuildHolders(trades, transfers, info.supply, poolSet) : holders,
    funders, fundedAt,
    balances: asOf ? {} : liveBalances,
    bundleFlows: flows, pastLaunches,
    exclude: pools, market: asOf ? null : mk.market, social, candles,
    partialHistory: earlyMissing,
    liquidityEvents,
    nowTs: asOf || Math.floor(Date.now() / 1000),
    rugcheck, launch: launchStage(mk.market?.dex, rugcheck),
  };
}

// ---- handler ------------------------------------------------------------------
// Market + candles for an EVM chain, in the shape the adapter wants.
async function evmMarket(address, dexChain) {
  let pairs = [];
  try { pairs = (await dexPairs([address], dexChain)).filter((p) => p?.baseToken?.address?.toLowerCase() === address); }
  catch { pairs = []; }
  if (!pairs.length) return { market: { listed: false }, name: "", symbol: "", pool: null, priceUsd: 0, candles: null };
  const liq = (p) => p?.liquidity?.usd ?? 0;
  const best = pairs.reduce((a, b) => (liq(b) > liq(a) ? b : a));
  const tx = (w) => { const t = best?.txns?.[w]; return t ? (t.buys || 0) + (t.sells || 0) : null; };
  const market = {
    listed: true,
    liquidityUsd: pairs.reduce((s2, p) => s2 + liq(p), 0),
    marketCapUsd: best.marketCap ?? best.fdv ?? null,
    volumeH1Usd: best?.volume?.h1 ?? null,
    volumeH24Usd: best?.volume?.h24 ?? null,
    txnsH1: tx("h1"), txnsH24: tx("h24"),
    buysH1: best?.txns?.h1?.buys ?? null, sellsH1: best?.txns?.h1?.sells ?? null,
    pairCreatedTs: best.pairCreatedAt ? Math.floor(best.pairCreatedAt / 1000) : null,
    dex: best.dexId || null,
  };
  const gecko = EVM_CHAINS[dexChain]?.gecko || dexChain;
  const candles = await candlesFor(best.pairAddress, address, null, gecko).catch(() => null);
  return {
    market, candles, pool: best.pairAddress,
    priceUsd: Number(best.priceUsd || 0),
    name: best?.baseToken?.name || "", symbol: best?.baseToken?.symbol || "",
  };
}

export default async (req) => {
  const params = new URL(req.url).searchParams;
  const gate = takeToken(clientKey(req));
  if (!gate.ok)
    return json({ error: "That's a lot of scans at once. Give it a minute and try again." }, 429,
      { "retry-after": String(gate.retryAfter) });
  const mint = (params.get("mint") || "").trim();
  let chain = (params.get("chain") || "auto").toLowerCase();

  if (!MINT_RE.test(mint) && !EVM_RE.test(mint))
    return json({ error: "That doesn't look like a contract address. Paste the full address from the token page." }, 400);

  if (chain === "auto") {
    const found = await detectChain(mint);
    if (!found.chain) {
      return json({
        error: found.dexChainId
          ? `This token trades on ${found.dexChainId}, which Lynx doesn't cover yet.`
          : "Lynx couldn't find this token on any chain it covers. Check the address, or pick the chain yourself.",
      }, 404);
    }
    chain = found.chain;
  }

  if (chain !== "solana") {
    if (!EVM_CHAINS[chain]) return json({ error: "Lynx doesn't cover that chain yet." }, 400);
    if (!EVM_RE.test(mint)) return json({ error: "That doesn't look like a contract address for this chain." }, 400);
    const cacheKey = `${chain}:${mint}`;
    const hit = resultCache.get(cacheKey);
    if (hit && Date.now() - hit.at < RESULT_TTL_MS) return json({ ...hit.result, cached: true });
    try {
      const token = await buildEvmToken({ chain, token: mint, env, fetchMarket: evmMarket });
      const result = scan(token);
      resultCache.set(cacheKey, { at: Date.now(), result });
      recordScan(result).catch(() => {});
      return json(result);
    } catch (e) {
      return json({ error: String(e?.message || e) }, 502);
    }
  }

  if (!MINT_RE.test(mint))
    return json({ error: "That doesn't look like a Solana contract address. Check it and try again." }, 400);

  // replay: scan the coin as it looked N minutes after launch (for backtests)
  const minutesAfter = Number(params.get("minutes") || 0);
  const asOfParam = Number(params.get("asOf") || 0);
  if (minutesAfter > 0 || asOfParam > 0) {
    try {
      let asOf = asOfParam;
      if (!asOf) {
        const first = await helius(key).history(mint, 1, true, Date.now() + 4000);
        if (!first.length) return json({ error: "No transactions found for this token" }, 404);
        asOf = first[0].timestamp + minutesAfter * 60;
      }
      const token = await buildToken(key, mint, { asOf });
      return json({ ...scan(token), replayedAt: asOf, minutesAfterLaunch: minutesAfter || null });
    } catch (e) {
      return json({ error: `Replay failed: ${String(e?.message || e).slice(0, 160)}` }, 502);
    }
  }

  const key = env("HELIUS_API_KEY");
  if (!key)
    return json({ error: "Live scans aren't set up yet. Add HELIUS_API_KEY in the Netlify environment variables." }, 503);

  const fresh = new URL(req.url).searchParams.get("fresh") === "1";
  const cached = resultCache.get(mint);
  if (!fresh && cached && Date.now() - cached.at < RESULT_TTL_MS)
    return json({ ...cached.result, cached: true });

  try {
    const token = await Promise.race([
      buildToken(key, mint),
      new Promise((_, reject) =>
        setTimeout(() => reject(Object.assign(new Error("scan timed out"), { timedOut: true })), scanBudgetMs() + 700)),
    ]);
    const result = scan(token);
    resultCache.set(mint, { at: Date.now(), result });
    recordScan(result).catch(() => {});      // the public record; never blocks the answer
    recordInsiders(result).catch(() => {});  // who keeps turning up in launch blocks
    return json(result);
  } catch (e) {
    const msg = String(e?.message || e);
    if (e?.timedOut)
      return json({ error: "This coin has too much history to read inside the time limit. Try again, or raise SCAN_TIME_BUDGET_MS if your Netlify plan allows longer functions." }, 504);
    if (/isn't a Solana token|No transactions/.test(msg)) return json({ error: msg }, 404);
    return json({
      error: e?.stage
        ? `${e.stage} didn't answer in time. That's usually a rate limit on the free tier, so try again in a minute.`
        : "The scan couldn't finish. Try again in a minute.",
      detail: msg.slice(0, 200),
    }, 502);
  }
};

export const config = { path: "/api/scan" };
