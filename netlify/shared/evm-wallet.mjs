// Wallet history on EVM chains (Ethereum, Base, BNB, Robinhood), read through
// Alchemy's transfer API, which includes native coin moves that plain event logs
// don't show. Produces the same per-coin positions as the Solana reader.
import { EVM_CHAINS, resolveRpcUrls } from "./evm.mjs";
import { enrich } from "./wallet-profile.mjs";

const STABLES = new Set(["USDC", "USDT", "DAI", "USDBC", "USDC.E", "FDUSD"]);
const PAGE = "0x3e8";   // 1,000 transfers per call

async function call(url, method, params) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(9000),
  });
  if (!res.ok) throw new Error(`${new URL(url).host} returned ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(body.error.message || "RPC error");
  return body.result;
}

async function transfersFor(url, address, direction, { maxPages, deadline, categories }) {
  const out = [];
  let pageKey;
  for (let i = 0; i < maxPages && Date.now() < deadline; i++) {
    const params = {
      fromBlock: "0x0", toBlock: "latest", category: categories, withMetadata: true,
      excludeZeroValue: true, maxCount: PAGE, order: "desc",
      [direction === "out" ? "fromAddress" : "toAddress"]: address,
    };
    if (pageKey) params.pageKey = pageKey;
    const result = await call(url, "alchemy_getAssetTransfers", [params]);
    out.push(...(result?.transfers || []));
    pageKey = result?.pageKey;
    if (!pageKey) break;
  }
  return { transfers: out, complete: !pageKey };
}

// Group transfers by transaction: what went out, what came in, and which tokens.
export function positionsFromTransfers(transfers, address, { wrapped, nativeUsd, nativeSymbol }) {
  const me = address.toLowerCase();
  const byTx = new Map();
  for (const t of transfers) {
    const hash = t.hash;
    if (!byTx.has(hash)) byTx.set(hash, { ts: 0, nativeIn: 0, nativeOut: 0, tokens: new Map() });
    const tx = byTx.get(hash);
    const ts = t.metadata?.blockTimestamp ? Math.floor(Date.parse(t.metadata.blockTimestamp) / 1000) : 0;
    tx.ts = Math.max(tx.ts, ts);
    const incoming = (t.to || "").toLowerCase() === me;
    const outgoing = (t.from || "").toLowerCase() === me;
    if (!incoming && !outgoing) continue;
    const value = Number(t.value || 0);
    const contract = (t.rawContract?.address || "").toLowerCase();
    const symbol = (t.asset || "").toUpperCase();

    const isNative = t.category === "external" || t.category === "internal" ||
      (wrapped && contract === wrapped) || symbol === nativeSymbol || symbol === `W${nativeSymbol}`;
    const isStable = STABLES.has(symbol);
    if (isNative || isStable) {
      const inNative = isStable ? (nativeUsd ? value / nativeUsd : 0) : value;
      if (incoming) tx.nativeIn += inNative; else tx.nativeOut += inNative;
      continue;
    }
    if (t.category !== "erc20" || !contract) continue;
    if (!tx.tokens.has(contract)) tx.tokens.set(contract, { in: 0, out: 0, symbol: t.asset || "" });
    const tok = tx.tokens.get(contract);
    if (incoming) tok.in += value; else tok.out += value;
  }

  const positions = {};
  for (const tx of byTx.values()) {
    const bought = [...tx.tokens.entries()].filter(([, v]) => v.in > 0 && v.out === 0);
    const sold = [...tx.tokens.entries()].filter(([, v]) => v.out > 0 && v.in === 0);
    const spend = tx.nativeOut - tx.nativeIn;
    const get = (mint, symbol) => positions[mint] ||= {
      mint, symbol, spent: 0, received: 0, bought: 0, sold: 0, firstBuy: null, lastSell: null, lastTs: 0,
    };
    if (bought.length && spend > 0) {
      for (const [mint, v] of bought) {
        const p = get(mint, v.symbol);
        p.spent += spend / bought.length;
        p.bought += v.in;
        p.firstBuy = p.firstBuy == null ? tx.ts : Math.min(p.firstBuy, tx.ts);
        p.lastTs = Math.max(p.lastTs, tx.ts);
      }
    } else if (sold.length && spend < 0) {
      for (const [mint, v] of sold) {
        const p = get(mint, v.symbol);
        p.received += -spend / sold.length;
        p.sold += v.out;
        p.lastSell = Math.max(p.lastSell || 0, tx.ts);
        p.lastTs = Math.max(p.lastTs, tx.ts);
      }
    }
  }
  return Object.values(positions);
}

async function nativePrice(cfg, env) {
  const wrapped = cfg.wrapped || (cfg.wrappedEnv && env(cfg.wrappedEnv));
  if (!wrapped) return null;
  try {
    const res = await fetch(`https://api.dexscreener.com/tokens/v1/${cfg.dex}/${wrapped}`, { signal: AbortSignal.timeout(6000) });
    const pairs = (await res.json()) || [];
    const best = pairs.sort((a, b) => (b?.liquidity?.usd || 0) - (a?.liquidity?.usd || 0))[0];
    return best ? Number(best.priceUsd || 0) || null : null;
  } catch {
    return null;
  }
}

export async function buildEvmWalletProfile({ chain, address, env, full = false }) {
  const cfg = EVM_CHAINS[chain];
  if (!cfg) throw new Error("Unsupported chain");
  const [url] = resolveRpcUrls(env(cfg.rpcEnv), cfg);
  if (!url || !/alchemy\.com/.test(url))
    throw new Error(`Wallet checks on ${cfg.name} need an Alchemy RPC. Set ${cfg.rpcEnv} to your Alchemy URL for ${cfg.name}.`);

  const deadline = Date.now() + 7000;
  const maxPages = full ? 12 : 2;
  let categories = ["external", "internal", "erc20"];
  let sent, got;
  try {
    [sent, got] = await Promise.all([
      transfersFor(url, address, "out", { maxPages, deadline, categories }),
      transfersFor(url, address, "in", { maxPages, deadline, categories }),
    ]);
  } catch {
    // some chains don't offer internal transfers; try without them
    categories = ["external", "erc20"];
    [sent, got] = await Promise.all([
      transfersFor(url, address, "out", { maxPages, deadline, categories }),
      transfersFor(url, address, "in", { maxPages, deadline, categories }),
    ]);
  }
  const all = [...sent.transfers, ...got.transfers];
  const times = all.map((t) => Date.parse(t.metadata?.blockTimestamp || "") / 1000).filter(Boolean);
  const nativeUsd = await nativePrice(cfg, env);
  const wrapped = (cfg.wrapped || (cfg.wrappedEnv && env(cfg.wrappedEnv)) || "").toLowerCase() || null;
  const positions = await enrich(positionsFromTransfers(all, address, {
    wrapped, nativeUsd, nativeSymbol: cfg.native || "ETH",
  }), cfg.dex);

  return {
    wallet: address,
    txs: new Set(all.map((t) => t.hash)).size,
    firstSeen: times.length ? Math.min(...times) : null,
    lastSeen: times.length ? Math.max(...times) : null,
    positions,
    complete: sent.complete && got.complete,
    unit: cfg.native || "ETH",
  };
}
