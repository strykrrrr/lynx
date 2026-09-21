import { test } from "node:test";
import assert from "node:assert/strict";
import { scan } from "../site/js/engine.mjs";
import { PRACTICE, slowRug, clean, devExited } from "../site/js/fakes.mjs";

const expected = { "slow-rug": "avoid", freeze: "avoid", pulled: "avoid", new: "unknown", "dev-exited": "clear", copycat: "avoid", "fake-pump": "avoid", "too-new": "unknown", dumping: "risky", "soft-rug": "avoid", cycles: "avoid", clean: "organic" };

for (const p of PRACTICE) {
  test(`practice coin ${p.id} gets ${expected[p.id]}`, () => {
    assert.equal(scan(p.make()).verdict, expected[p.id]);
  });
}

test("slow rug shows the key warnings, critical first", () => {
  const v = scan(slowRug());
  const titles = v.banners.map((b) => b.title);
  for (const t of ["Slow rug in progress", "Bundlers still hold a big bag", "Dev moved tokens to new wallets"])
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

test("dev selling their bag is not a warning by itself", () => {
  const v = scan(devExited());
  const titles = v.banners.map((b) => b.title);
  assert.ok(!titles.some((t) => /dev/i.test(t)), titles.join(", "));
  assert.notEqual(v.verdict, "avoid");
});

test("bundlers that already sold only get a watch note", () => {
  const b = scan(devExited()).banners.find((x) => x.key === "bundles");
  assert.equal(b.severity, "watch");
});

test("live balances override rebuilt ones", () => {
  const coin = devExited();
  coin.balances = { early0: 0.1e9, early1: 0.1e9 };   // pretend two bundlers still hold 20%
  const b = scan(coin).banners.find((x) => x.key === "bundles");
  assert.equal(b.severity, "critical");
});

test("dev holding a big bag is flagged", () => {
  const coin = clean();
  coin.balances = { [coin.devWallet]: 0.2e9 };
  const titles = scan(coin).banners.map((x) => x.title);
  assert.ok(titles.includes("Dev still holds a big bag"));
});

test("fresh-funded bundle wallets are reported", () => {
  const coin = devExited();
  coin.fundedAt = { early0: coin.launchTs - 600, early1: coin.launchTs - 900, early2: coin.launchTs - 60 };
  const lines = scan(coin).checks.find((c) => c.name === "Bundles").lines.join(" ");
  assert.match(lines, /3 wallets got their first SOL less than a day before launch/);
});
