import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzeCandles } from "../site/js/chart.mjs";
import { scan } from "../site/js/engine.mjs";
import { clean, fakePump, pulledLiquidity, devExited } from "../site/js/fakes.mjs";

const candle = (i, o, c, h = Math.max(o, c), l = Math.min(o, c)) => ({ t: i * 60, o, h, l, c, v: 1 });

test("staircase pump is detected", () => {
  const cs = [];
  let p = 1;
  for (let i = 0; i < 30; i++) { cs.push(candle(i, p, p * 1.2, p * 1.21, p * 0.999)); p *= 1.2; }
  const a = analyzeCandles(cs);
  assert.ok(a.staircase);
  assert.ok(a.maxPullback < 0.02, String(a.maxPullback));
  assert.equal(a.dipsRecovered, 0);
});

test("a candle's own range isn't a dip", () => {
  const cs = Array.from({ length: 20 }, (_, i) => candle(i, 2 ** i, 2 ** (i + 1)));
  assert.equal(analyzeCandles(cs).maxPullback, 0);
});

test("dips that recover are counted", () => {
  const prices = [1, 2, 3, 2.2, 2.4, 3.5, 4, 3, 3.2, 5, 6, 6.5, 6, 7, 8, 7.5];
  const cs = prices.map((p, i) => candle(i, i ? prices[i - 1] : p, p));
  const a = analyzeCandles(cs);
  assert.equal(a.dipsRecovered, 2);
  assert.ok(!a.staircase);
});

test("crash right after the top", () => {
  const prices = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 0.5, 0.4];
  const cs = prices.map((p, i) => candle(i, i ? prices[i - 1] : p, p));
  const a = analyzeCandles(cs);
  assert.ok(a.dropFromPeak > 0.9);
  assert.ok(a.minutesSincePeak <= 2);
});

test("too few candles gives no verdict", () => {
  assert.equal(analyzeCandles([candle(0, 1, 2)]), null);
});

test("fake pump chart is a straight-line pump", () => {
  assert.ok(scan(fakePump()).banners.some((b) => b.title === "Straight-line pump"));
});

test("pulled liquidity is critical, and the crash is reported too", () => {
  const v = scan(pulledLiquidity());
  assert.ok(v.banners.some((b) => b.key === "liquidity-pull" && b.severity === "critical"));
  assert.ok(v.banners.some((b) => b.key === "crashed"));
  assert.equal(v.verdict, "avoid");
});

test("clean coin looks organic, with every signal explained", () => {
  const v = scan(clean());
  assert.equal(v.verdict, "organic");
  assert.ok(v.organic.passed >= 6);
  assert.ok(v.chart.points.length > 10);
});

test("no chart means no organic label", () => {
  const coin = clean();
  coin.candles = null;
  const v = scan(coin);
  assert.equal(v.verdict, "clear");
  assert.equal(v.organic.looksOrganic, false);
});

test("a staircase chart blocks the organic label", () => {
  const coin = clean();
  let p = 1e-5;
  coin.candles = Array.from({ length: 30 }, (_, i) => { const c = candle(i, p, p * 1.25, p * 1.26, p * 0.999); p *= 1.25; return c; });
  const v = scan(coin);
  assert.notEqual(v.verdict, "organic");
  assert.notEqual(v.verdict, "clear");
});

test("dev exited coin without chart stays at no obvious red flags", () => {
  assert.equal(scan(devExited()).verdict, "clear");
});

test("one-sided trading is flagged", () => {
  const coin = clean();
  coin.market = { ...coin.market, buysH1: 950, sellsH1: 50 };
  assert.ok(scan(coin).banners.some((b) => b.title === "Hardly anyone is selling"));
});
