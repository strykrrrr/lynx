import { test } from "node:test";
import assert from "node:assert/strict";
import { LruMap, escapeMarkdown, rateLimiter } from "../netlify/shared/limits.mjs";
import { sanitize, scan } from "../site/js/engine.mjs";
import { clean, fakePump } from "../site/js/fakes.mjs";
import { formatScan } from "../netlify/functions/telegram.mjs";

test("broken data can't produce a NaN score", () => {
  const base = clean();
  const broken = {
    ...base,
    totalSupply: 1e9,
    trades: [...base.trades, { sig: "x", wallet: "w", ts: NaN, slot: 1, side: "buy", tokenAmount: NaN, solAmount: NaN, feeSol: NaN }],
    holders: [...base.holders, { wallet: "bad", amount: NaN }],
    market: { ...base.market, liquidityUsd: NaN, marketCapUsd: Infinity },
  };
  const v = scan(broken);
  assert.ok(Number.isFinite(v.score));
  assert.ok(v.score >= 0 && v.score <= 100);
});

test("a token with no readable supply says so instead of guessing", () => {
  const v = scan({ ...clean(), totalSupply: 0 });
  assert.equal(v.verdict, "unknown");
  assert.match(v.error, /supply/);
});

test("sanitize drops junk but keeps good rows", () => {
  const out = sanitize({
    totalSupply: 100,
    trades: [{ sig: "a", wallet: "w", ts: 1, slot: 1, side: "buy", tokenAmount: 5, solAmount: NaN },
      { sig: "b", wallet: "", ts: 1, slot: 1, side: "buy", tokenAmount: 5, solAmount: 1 }],
    transfers: [{ src: "a", dst: "b", amount: 1 }, { src: "a", dst: "b", amount: NaN }],
    holders: [{ wallet: "h", amount: 1 }, { wallet: "h2", amount: -5 }],
    candles: [{ t: 1, o: 1, h: 1, l: 1, c: 1 }, { t: 2, o: 0, h: 1, l: 1, c: 1 }],
  });
  assert.equal(out.trades.length, 1);
  assert.equal(out.trades[0].solAmount, 0);
  assert.equal(out.transfers.length, 1);
  assert.equal(out.holders.length, 1);
  assert.equal(out.candles.length, 1);
});

test("repeat scans don't change the input or the answer", () => {
  const coin = fakePump();
  const snapshot = JSON.stringify(coin);
  const a = scan(coin), b = scan(coin);
  assert.equal(a.score, b.score);
  assert.equal(JSON.stringify(coin), snapshot);
});

test("score drivers explain the number", () => {
  const v = scan(fakePump());
  assert.ok(v.drivers.length >= 3);
  assert.ok(v.drivers[0].weight >= v.drivers[1].weight);
  assert.ok(v.drivers.every((d) => d.label && Number.isFinite(d.weight)));
});

test("big coins stay fast", () => {
  const coin = clean();
  for (let i = 0; i < 5000; i++)
    coin.trades.push({ sig: `t${i}`, wallet: `w${i % 900}`, ts: coin.launchTs + i, slot: coin.launchSlot + i,
      side: i % 3 ? "buy" : "sell", tokenAmount: 1000 + i, solAmount: 0.05, feeSol: 0.001 });
  const start = Date.now();
  scan(coin);
  assert.ok(Date.now() - start < 1500, `${Date.now() - start}ms`);
});

test("the cache forgets the oldest entries", () => {
  const lru = new LruMap(3);
  lru.set("a", 1); lru.set("b", 2); lru.set("c", 3);
  lru.get("a");                  // touched, so "b" is now oldest
  lru.set("d", 4);
  assert.equal(lru.size, 3);
  assert.equal(lru.has("b"), false);
  assert.equal(lru.get("a"), 1);
});

test("rate limiting allows a burst then slows down", () => {
  const take = rateLimiter({ burst: 3, perMinute: 6 });
  const now = 1_000_000;
  assert.ok(take("ip", now).ok);
  assert.ok(take("ip", now).ok);
  assert.ok(take("ip", now).ok);
  const blocked = take("ip", now);
  assert.equal(blocked.ok, false);
  assert.ok(blocked.retryAfter > 0);
  assert.ok(take("other-ip", now).ok);          // per visitor
  assert.ok(take("ip", now + 30_000).ok);       // refills over time
});

test("coin names can't break the Telegram message", () => {
  assert.equal(escapeMarkdown("we_are *legit* [ok]"), "we\\_are \\*legit\\* \\[ok\\]");
  const res = scan(fakePump());
  const text = formatScan({ ...res, symbol: "a_b*c" });
  assert.match(text, /a\\_b\\\*c/);
  assert.ok(text.length <= 3800);
});

test("a slow chain can't hang the function past its budget", async () => {
  const handler = (await import("../netlify/functions/scan.mjs")).default;
  process.env.HELIUS_API_KEY = "k";
  process.env.SCAN_TIME_BUDGET_MS = "300";      // pretend we have almost no time
  globalThis.fetch = () => new Promise(() => {});  // every source hangs forever
  const started = Date.now();
  const res = await handler(new Request("http://x/api/scan?mint=So1aNaTestMint1111111111111111111111111pump&chain=solana"));
  const took = Date.now() - started;
  const body = await res.json();
  assert.equal(res.status, 504);
  assert.match(body.error, /time limit/);
  assert.ok(took < 4000, `${took}ms`);
  delete process.env.SCAN_TIME_BUDGET_MS;
});
