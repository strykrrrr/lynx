// Follows a wallet and reports when it sells. Built for copy traders: when the
// account you followed into a coin starts exiting, you hear about it straight
// away rather than after the candle.
import { helius } from "../functions/scan.mjs";

const SELL_MIN_SOL = 0.05;    // ignore dust

// Pull a wallet's recent trades and keep the sells we haven't reported yet.
export function sellsSince(txs, wallet, lastSig) {
  const out = [];
  for (const tx of txs) {
    if (tx.signature === lastSig) break;              // caught up
    if (tx.transactionError || tx.feePayer !== wallet) continue;
    const moves = tx.tokenTransfers || [];
    const acc = (tx.accountData || []).find((a) => a.account === wallet);
    const sol = (acc?.nativeBalanceChange || 0) / 1e9;
    if (sol <= SELL_MIN_SOL) continue;                // only wallet-gets-SOL trades
    const sent = moves.filter((m) => m.fromUserAccount === wallet && m.mint);
    if (!sent.length) continue;
    const byMint = new Map();
    for (const m of sent) byMint.set(m.mint, (byMint.get(m.mint) || 0) + m.tokenAmount);
    for (const [mint, amount] of byMint)
      out.push({ signature: tx.signature, ts: tx.timestamp, mint, amount, sol: Math.round(sol * 100) / 100 });
  }
  return out.reverse();       // oldest first
}

export async function checkWallet(key, wallet, lastSig) {
  const h = helius(key);
  const txs = await h.history(wallet, 1, false, Date.now() + 6000);
  if (!txs.length) return { sells: [], lastSig };
  return { sells: sellsSince(txs, wallet, lastSig), lastSig: txs[0].signature };
}

export function formatSell(sell, label) {
  const who = label ? `*${label}*` : `\`${sell.wallet || ""}\``;
  return `🚨 ${who} just sold\n` +
    `${sell.sol} SOL out of \`${sell.mint}\`\n` +
    `https://solscan.io/tx/${sell.signature}`;
}
