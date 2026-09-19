import { test } from "node:test";
import assert from "node:assert/strict";
import { dueForFollowup, entryFromScan, judgeOutcome, stats } from "../netlify/shared/store.mjs";
import { worthAlerting } from "../netlify/functions/alerts.mjs";
import { formatScan } from "../netlify/functions/telegram.mjs";
import { scan } from "../site/js/engine.mjs";
import { clean, fakePump } from "../site/js/fakes.mjs";

test("a scan becomes a record entry", () => {
  const e = entryFromScan(scan(fakePump()));
  assert.equal(e.verdict, "avoid");
  assert.equal(e.outcome, null);
  assert.ok(e.warnings.length);
  assert.ok(e.marketCap > 0);
});

test("outcomes are judged from the market a day later", () => {
  const e = { marketCap: 1_000_000 };
  assert.equal(judgeOutcome(e, null).outcome, "gone");
  assert.equal(judgeOutcome(e, { liquidity: { usd: 20 } }).outcome, "rugged");
  assert.equal(judgeOutcome(e, { liquidity: { usd: 40_000 }, marketCap: 50_000 }).outcome, "rugged");
  assert.equal(judgeOutcome(e, { liquidity: { usd: 40_000 }, marketCap: 900_000 }).outcome, "alive");
});

test("follow-ups wait 24 hours", () => {
  const now = 1_800_000_000_000;
  const list = [
    { at: now / 1000 - 3600 },                     // an hour ago
    { at: now / 1000 - 90_000 },                   // more than a day ago
    { at: now / 1000 - 90_000, outcome: "alive" }, // already done
  ];
  assert.equal(dueForFollowup(list, now).length, 1);
});

test("hit rate counts catches and misses", () => {
  const s = stats([
    { verdict: "avoid", outcome: "rugged" },
    { verdict: "avoid", outcome: "alive" },
    { verdict: "risky", outcome: "gone" },
    { verdict: "organic", outcome: "alive" },
    { verdict: "clear", outcome: "rugged" },
    { verdict: "clear", outcome: null },
  ]);
  assert.equal(s.warned, 3);
  assert.equal(s.warnedRugged, 2);
  assert.equal(s.caught, 67);
  assert.equal(s.cleared, 2);
  assert.equal(s.missed, 50);
});

test("alerts fire when a watched coin gets worse", () => {
  const before = { verdict: "clear", score: 10 };
  assert.equal(worthAlerting(before, scan(fakePump())), true);
  assert.equal(worthAlerting({ verdict: "organic", score: 5 }, scan(clean())), false);
  assert.equal(worthAlerting({ verdict: "risky", score: 40 }, { verdict: "risky", score: 80, banners: [] }), true);
});

test("Telegram message stays short and honest", () => {
  const text = formatScan(scan(fakePump()), { short: true });
  assert.match(text, /Avoid/);
  assert.ok(text.split("\n").length <= 7, text);
  assert.match(text, /not financial advice/);
  assert.ok(!/\bsafe\b/i.test(formatScan(scan(clean()))));
});

test("everything keeps working when storage isn't available", async () => {
  const store = await import("../netlify/shared/store.mjs");
  assert.equal(await store.storageWorks(), false);       // no Netlify context here
  assert.deepEqual(await store.readRecord(), []);
  assert.equal(await store.recordScan(scan(clean())), false);
  assert.deepEqual(await store.getWatchlist(1), []);
  assert.equal(await store.setWatchlist(1, [{ mint: "x" }]), false);
  assert.deepEqual(await store.allWatchlists(), []);
});

test("health reports what's switched on", async () => {
  const health = (await import("../netlify/functions/health.mjs")).default;
  process.env.HELIUS_API_KEY = "k";
  delete process.env.TELEGRAM_BOT_TOKEN;
  const body = await (await health(new Request("http://x/api/health"))).json();
  assert.equal(body.features.solanaScans, true);
  assert.equal(body.features.telegramBot, false);
  assert.equal(body.features.trackRecord, false);
  assert.equal(body.sources, undefined);        // probing only when asked
});

test("the probe reports what each data source said", async () => {
  const health = (await import("../netlify/functions/health.mjs")).default;
  process.env.HELIUS_API_KEY = "k";
  globalThis.fetch = async (url) => new Response("rate limited", {
    status: String(url).includes("helius") ? 429 : 200,
    headers: { "content-type": "application/json" },
  });
  const body = await (await health(new Request("http://x/api/health?probe=1"))).json();
  assert.equal(body.sources.heliusRpc.ok, false);
  assert.equal(body.sources.heliusHistoryRpcHost.status, 429);
  assert.match(body.sources.heliusHistoryRpcHost.said, /rate limited/);
  assert.equal(body.sources.dexscreener.ok, true);
});
