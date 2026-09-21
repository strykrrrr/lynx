import { test } from "node:test";
import assert from "node:assert/strict";
import { scan } from "../site/js/engine.mjs";
import { dumpingNow, softRug, clean, fakePump } from "../site/js/fakes.mjs";

const key = (v, k) => v.banners.find((b) => b.key === k);

test("a broad sell-off is not called a rug", () => {
  const v = scan(dumpingNow());
  assert.ok(key(v, "selloff"), v.banners.map((b) => b.key).join());
  assert.equal(key(v, "soft-rug"), undefined);
  assert.notEqual(v.verdict, "avoid");
  const lines = v.checks.find((c) => c.name === "Sell-off").lines.join(" ");
  assert.match(lines, /28 different wallets sold into it/);
  assert.match(lines, /were 0% of that selling/);
});

test("the same drop with insiders selling is a soft rug", () => {
  const v = scan(softRug());
  const b = key(v, "soft-rug");
  assert.equal(b.severity, "critical");
  assert.equal(v.verdict, "avoid");
  assert.match(b.meaning, /launch wallets/);
  assert.match(v.checks.find((c) => c.name === "Sell-off").lines.join(" "), /dev's own wallet sold/);
});

test("the dev selling during a drop is flagged even when it's a small share", () => {
  const coin = dumpingNow();
  coin.trades.push({ sig: "devsell", wallet: coin.devWallet, ts: coin.nowTs - 120, slot: coin.launchSlot + 9e5,
    side: "sell", tokenAmount: 1e6, solAmount: 0.4, feeSol: 0.001 });
  const v = scan(coin);
  assert.ok(key(v, "insiders-selling"));
  assert.match(v.checks.find((c) => c.name === "Sell-off").lines.join(" "), /dev's own wallet sold/);
});

test("a drop only a couple of wallets caused is called out as thin", () => {
  const coin = dumpingNow();
  coin.trades = coin.trades.filter((t) => !(t.side === "sell" && t.ts >= coin.nowTs - 700));
  for (let i = 0; i < 8; i++)
    coin.trades.push({ sig: `w${i}`, wallet: `whale${i % 2}`, ts: coin.nowTs - 400 + i * 20, slot: coin.launchSlot + 9e5,
      side: "sell", tokenAmount: 5e6, solAmount: 2, feeSol: 0.001 });
  assert.ok(key(scan(coin), "thin-selling"));
});

test("no drop means nothing to explain", () => {
  const c = scan(clean()).checks.find((x) => x.name === "Sell-off");
  assert.equal(c.risk, 0);
  assert.match(c.lines[0], /No big drop/);
});

test("a huge bundle is critical even after it has sold", () => {
  const coin = clean();
  const wallets = Array.from({ length: 8 }, (_, i) => `bundler${i}`);
  wallets.forEach((w, i) => {
    coin.trades.push({ sig: `bb${i}`, wallet: w, ts: coin.launchTs, slot: coin.launchSlot,
      side: "buy", tokenAmount: 0.09e9, solAmount: 20, feeSol: 0.000005 });
    coin.trades.push({ sig: `bs${i}`, wallet: w, ts: coin.launchTs + 600 + i * 30, slot: coin.launchSlot + 2000,
      side: "sell", tokenAmount: 0.09e9, solAmount: 22, feeSol: 0.001 });   // sold, not moved
  });
  const v = scan(coin);
  const b = key(v, "bundles");
  assert.equal(b.severity, "critical", JSON.stringify(v.checks.find((c) => c.name === "Bundles").lines));
  assert.match(b.meaning, /72% of the supply/);
  assert.equal(v.verdict, "avoid");
});

test("identical buy sizes at launch are reported as a bundler signature", () => {
  const coin = clean();
  for (let i = 0; i < 6; i++)
    coin.trades.push({ sig: `b${i}`, wallet: `mini${i}`, ts: coin.launchTs, slot: coin.launchSlot,
      side: "buy", tokenAmount: 0.02e9, solAmount: 6, feeSol: 0.000005 });
  const lines = scan(coin).checks.find((c) => c.name === "Bundles").lines.join(" ");
  assert.match(lines, /near-identical amounts/);
});
