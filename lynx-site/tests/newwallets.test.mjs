import { test } from "node:test";
import assert from "node:assert/strict";
import { scan, fundingRoot, ignored } from "../site/js/engine.mjs";
import { freshWalletProfile } from "../site/js/bubbles.mjs";
import { clean } from "../site/js/fakes.mjs";

const helpers = { fundingRoot, ignored };
const key = (v, k) => v.banners.find((b) => b.key === k);

function withNewWallets(coin, { prepared, count = 10, holds = 0.015e9 } = {}) {
  const T = coin.launchTs;
  coin.fundedAt = {};
  coin.funders = {};
  for (let i = 0; i < count; i++) {
    const w = `new${i}`;
    coin.fundedAt[w] = prepared ? T - 3600 + i * 20 : T - 3600 - i * 86400 * 3;
    if (prepared) coin.funders[w] = "Prep";
    const sol = prepared ? 5 : 1 + i * 0.7;
    const at = prepared ? T + 300 + i * 8 : T + 300 + i * 900;
    coin.trades.push({ sig: `n${i}`, wallet: w, ts: at, slot: coin.launchSlot + at,
      side: "buy", tokenAmount: sol / 3e-7, solAmount: sol, feeSol: 0.005 });
    coin.holders.unshift({ wallet: w, amount: holds });
  }
  for (let i = 0; i < 12; i++) {
    const w = `old${i}`;
    coin.fundedAt[w] = T - 86_400 * 200;
    coin.trades.push({ sig: `o${i}`, wallet: w, ts: T + 500 + i * 300, slot: coin.launchSlot + 500,
      side: "buy", tokenAmount: 3e6, solAmount: 1, feeSol: 0.006 });
  }
  return coin;
}

test("new wallets prepared as a group are critical", () => {
  const v = scan(withNewWallets(clean(), { prepared: true }));
  const b = key(v, "fresh-cluster");
  assert.equal(b.severity, "critical");
  assert.match(b.meaning, /one person with many wallets/);
  assert.equal(v.verdict, "avoid");
});

test("ordinary new traders aren't punished", () => {
  const v = scan(withNewWallets(clean(), { prepared: false }));
  assert.equal(key(v, "fresh-cluster"), undefined);
  assert.equal(v.verdict, "organic");
});

test("the patterns are spelled out", () => {
  const p = freshWalletProfile(withNewWallets(clean(), { prepared: true }), helpers);
  assert.ok(p.patterns.length >= 3);
  assert.match(p.patterns.join(" "), /same ten minutes/);
  assert.match(p.patterns.join(" "), /funded from the same place/);
  assert.match(p.patterns.join(" "), /near-identical amounts/);
  assert.ok(p.heldShare > 0.1);
  assert.equal(p.top.length, 5);
});

test("one pattern with small holdings is only a note", () => {
  const coin = withNewWallets(clean(), { prepared: true, count: 5, holds: 1000 });
  const v = scan(coin);
  const b = key(v, "fresh-cluster");
  assert.ok(!b || b.severity !== "critical");
});

test("no funding data means no claim either way", () => {
  const coin = clean();
  coin.fundedAt = {};
  const c = scan(coin).checks.find((x) => x.name === "New wallets");
  assert.equal(c.risk, null);
  assert.match(c.lines[0], /Not enough funding data/);
});
