import { test } from "node:test";
import assert from "node:assert/strict";
import { scan } from "../site/js/engine.mjs";
import { clean } from "../site/js/fakes.mjs";

const key = (v, k) => v.banners.find((b) => b.key === k);

// A leader wallet with a crowd buying seconds behind it, three separate times.
function withHerd(coin, { sniper = false, exited = false, repeat = true, sol = 12 } = {}) {
  const T = coin.launchTs;
  for (let round = 0; round < 3; round++) {
    const at = T + (sniper ? 0 : 1800) + round * 600;
    coin.trades.push({ sig: `lead${round}`, wallet: "Whale", ts: at,
      slot: coin.launchSlot + (sniper ? 0 : at), side: "buy", tokenAmount: 0.02e9, solAmount: sol, feeSol: 0.01 });
    for (let i = 0; i < 8; i++) {
      const w = repeat ? `copier${i}` : `copier${round}-${i}`;
      coin.trades.push({ sig: `c${round}-${i}`, wallet: w, ts: at + 10 + i * 4,
        slot: coin.launchSlot + at + 1, side: "buy", tokenAmount: 0.004e9, solAmount: 1, feeSol: 0.005 });
    }
  }
  if (exited) coin.trades.push({ sig: "out", wallet: "Whale", ts: T + 5000, slot: coin.launchSlot + 5000,
    side: "sell", tokenAmount: 0.06e9, solAmount: 40, feeSol: 0.01 });
  coin.holders = [{ wallet: "Whale", amount: exited ? 10 : 0.06e9 },
    ...Array.from({ length: 8 }, (_, i) => ({ wallet: `copier${i}`, amount: 0.012e9 })), ...coin.holders];
  return coin;
}

test("a big independent buyer who is holding counts in the coin's favour", () => {
  const v = scan(withHerd(clean()));
  const b = key(v, "copy-leader");
  assert.equal(b.severity, "watch");
  assert.match(b.meaning, /conviction buy/);
  assert.equal(v.verdict, "organic");
  const sign = v.organic.signals.find((s) => s.label === "A big buyer bought in and is holding");
  assert.equal(sign.ok, true);
});

test("the warning is still there: your exit is tied to theirs", () => {
  const b = key(scan(withHerd(clean())), "copy-leader");
  assert.match(b.meaning, /if they sell, the copies sell too/i);
});

test("when the copied wallet has sold, the copies are exit liquidity", () => {
  const v = scan(withHerd(clean(), { exited: true }));
  const b = key(v, "copy-exit");
  assert.equal(b.severity, "critical");
  assert.equal(v.verdict, "avoid");
});

test("a launch-linked leader is treated as a launch problem", () => {
  const v = scan(withHerd(clean(), { sniper: true }));
  const b = key(v, "copy-herd");
  assert.equal(b.severity, "high");
  assert.match(b.title, /part of the launch/);
});

test("different wallets each time is coincidence, not copying", () => {
  const v = scan(withHerd(clean(), { repeat: false }));
  assert.equal(v.copyTrade, null);
  assert.equal(key(v, "copy-leader"), undefined);
});

test("a quiet coin says nothing about copy trading", () => {
  const v = scan(clean());
  assert.equal(v.copyTrade, null);
  assert.match(v.checks.find((c) => c.name === "Copy trading").lines[0], /No sign/);
});

test("the page gets the leader's details", () => {
  const v = scan(withHerd(clean()));
  assert.equal(v.copyTrade.wallet, "Whale");
  assert.equal(v.copyTrade.followers, 8);
  assert.equal(v.copyTrade.insider, false);
  assert.ok(v.copyTrade.spentSol >= 30);
});
