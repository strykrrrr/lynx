import { test } from "node:test";
import assert from "node:assert/strict";
import { scan, fundingRoot, ignored } from "../site/js/engine.mjs";
import { bubbleView, walletClusters } from "../site/js/bubbles.mjs";
import { clean, slowRug, fakePump } from "../site/js/fakes.mjs";

const helpers = { fundingRoot, ignored };
const key = (v, k) => v.banners.find((b) => b.key === k);

test("wallets linked by funding land in one group", () => {
  const coin = clean();
  coin.funders = { a1: "Boss", a2: "Boss", a3: "Boss" };
  coin.holders = [{ wallet: "a1", amount: 0.06e9 }, { wallet: "a2", amount: 0.05e9 },
    { wallet: "a3", amount: 0.05e9 }, ...coin.holders];
  const b = walletClusters(coin, helpers);
  assert.equal(b.clusters[0].size, 3);
  assert.ok(Math.abs(b.clusters[0].held - 0.16) < 0.005);
  assert.ok(b.linkTypes.funding >= 2);
});

test("wallets that send each other tokens count as linked too", () => {
  const coin = clean();
  coin.funders = {};
  coin.transfers = [
    { sig: "m1", ts: coin.launchTs + 5, slot: coin.launchSlot + 5, src: "x1", dst: "x2", amount: 1000 },
    { sig: "m2", ts: coin.launchTs + 6, slot: coin.launchSlot + 6, src: "x2", dst: "x3", amount: 1000 },
  ];
  coin.holders = [{ wallet: "x1", amount: 0.1e9 }, { wallet: "x2", amount: 0.06e9 },
    { wallet: "x3", amount: 0.05e9 }, ...coin.holders];
  const b = walletClusters(coin, helpers);
  assert.equal(b.clusters[0].size, 3);           // one chain, not three strangers
  assert.equal(b.linkTypes.transfer, 2);
});

test("a group holding a big share is critical, held not sold", () => {
  const coin = clean();
  coin.funders = { g1: "Root", g2: "Root", g3: "Root", g4: "Root" };
  coin.holders = [{ wallet: "g1", amount: 0.08e9 }, { wallet: "g2", amount: 0.06e9 },
    { wallet: "g3", amount: 0.05e9 }, { wallet: "g4", amount: 0.04e9 }];
  const v = scan(coin);
  const b = key(v, "bubbles");
  assert.equal(b.severity, "critical");
  assert.match(b.meaning, /23% of the supply/);
  assert.equal(v.verdict, "avoid");
});

test("groups that already sold still count against the coin", () => {
  const coin = clean();
  coin.funders = { s1: "Root", s2: "Root", s3: "Root" };
  coin.holders = [{ wallet: "s1", amount: 100 }];
  for (const w of ["s1", "s2", "s3"]) {
    coin.trades.push({ sig: `sb-${w}`, wallet: w, ts: coin.launchTs, slot: coin.launchSlot + 50,
      side: "buy", tokenAmount: 0.12e9, solAmount: 30, feeSol: 0.001 });
    coin.trades.push({ sig: `ss-${w}`, wallet: w, ts: coin.launchTs + 900, slot: coin.launchSlot + 900,
      side: "sell", tokenAmount: 0.12e9, solAmount: 31, feeSol: 0.001 });
  }
  const v = scan(coin);
  assert.ok(key(v, "bubbles-sold") || key(v, "bubbles"));
  assert.notEqual(v.verdict, "organic");
});

test("a clean coin's map stays clean", () => {
  const v = scan(clean());
  assert.equal(key(v, "bubbles"), undefined);
  assert.equal(v.verdict, "organic");
});

test("the bot-pumped coin's map is mostly linked wallets", () => {
  const v = scan(fakePump());
  assert.ok(v.bubbles.clusteredSupply > 0.5);
  assert.ok(key(v, "bubbles"));
});

test("the map data for the page is compact", () => {
  const view = bubbleView(walletClusters(slowRug(), helpers));
  assert.ok(view.clusters.length <= 8);
  assert.ok(view.clusters[0].size >= 2);
  assert.ok(view.clusters[0].sample.every((s) => s.length <= 12));
});

test("brand-new wallets everywhere get their own note", () => {
  const coin = clean();
  coin.funders = {};
  coin.fundedAt = {};
  for (const t of coin.trades) coin.fundedAt[t.wallet] = coin.launchTs - 3600;
  const lines = scan(coin).checks.find((c) => c.name === "Wallet clusters").lines.join(" ");
  assert.match(lines, /got their first SOL within a week of launch/);
  assert.ok(key(scan(coin), "fresh-wallets"));
});
