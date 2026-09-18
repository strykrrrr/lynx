import { test } from "node:test";
import assert from "node:assert/strict";
import { scan } from "../site/js/engine.mjs";
import { pumpDumpCycles, clean, tooNew, fakePump } from "../site/js/fakes.mjs";
import { candlesFromTrades, analyzeCandles } from "../site/js/chart.mjs";

test("pump and dump cycles are caught on a 13-minute-old coin", () => {
  const v = scan(pumpDumpCycles());
  assert.equal(v.verdict, "avoid");
  assert.ok(v.score >= 85);
  assert.ok(v.banners.some((b) => b.key === "pump-dump-cycles" && b.severity === "critical"));
  assert.equal(v.chartFromTrades, true);
});

test("two high-risk warnings mean Avoid, not Risky", () => {
  const coin = fakePump();
  const v = scan(coin);
  assert.equal(v.verdict, "avoid");
  assert.ok(v.banners.filter((b) => b.severity === "high").length >= 2);
});

test("failed organic signs push the score up", () => {
  const good = scan(clean());
  const bad = scan(pumpDumpCycles());
  assert.ok(bad.organic.passed / bad.organic.known < 0.5);
  assert.ok(bad.score - good.score > 50);
});

test("mostly failed organic signs can't be better than Risky", () => {
  const coin = clean();
  coin.market = { ...coin.market, buysH1: 5000, sellsH1: 20, volumeH1Usd: 6000, txnsH1: 5020,
    marketCapUsd: 2_000_000, volumeH24Usd: 30_000, liquidityUsd: 20_000, pairCreatedTs: coin.nowTs - 3600 };
  coin.trades = coin.trades.map((t) => ({ ...t, feeSol: 0.000005, solAmount: 0.005 }));
  coin.social = { links: {} };
  const v = scan(coin);
  assert.ok(v.organic.passed / v.organic.known < 0.5, `${v.organic.passed}/${v.organic.known}`);
  assert.notEqual(v.verdict, "clear");
  assert.notEqual(v.verdict, "organic");
});

test("a healthy coin still scores low", () => {
  const v = scan(clean());
  assert.ok(v.score < 20, String(v.score));
  assert.equal(v.verdict, "organic");
});

test("young coins never get a green verdict", () => {
  const v = scan(tooNew());
  assert.equal(v.verdict, "unknown");
  assert.equal(v.tooEarly, true);
});

test("candles built from trades ignore gaps in the sample", () => {
  const trades = [];
  for (let i = 0; i < 40; i++) trades.push({ ts: 10_000 + i * 5, solAmount: 1, tokenAmount: 100 - i });
  trades.push({ ts: 99_999, solAmount: 1, tokenAmount: 1e6 });   // much later, way lower price
  const cs = candlesFromTrades(trades);
  assert.ok(cs.length >= 10);
  assert.ok(analyzeCandles(cs).worstCandle < 0.5);
});
