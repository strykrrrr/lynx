import { test } from "node:test";
import assert from "node:assert/strict";
import { positionPnl, summarise } from "../site/js/walletscore.mjs";
import { walletBody, startWalletJob, stepWalletJob } from "../netlify/functions/wallet.mjs";
import { positionsFromTransfers } from "../netlify/shared/evm-wallet.mjs";

test("each position knows whether it's held, partly sold, or closed", () => {
  const base = { spent: 10, received: 0, bought: 1000, sold: 0, priceNow: 0.03 };
  assert.equal(positionPnl(base).status, "open");
  assert.equal(positionPnl({ ...base, sold: 500, received: 12 }).status, "partial");
  assert.equal(positionPnl({ ...base, sold: 1000, received: 25 }).status, "closed");
});

test("PnL splits what was banked from what's still riding", () => {
  const r = positionPnl({ spent: 10, received: 12, bought: 1000, sold: 500, priceNow: 0.03 });
  assert.equal(r.realized, 7);      // got 12 back for half the cost (5)
  assert.equal(r.unrealized, 10);   // 500 left worth 15, cost 5
  assert.equal(r.total, 17);
  assert.equal(r.pct, 170);
});

test("a position with no current price still shows what's been realised", () => {
  const r = positionPnl({ spent: 10, received: 4, bought: 100, sold: 50, priceNow: null });
  assert.equal(r.realized, -1);
  assert.equal(r.unrealized, null);
});

test("the summary has best and worst trades and counts by status", () => {
  const s = summarise([
    { mint: "a", symbol: "WIN", spent: 1, received: 5, bought: 10, sold: 10 },
    { mint: "b", symbol: "LOSS", spent: 4, received: 1, bought: 10, sold: 10 },
    { mint: "c", symbol: "HOLD", spent: 2, received: 0, bought: 10, sold: 0, priceNow: 0.5 },
  ]);
  assert.equal(s.bestTrade.symbol, "WIN");
  assert.equal(s.worstTrade.symbol, "LOSS");
  assert.equal(s.closedPositions, 2);
  assert.equal(s.openPositions, 1);
  assert.equal(s.realizedPnl, 1);
  assert.equal(s.unrealizedPnl, 3);
});

test("the page gets every position, newest first, not just eight", () => {
  const positions = Array.from({ length: 25 }, (_, i) => ({
    mint: `m${i}`, symbol: `T${i}`, spent: 1, received: i % 2 ? 2 : 0, bought: 10, sold: i % 2 ? 10 : 0,
    firstBuy: 1000 + i, lastTs: 2000 + i, priceNow: 0.1,
  }));
  const body = walletBody("W", { positions, txs: 100 });
  assert.equal(body.positions.length, 25);
  assert.equal(body.positions[0].symbol, "T24");
  assert.ok(body.positions.every((p) => ["open", "partial", "closed"].includes(p.status)));
  assert.equal(body.recent.length, 8, "older pages still work");
});

test("a Solana wallet's full history is read in chunks", async () => {
  process.env.HELIUS_API_KEY = "k";
  const W = "Wallet111111111111111111111111111111111111";
  const page = (n) => Array.from({ length: n === 2 ? 40 : 100 }, (_, i) => ({
    signature: `p${n}-${i}`, feePayer: W, timestamp: 10_000 - n * 100 - i, fee: 5000,
    tokenTransfers: [{ mint: `Coin${n}`, fromUserAccount: "Pool", toUserAccount: W, tokenAmount: 10 }],
    accountData: [{ account: W, nativeBalanceChange: -0.5e9 }],
  }));
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("dexscreener")) return new Response("[]", { headers: { "content-type": "application/json" } });
    const before = new URL(u).searchParams.get("before-signature");
    const n = before ? Number(before.split("-")[0].slice(1)) + 1 : 0;
    return new Response(JSON.stringify(n > 2 ? [] : page(n)), { headers: { "content-type": "application/json" } });
  };
  const jobs = new Map();
  const io = {
    saveJob: async (id, j) => { jobs.set(id, JSON.parse(JSON.stringify(j))); return true; },
    readJob: async (id) => jobs.get(id) || null,
  };
  const job = await startWalletJob(W, io);
  let cur = job;
  for (let i = 0; i < 10 && cur.state !== "done" && cur.state !== "failed"; i++) cur = await stepWalletJob(job.id, io);
  assert.equal(cur.state, "done", cur.error || "");
  assert.equal(cur.txs, 240, "every page was read");
  assert.equal(cur.result.positions.length, 3);
  assert.equal(cur.result.full, true);
});

test("EVM transfers become positions, with stablecoins counted at their value", () => {
  const me = "0x1111111111111111111111111111111111111111";
  const at = (s) => ({ blockTimestamp: new Date(s * 1000).toISOString() });
  const transfers = [
    // bought TOKEN with 1 ETH
    { hash: "a", from: me, to: "0xpool", value: 1, asset: "ETH", category: "external", metadata: at(100) },
    { hash: "a", from: "0xpool", to: me, value: 1000, asset: "TOK", category: "erc20", rawContract: { address: "0xtok" }, metadata: at(100) },
    // sold half for 3,000 USDC (1 ETH at $3,000)
    { hash: "b", from: me, to: "0xpool", value: 500, asset: "TOK", category: "erc20", rawContract: { address: "0xtok" }, metadata: at(200) },
    { hash: "b", from: "0xpool", to: me, value: 3000, asset: "USDC", category: "erc20", rawContract: { address: "0xusdc" }, metadata: at(200) },
  ];
  const [p] = positionsFromTransfers(transfers, me, { wrapped: null, nativeUsd: 3000, nativeSymbol: "ETH" });
  assert.equal(p.spent, 1);
  assert.equal(p.received, 1);
  assert.equal(p.bought, 1000);
  assert.equal(p.sold, 500);
  assert.equal(positionPnl({ ...p, priceNow: 0.002 }).status, "partial");
});
