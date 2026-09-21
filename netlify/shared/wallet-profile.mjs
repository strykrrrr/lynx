// Reads a wallet's recent trading and turns it into positions per coin, so the
// scoring in site/js/walletscore.mjs has something to judge.
import { helius } from "../functions/scan.mjs";

const LAMPORTS = 1e9;
const MAX_TOKENS_CHECKED = 60;
const DEX_BATCH = 30;
const DEAD_LIQUIDITY = 500;
const IGNORE_MINTS = new Set([
  "So11111111111111111111111111111111111111112",              // wrapped SOL
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",             // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",             // USDT
]);

// Group a wallet's swaps into one position per coin.
export function positionsFrom(txs, wallet) {
  const byMint = new Map();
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
      if (!byMint.has(mint))
        byMint.set(mint, { mint, spent: 0, received: 0, bought: 0, sold: 0, firstBuy: null, lastSell: null });
      const p = byMint.get(mint);
      if (incoming && sol < 0) {                 // bought
        p.spent += Math.abs(sol);
        p.bought += move.tokenAmount;
        p.firstBuy = p.firstBuy == null ? tx.timestamp : Math.min(p.firstBuy, tx.timestamp);
      } else if (outgoing && sol > 0) {          // sold
        p.received += sol;
        p.sold += move.tokenAmount;
        p.lastSell = Math.max(p.lastSell || 0, tx.timestamp);
      }
    }
  }
  return [...byMint.values()].filter((p) => p.spent > 0 || p.received > 0);
}

async function dexInfo(mints) {
  const out = new Map();
  for (let i = 0; i < mints.length; i += DEX_BATCH) {
    try {
      const res = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${mints.slice(i, i + DEX_BATCH).join(",")}`,
        { signal: AbortSignal.timeout(8000) });
      if (!res.ok) continue;
      for (const pair of (await res.json()) || []) {
        const address = pair?.baseToken?.address;
        if (!address) continue;
        const liq = pair?.liquidity?.usd ?? 0;
        const created = pair.pairCreatedAt ? Math.floor(pair.pairCreatedAt / 1000) : null;
        const prev = out.get(address);
        if (!prev || liq > prev.liquidity) out.set(address, { liquidity: liq, created, symbol: pair?.baseToken?.symbol || "" });
      }
    } catch { /* skip this batch */ }
  }
  return out;
}

export async function buildWalletProfile(key, wallet, { pages = 4, deadline = Date.now() + 7000 } = {}) {
  const h = helius(key);
  const txs = await h.history(wallet, pages, false, deadline);
  if (!txs.length) return { wallet, positions: [], txs: 0 };

  const positions = positionsFrom(txs, wallet)
    .sort((a, b) => b.spent - a.spent)
    .slice(0, MAX_TOKENS_CHECKED);

  const info = await dexInfo(positions.map((p) => p.mint));
  for (const p of positions) {
    const meta = info.get(p.mint);
    p.symbol = meta?.symbol || "";
    p.dead = meta ? meta.liquidity < DEAD_LIQUIDITY : null;
    p.secondsAfterLaunch = meta?.created && p.firstBuy ? p.firstBuy - meta.created : null;
  }
  const fees = txs.map((t) => t.fee).filter((f) => typeof f === "number");
  const cheapFeeShare = fees.length >= 10 ? fees.filter((f) => f <= 10_000).length / fees.length : null;

  return {
    wallet,
    txs: txs.length,
    cheapFeeShare,
    firstSeen: txs[txs.length - 1]?.timestamp ?? null,
    lastSeen: txs[0]?.timestamp ?? null,
    positions,
  };
}
