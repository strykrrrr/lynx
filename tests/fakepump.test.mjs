import { test } from "node:test";
import assert from "node:assert/strict";
import { scan } from "../site/js/engine.mjs";
import { fakePump, clean } from "../site/js/fakes.mjs";
import { brandCopy } from "../site/js/social.mjs";
import { flowsFor } from "../netlify/functions/scan.mjs";

const titles = (coin) => scan(coin).banners.map((b) => b.title);

test("bot-pumped brand copy is caught", () => {
  const t = titles(fakePump());
  for (const x of [
    "Launch bundle was split into other wallets",
    "Fake activity: thousands of tiny trades",
    "Trading looks automated",
    "Market cap isn't backed by real money",
    "Uses Amazon's name",
  ]) assert.ok(t.includes(x), x);
});

// Rebuilt from the real $Amazon scan: what Lynx saw before these fixes.
// No transfer data, bundlers show 0% held, but market numbers are damning.
test("the real Amazon numbers alone now give Avoid", () => {
  const coin = fakePump();
  coin.transfers = [];              // pretend we never saw the split
  coin.bundleFlows = {};
  const v = scan(coin);
  assert.equal(v.verdict, "avoid");
  assert.ok(!v.banners.some((b) => b.title === "Launch bundle was split into other wallets"));
});

test("one high-risk warning means at least Risky", () => {
  const coin = clean();
  coin.name = "Tesla Moon";
  const v = scan(coin);
  assert.equal(v.verdict, "risky");
  assert.ok(v.score >= 35);
});

test("brand names match whole words only", () => {
  assert.equal(brandCopy({ name: "Amazon", symbol: "AMZN" }), "Amazon");
  assert.equal(brandCopy({ name: "Open AI", symbol: "OPENAI" }), "OpenAI");
  assert.equal(brandCopy({ name: "Amazing Frog", symbol: "AMZ" }), null);
  assert.equal(brandCopy({ name: "Metamorph", symbol: "MORPH" }), null);
});

test("healthy big coins aren't called unbacked", () => {
  const coin = clean();
  coin.market = { ...coin.market, marketCapUsd: 2_000_000, volumeH24Usd: 900_000 };
  assert.ok(!titles(coin).includes("Market cap isn't backed by real money"));
});

test("launch wallet flows: sold vs sent", () => {
  const W = "Launch1";
  const txs = [
    { signature: "a", feePayer: W, timestamp: 1, slot: 1, type: "SWAP", fee: 5000,
      tokenTransfers: [{ mint: "M", fromUserAccount: W, toUserAccount: "POOL", tokenAmount: 100 }],
      accountData: [{ account: W, nativeBalanceChange: 50_000_000 }] },
    { signature: "b", feePayer: W, timestamp: 2, slot: 2, type: "TRANSFER", fee: 5000,
      tokenTransfers: [
        { mint: "M", fromUserAccount: W, toUserAccount: "S1", tokenAmount: 300 },
        { mint: "M", fromUserAccount: W, toUserAccount: "S2", tokenAmount: 200 }],
      accountData: [{ account: W, nativeBalanceChange: -5000 }] },
  ];
  const f = flowsFor(W, txs, "M");
  assert.equal(f.sold, 100);
  assert.equal(f.sentOut, 500);
  assert.deepEqual(f.recipients.sort(), ["S1", "S2"]);
});

test("bundle flows from the function trigger the split warning", () => {
  const coin = clean();
  // pretend 3 launch wallets bought 30% and sent 20% away
  ["L1", "L2", "L3"].forEach((w, i) => coin.trades.push({
    sig: `l${i}`, wallet: w, ts: coin.launchTs, slot: coin.launchSlot, side: "buy",
    tokenAmount: 0.1e9, solAmount: 30, feeSol: 0.001 }));
  coin.bundleFlows = { L1: { sold: 0, sentOut: 0.1e9, recipients: ["a", "b"] }, L2: { sold: 0, sentOut: 0.1e9, recipients: ["c"] } };
  const b = scan(coin).banners.find((x) => x.key === "bundle-split");
  assert.equal(b.severity, "critical");
  assert.match(b.meaning, /3 other wallets/);
});
