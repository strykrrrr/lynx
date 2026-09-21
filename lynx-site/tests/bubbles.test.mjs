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

test("cluster holdings count wallets outside the top-holder list", () => {
  const coin = clean();
  coin.funders = { c1: "Root", c2: "Root", c3: "Root" };
  for (const w of ["c1", "c2", "c3"])
    coin.trades.push({ sig: `buy-${w}`, wallet: w, ts: coin.launchTs + 500, slot: coin.launchSlot + 500,
      side: "buy", tokenAmount: 0.05e9, solAmount: 15, feeSol: 0.01 });
  // none of them are in coin.holders, which is where the old bug showed 0%
  const v = scan(coin);
  const group = v.bubbles.clusters[0];
  assert.equal(group.size, 3);
  assert.ok(Math.abs(group.held - 0.15) < 0.01, `held ${group.held}`);
  assert.match(v.checks.find((c) => c.name === "Wallet clusters").lines[0], /15% of supply/);
});

test("one busy funding source doesn't merge the whole map", () => {
  const coin = clean();
  coin.funders = {};
  // exchange customers: small holdings, bought at scattered times
  for (let i = 0; i < 40; i++) {
    coin.funders[`x${i}`] = "BusyExchange";
    coin.trades.push({ sig: `b${i}`, wallet: `x${i}`, ts: coin.launchTs + 3600 + i * 900, slot: coin.launchSlot + 600 + i,
      side: "buy", tokenAmount: 0.0005e9, solAmount: 0.15, feeSol: 0.01 });
  }
  const v = scan(coin);
  assert.equal(v.bubbles, null, "40 strangers from one exchange aren't a cluster");
  const lines = v.checks.find((c) => c.name === "Wallet clusters").lines.join(" ");
  assert.match(lines, /none of them are linked/);
});

test("a real group still clusters even when a busy source is present", () => {
  const coin = clean();
  coin.funders = { real1: "Boss", real2: "Boss", real3: "Boss" };
  for (let i = 0; i < 30; i++) coin.funders[`e${i}`] = "BusyExchange";
  coin.holders = [{ wallet: "real1", amount: 0.05e9 }, { wallet: "real2", amount: 0.04e9 },
    { wallet: "real3", amount: 0.03e9 }, ...coin.holders];
  const v = scan(coin);
  assert.equal(v.bubbles.clusters[0].size, 3);
  assert.ok(v.bubbles.clusters[0].held > 0.1);
});

test("small clusters show a real percentage, not 0%", () => {
  const coin = clean();
  coin.funders = { s1: "Root", s2: "Root" };
  coin.holders = [{ wallet: "s1", amount: 0.003e9 }, { wallet: "s2", amount: 0.002e9 }, ...coin.holders];
  const lines = scan(coin).checks.find((c) => c.name === "Wallet clusters").lines.join(" ");
  assert.match(lines, /0\.5% of supply/);
});

test("a hub that swaps with dozens of wallets doesn't merge them into one cluster", () => {
  const coin = clean();
  coin.funders = {};
  coin.transfers = Array.from({ length: 60 }, (_, i) => ({
    sig: `h${i}`, ts: coin.launchTs + i, slot: coin.launchSlot + i,
    src: i % 2 ? "PoolManager" : `trader${i}`, dst: i % 2 ? `trader${i}` : "PoolManager", amount: 1000,
  }));
  const b = walletClusters(coin, helpers);
  assert.equal(b.clusters.length, 0, "sixty traders who all touched one contract aren't one person");
  assert.equal(b.hubs, 1);
});

test("a partial holder sample never claims the holders are farmed", () => {
  const coin = clean();
  coin.holdersSampled = true;
  coin.holders = [{ wallet: "a", amount: 1000 }, { wallet: "b", amount: 900 }];
  const v = scan(coin);
  assert.ok(!v.banners.some((b) => b.key === "farmed-holders"));
  assert.match(v.checks.find((c) => c.name === "Holdings").lines[0], /wallets Lynx sampled/);
});

test("a sniper boss that funded a hundred wallets is still one cluster", () => {
  const coin = clean();
  coin.funders = {};
  for (let i = 0; i < 100; i++) {
    coin.funders[`snipe${i}`] = "SniperBoss";
    coin.trades.push({ sig: `s${i}`, wallet: `snipe${i}`, ts: coin.launchTs + 20 + i, slot: coin.launchSlot + 2,
      side: "buy", tokenAmount: 0.0046e9, solAmount: 1, feeSol: 0.001 });
  }
  coin.holders = [...Array.from({ length: 100 }, (_, i) => ({ wallet: `snipe${i}`, amount: 0.0046e9 })), ...coin.holders];
  const v = scan(coin);
  assert.equal(v.bubbles.clusters[0].size, 100);
  assert.ok(Math.abs(v.bubbles.clusters[0].held - 0.46) < 0.01);
  assert.equal(v.verdict, "avoid");
});

test("an established coin trading through a shared pool contract isn't called a rug", () => {
  const now = 1_800_000_000, created = now - 86_400 * 60, price = 0.271 / 3000;
  const trades = Array.from({ length: 400 }, (_, i) => {
    const amt = 1e5 + i * 37;
    return { sig: `t${i}`, wallet: `0xtrader${i % 180}`, ts: now - 3600 + i * 8, slot: 1e6 + i,
      side: i % 2 ? "sell" : "buy", tokenAmount: amt, solAmount: amt * price * (1 + ((i % 7) - 3) * 0.002), feeSol: 0.002 };
  });
  const v = scan({
    mint: "0xai", chain: "robinhood", name: "Artificial Inu", symbol: "AI", totalSupply: 989.2e6,
    devWallet: "0xdeployer", launchSlot: 9e5, launchTs: created, nowTs: now, trades, transfers: [],
    holders: Array.from({ length: 40 }, (_, i) => ({ wallet: `0xtrader${i}`, amount: (40 - i) * 2e5 })),
    holdersSampled: true, partialHistory: true, funders: {}, fundedAt: {}, balances: {}, pastLaunches: null,
    exclude: ["0xpoolmanager"], social: null, candles: null, contract: { owner: null, renounced: true },
    market: { listed: true, liquidityUsd: 1.1e6, marketCapUsd: 270.6e6, volumeH1Usd: 208_000, volumeH24Usd: 5e6,
      txnsH1: 2325, buysH1: 1200, sellsH1: 1125, pairCreatedTs: created },
  });
  assert.notEqual(v.verdict, "avoid");
  assert.ok(!v.banners.some((b) => b.key === "farmed-holders"));
  assert.ok(!v.banners.some((b) => b.severity === "critical"));
});
