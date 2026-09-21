// Reads a wallet's trading and turns it into positions per coin, so the scoring
// in site/js/walletscore.mjs has something to judge. Positions are kept as small
// per-coin totals, so a wallet's whole history can be read in chunks.
import { helius } from "../functions/scan.mjs";

const LAMPORTS = 1e9;
const DEX_BATCH = 30;
const DEAD_LIQUIDITY = 500;
export const MAX_ENRICH = 300;         // coins looked up on DEX Screener per wallet
const QUOTE_SYMBOLS = new Set(["SOL", "WSOL"]);
const IGNORE_MINTS = new Set([
  "So11111111111111111111111111111111111111112",
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
]);

// Add a batch of transactions to running per-coin totals.
export function accumulate(byMint, txs, wallet) {
  for (const tx of txs) {
    if (tx.transactionError || tx.feePayer !== wallet) continue;
    const acc = (tx.accountData || []).find((a) => a.account === wallet);
    const sol = (acc?.nativeBalanceChange || 0) / LAMPORTS;
    if (Math.abs(sol) < 0.001) continue;
    for (const move of tx.tokenTransfers || []) {
      const mint = move.mint;
      if (!mint || IGNORE_MINTS.has(mint)) continue;
      const incoming = move.toUserAccount === wallet;
      const outgoing = move.fromUserAccount === wallet;
      if (!incoming && !outgoing) continue;
      if (!byMint[mint])
        byMint[mint] = { mint, spent: 0, received: 0, bought: 0, sold: 0, firstBuy: null, lastSell: null, lastTs: 0 };
      const p = byMint[mint];
      p.lastTs = Math.max(p.lastTs, tx.timestamp || 0);
      if (incoming && sol < 0) {
        p.spent += Math.abs(sol);
        p.bought += move.tokenAmount;
        p.firstBuy = p.firstBuy == null ? tx.timestamp : Math.min(p.firstBuy, tx.timestamp);
      } else if (outgoing && sol > 0) {
        p.received += sol;
        p.sold += move.tokenAmount;
        p.lastSell = Math.max(p.lastSell || 0, tx.timestamp);
      }
    }
  }
  return byMint;
}

export function positionsFrom(txs, wallet) {
  return Object.values(accumulate({}, txs, wallet)).filter((p) => p.spent > 0 || p.received > 0);
}

// Symbol, whether it's dead, when it launched, and its price now in SOL.
export async function enrich(positions, chain = "solana") {
  const list = [...positions].sort((a, b) => b.spent - a.spent).slice(0, MAX_ENRICH);
  const info = new Map();
  for (let i = 0; i < list.length; i += DEX_BATCH) {
    const batch = list.slice(i, i + DEX_BATCH).map((p) => p.mint);
    try {
      const res = await fetch(`https://api.dexscreener.com/tokens/v1/${chain}/${batch.join(",")}`,
        { signal: AbortSignal.timeout(8000) });
      if (!res.ok) continue;
      for (const pair of (await res.json()) || []) {
        const address = pair?.baseToken?.address;
        if (!address) continue;
        const liq = pair?.liquidity?.usd ?? 0;
        const prev = info.get(address.toLowerCase());
        if (prev && prev.liquidity >= liq) continue;
        const quote = (pair?.quoteToken?.symbol || "").toUpperCase();
        info.set(address.toLowerCase(), {
          liquidity: liq,
          created: pair.pairCreatedAt ? Math.floor(pair.pairCreatedAt / 1000) : null,
          symbol: pair?.baseToken?.symbol || "",
          priceNative: Number(pair.priceNative || 0),
          quote,
          priceUsd: Number(pair.priceUsd || 0),
        });
      }
    } catch { /* skip this batch */ }
  }
  for (const p of positions) {
    const meta = info.get(p.mint.toLowerCase());
    p.symbol = meta?.symbol || p.symbol || "";
    p.dead = meta ? meta.liquidity < DEAD_LIQUIDITY : null;
    p.secondsAfterLaunch = meta?.created && p.firstBuy ? p.firstBuy - meta.created : null;
    // current price in the chain's native coin, when the pool is priced in it
    p.priceNative = meta && (QUOTE_SYMBOLS.has(meta.quote) || meta.quote === "WETH" || meta.quote === "ETH" ||
      meta.quote === "WBNB" || meta.quote === "BNB") ? meta.priceNative : null;
    p.priceUsd = meta?.priceUsd || null;
  }
  return positions;
}

export async function buildWalletProfile(key, wallet, { pages = 4, deadline = Date.now() + 7000 } = {}) {
  const h = helius(key);
  const txs = await h.history(wallet, pages, false, deadline);
  if (!txs.length) return { wallet, positions: [], txs: 0 };

  const positions = await enrich(positionsFrom(txs, wallet));
  const fees = txs.map((t) => t.fee).filter((f) => typeof f === "number");
  return {
    wallet,
    txs: txs.length,
    cheapFeeShare: fees.length >= 10 ? fees.filter((f) => f <= 10_000).length / fees.length : null,
    firstSeen: txs[txs.length - 1]?.timestamp ?? null,
    lastSeen: txs[0]?.timestamp ?? null,
    positions,
    complete: txs.length < pages * 100,
  };
}
