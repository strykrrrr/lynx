import { test } from "node:test";
import assert from "node:assert/strict";
import { scan } from "../site/js/engine.mjs";
import { PRACTICE, slowRug, clean } from "../site/js/fakes.mjs";

const expected = { "slow-rug": "avoid", freeze: "avoid", pulled: "avoid", new: "unknown", clean: "clear" };

for (const p of PRACTICE) {
  test(`practice coin ${p.id} gets ${expected[p.id]}`, () => {
    assert.equal(scan(p.make()).verdict, expected[p.id]);
  });
}

test("slow rug shows the key warnings, critical first", () => {
  const v = scan(slowRug());
  const titles = v.banners.map((b) => b.title);
  for (const t of ["Slow rug in progress", "Bundled launch", "Dev moved tokens to new wallets"])
    assert.ok(titles.includes(t), t);
  assert.equal(v.banners[0].severity, "critical");
});

test("empty coin is not enough data", () => {
  const d = { mint: "X", totalSupply: 1e9, devWallet: "D", launchSlot: 1, launchTs: 0, nowTs: 0,
    trades: [], transfers: [], holders: [], funders: {}, pastLaunches: null, exclude: [], market: null };
  assert.equal(scan(d).verdict, "unknown");
});

test("never says safe and output is JSON-safe", () => {
  for (const p of PRACTICE) {
    const text = JSON.stringify(scan(p.make())).toLowerCase();
    assert.ok(!/\bsafe\b/.test(text));
  }
});

test("clean coin has no synchronized selling", () => {
  const c = scan(clean()).checks.find((x) => x.name === "Coordinated selling");
  assert.equal(c.risk, 0);
});
