import { test } from "node:test";
import assert from "node:assert/strict";
import { parseActivity } from "../netlify/functions/scan.mjs";
import { scan } from "../site/js/engine.mjs";
import { clean } from "../site/js/fakes.mjs";
import { needsDeepScan } from "../site/js/backtest.mjs";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const tx = (sig, payer, type, moves, sol) => ({
  signature: sig, feePayer: payer, timestamp: 1, slot: 1, type, fee: 5000,
  tokenTransfers: moves, accountData: [{ account: payer, nativeBalanceChange: sol * 1e9 }],
});

test("deposits and withdrawals are told apart from swaps", () => {
  const r = parseActivity([
    tx("add", "Team", "ADD_LIQUIDITY", [{ mint: "T", fromUserAccount: "Team", toUserAccount: "Pool", tokenAmount: 5e8 }], 0),
    tx("pull", "Team", "WITHDRAW_LIQUIDITY", [
      { mint: "T", fromUserAccount: "Pool", toUserAccount: "Team", tokenAmount: 1e8 },
      { mint: USDC, fromUserAccount: "Pool", toUserAccount: "Team", tokenAmount: 8e7 }], 0),
    tx("buy", "Buyer", "SWAP", [{ mint: "T", fromUserAccount: "Pool", toUserAccount: "Buyer", tokenAmount: 1000 }], -1),
    tx("sell", "Seller", "SWAP", [{ mint: "T", fromUserAccount: "Seller", toUserAccount: "Pool", tokenAmount: 500 }], 0.6),
  ], "T");
  assert.deepEqual(r.liquidity.map((l) => l.kind), ["add", "remove"]);
  assert.equal(r.liquidity[1].quoteUsd, 8e7);
  assert.deepEqual(r.trades.map((t) => t.side), ["buy", "sell"], "swaps are untouched");
});

test("receiving the token and SOL together is a withdrawal even without a type label", () => {
  const r = parseActivity([
    tx("x", "Team", "UNKNOWN", [{ mint: "T", fromUserAccount: "Pool", toUserAccount: "Team", tokenAmount: 1e7 }], 250),
  ], "T");
  assert.equal(r.liquidity[0].kind, "remove");
  assert.equal(r.trades.length, 0);
});

test("the team pulling liquidity is critical", () => {
  const coin = clean();
  coin.liquidityEvents = [
    { sig: "a", wallet: coin.devWallet, ts: coin.launchTs, slot: coin.launchSlot, kind: "add", tokenAmount: 6e8, quoteSol: 0, quoteUsd: 0 },
    { sig: "b", wallet: coin.devWallet, ts: coin.launchTs + 3000, slot: coin.launchSlot + 3000, kind: "remove", tokenAmount: 1e8, quoteSol: 0, quoteUsd: 87e6 },
  ];
  const v = scan(coin);
  const b = v.banners.find((x) => x.key === "lp-pulled");
  assert.equal(b.severity, "critical");
  assert.match(b.meaning, /\$87\.0M/);
  assert.equal(v.verdict, "avoid");
});

test("the team supplying unlocked liquidity is high risk before they pull it", () => {
  const coin = clean();
  coin.liquidityEvents = [
    { sig: "a", wallet: coin.devWallet, ts: coin.launchTs, slot: coin.launchSlot, kind: "add", tokenAmount: 6e8, quoteSol: 0, quoteUsd: 0 },
  ];
  const b = scan(coin).banners.find((x) => x.key === "lp-team");
  assert.equal(b.severity, "high");
});

test("locked team liquidity isn't flagged, and outsiders withdrawing isn't a rug", () => {
  const coin = clean();
  coin.launch = { stage: "pool", venue: "meteora", lpLockedPct: 100 };
  coin.liquidityEvents = [
    { sig: "a", wallet: coin.devWallet, ts: coin.launchTs, slot: coin.launchSlot, kind: "add", tokenAmount: 6e8, quoteSol: 0, quoteUsd: 0 },
    { sig: "b", wallet: "SomeMarketMaker", ts: coin.launchTs + 50, slot: coin.launchSlot + 50, kind: "remove", tokenAmount: 1e6, quoteSol: 5, quoteUsd: 0 },
  ];
  const v = scan(coin);
  assert.ok(!v.banners.some((x) => x.key === "lp-team" || x.key === "lp-pulled"));
});

test("thin replays get re-read in chunks", () => {
  const opts = { isEvm: false, minutes: 15, deep: true };
  assert.equal(needsDeepScan({ coverage: 0.3, checks: [] }, opts), true, "LIBRA's case: almost no data");
  assert.equal(needsDeepScan({ error: "timeout" }, opts), true);
  const rich = { coverage: 0.9, checks: Array.from({ length: 12 }, () => ({ risk: 0.1 })) };
  assert.equal(needsDeepScan(rich, opts), false);
  assert.equal(needsDeepScan({ coverage: 0.1 }, { ...opts, deep: false }), false);
  assert.equal(needsDeepScan({ coverage: 0.1 }, { ...opts, isEvm: true }), false);
});
