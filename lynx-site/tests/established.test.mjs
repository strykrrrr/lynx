import { test } from "node:test";
import assert from "node:assert/strict";
import { scan } from "../site/js/engine.mjs";
import { clean, slowRug } from "../site/js/fakes.mjs";
import { copyVerdict, describeWallet, summarise, walletNotes } from "../site/js/walletscore.mjs";

function bigOldCoin(base = clean()) {
  base.nowTs = base.launchTs + 86_400 * 240;
  base.market = { ...base.market, marketCapUsd: 418e6, liquidityUsd: 257_600, pairCreatedTs: base.launchTs };
  return base;
}

test("an established nine-figure coin isn't judged like a fresh launch", () => {
  const coin = bigOldCoin();
  coin.holders = [{ wallet: "TeamVault", amount: 0.72e9 }, ...coin.holders];
  const v = scan(coin);
  assert.equal(v.established, true);
  assert.notEqual(v.verdict, "avoid");
  assert.ok(v.banners.some((b) => b.key === "established"));
  assert.ok(!v.banners.some((b) => b.severity === "critical"));
});

test("supply in a vesting contract is reported as locked, not as a whale", () => {
  const coin = bigOldCoin();
  coin.holders = [{ wallet: "TeamVault", amount: 0.72e9, lockedBy: "Jupiter Lock" }, ...coin.holders];
  const holdings = scan(coin).checks.find((c) => c.name === "Holdings");
  assert.match(holdings.lines[0], /72% is held by Jupiter Lock/);
  assert.ok(!scan(coin).banners.some((b) => b.key === "whale"));
});

test("real rug signals still count on an established coin", () => {
  const coin = bigOldCoin();
  coin.liquidityEvents = [
    { sig: "a", wallet: coin.devWallet, ts: coin.launchTs, slot: coin.launchSlot, kind: "add", tokenAmount: 5e8, quoteSol: 0, quoteUsd: 0 },
    { sig: "b", wallet: coin.devWallet, ts: coin.nowTs - 600, slot: coin.launchSlot + 9e6, kind: "remove", tokenAmount: 1e8, quoteSol: 0, quoteUsd: 5e6 },
  ];
  const v = scan(coin);
  assert.equal(v.verdict, "avoid", "the team pulling liquidity is never softened");
  assert.ok(v.banners.some((b) => b.key === "lp-pulled" && b.severity === "critical"));
});

test("a fresh launch is untouched by established mode", () => {
  const v = scan(slowRug());
  assert.equal(v.established, false);
  assert.equal(v.verdict, "avoid");
});

test("big money in launch minutes is its own warning, even if it's only a couple of coins", () => {
  const p = (o) => ({ mint: `m${Math.random()}`, spent: o.spent, received: o.received, bought: 1, sold: 1,
    firstBuy: 1000, lastSell: 1000 + o.hold, dead: false, secondsAfterLaunch: o.after });
  const ps = [
    p({ spent: 454, received: 764, hold: 1200, after: 20 }),     // the LIBRA-sized launch bet
    p({ spent: 11, received: 16, hold: 28_800, after: 30 }),
    ...Array.from({ length: 15 }, () => p({ spent: 10, received: 11, hold: 3600, after: 25_000 })),
  ];
  const s = summarise(ps);
  assert.equal(describeWallet(s).label, "Big early bets");
  assert.ok(s.earlySpendShare > 0.6);
  assert.equal(s.biggestWasEarly, true);
  assert.match(copyVerdict(s).advice, /can't reach/);
  assert.ok(walletNotes(s).some((n) => /including their biggest position/.test(n.text)));
});
