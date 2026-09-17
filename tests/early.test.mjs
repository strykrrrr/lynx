import { test } from "node:test";
import assert from "node:assert/strict";
import { scan } from "../site/js/engine.mjs";
import { clean, tooNew } from "../site/js/fakes.mjs";
import { parseRugcheck, launchStage } from "../netlify/functions/scan.mjs";

const byKey = (v, key) => v.banners.find((b) => b.key === key);

test("a healthy 9-minute-old coin is too early to call", () => {
  const v = scan(tooNew());
  assert.equal(v.verdict, "unknown");
  assert.equal(v.tooEarly, true);
});

test("real red flags still show on brand-new coins", () => {
  const coin = tooNew();
  coin.freezeAuthority = "x";
  assert.equal(scan(coin).verdict, "avoid");
});

test("launch curve: no liquidity lock warning", () => {
  const v = scan(tooNew());
  assert.equal(byKey(v, "unlocked-lp"), undefined);
  const lock = v.checks.find((c) => c.name === "Liquidity lock");
  assert.match(lock.lines[0], /Still on its launch curve/);
});

test("normal pool with unlocked liquidity is flagged", () => {
  const coin = clean();
  coin.launch = { stage: "pool", venue: "raydium cpmm", lpLockedPct: 0 };
  const v = scan(coin);
  assert.equal(byKey(v, "unlocked-lp").severity, "high");
  assert.notEqual(v.verdict, "organic");
});

test("normal pool with burned liquidity is fine", () => {
  const coin = clean();
  coin.launch = { stage: "pool", venue: "pump fun amm", lpLockedPct: 100 };
  assert.equal(scan(coin).verdict, "organic");
});

test("RugCheck 'rugged' is critical, its other risks are informational", () => {
  const coin = clean();
  coin.rugcheck = { score: 80, rugged: false, risks: [{ name: "Low Liquidity", level: "danger" }] };
  assert.equal(scan(coin).verdict, "organic");
  coin.rugcheck.rugged = true;
  const v = scan(coin);
  assert.equal(v.verdict, "avoid");
  assert.ok(byKey(v, "rugged"));
});

function withWhale(coin, share, funder) {
  const w = "WhaleWallet111";
  coin.holders = [{ wallet: w, amount: share * coin.totalSupply }, ...coin.holders]
    .sort((a, b) => b.amount - a.amount);
  if (funder) coin.funders[w] = funder;
  return coin;
}

test("young coin: a 10% wallet gets a warning", () => {
  const coin = withWhale(tooNew(), 0.1);
  const b = byKey(scan(coin), "whale");
  assert.ok(b);
  assert.equal(b.severity, "watch");   // no link found
});

test("young coin: a 10% wallet funded by the dev is high risk", () => {
  const coin = tooNew();
  withWhale(coin, 0.1, coin.devWallet);
  const b = byKey(scan(coin), "whale");
  assert.equal(b.severity, "high");
  assert.match(b.meaning, /funded by the dev/);
});

test("older coin: 10% wallet alone isn't flagged", () => {
  const coin = withWhale(clean(), 0.1);
  assert.equal(byKey(scan(coin), "whale"), undefined);
});

test("parse RugCheck report and spot incomplete data", () => {
  const rc = parseRugcheck({
    score_normalised: 61, rugged: false, totalHolders: 0,
    creator: "11111111111111111111111111111111",
    risks: [{ name: "Large Amount of LP Unlocked", level: "danger", value: "100%" }],
    markets: [{ marketType: "raydium_launchlab", lp: { lpLockedPct: 0 } }],
  });
  assert.equal(rc.score, 61);
  assert.equal(rc.incomplete, true);
  assert.deepEqual(launchStage("raydium", rc), { stage: "curve", venue: "raydium launchlab", lpLockedPct: null });
});

test("launch stage from market types and DEX ids", () => {
  assert.equal(launchStage("pumpfun", null).stage, "curve");
  assert.equal(launchStage("pumpswap", null).stage, "pool");
  assert.deepEqual(launchStage(null, { marketTypes: ["pump_fun_amm"], lpLockedPct: 100 }),
    { stage: "pool", venue: "pump fun amm", lpLockedPct: 100 });
  assert.equal(launchStage(null, null).stage, null);
  assert.equal(parseRugcheck(null), null);
});
