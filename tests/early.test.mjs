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

test("RugCheck findings only count when Lynx's own data agrees", () => {
  const coin = clean();   // healthy liquidity, so "Low Liquidity" is contradicted
  coin.rugcheck = { score: 80, rugged: false, risks: [{ name: "Low Liquidity", level: "danger" }] };
  const ignored = scan(coin);
  assert.equal(ignored.verdict, "organic");
  const lines = ignored.checks.find((c) => c.name === "Cross-check").lines.join(" ");
  assert.match(lines, /doesn't back it up/);

  const thin = clean();
  thin.market = { ...thin.market, liquidityUsd: 4000 };
  thin.rugcheck = { score: 80, rugged: false, risks: [{ name: "Low Liquidity", level: "danger" }] };
  const agreed = scan(thin);
  assert.match(agreed.checks.find((c) => c.name === "Cross-check").lines.join(" "), /agrees/);
  assert.ok(agreed.score > ignored.score);
});

test("a 'rugged' mark is only believed when Lynx's data allows it", () => {
  const coin = clean();
  coin.rugcheck = { score: 90, rugged: true, risks: [] };
  const v = scan(coin);   // clean coin still trading: mark is rejected
  assert.equal(byKey(v, "rugged"), undefined);
  assert.match(v.checks.find((c) => c.name === "Cross-check").lines.join(" "), /still sees a working market/);

  const dead = clean();
  dead.market = { ...dead.market, liquidityUsd: 20 };
  dead.rugcheck = { score: 90, rugged: true, risks: [] };
  const v2 = scan(dead);
  assert.ok(byKey(v2, "rugged"));
  assert.equal(v2.verdict, "avoid");
});

test("authority claims are checked against the chain", () => {
  const coin = clean();
  coin.rugcheck = { score: 70, rugged: false, risks: [{ name: "Freeze Authority still enabled", level: "danger" }] };
  assert.match(scan(coin).checks.find((c) => c.name === "Cross-check").lines.join(" "), /doesn't back it up/);
  coin.freezeAuthority = "someone";
  assert.match(scan(coin).checks.find((c) => c.name === "Cross-check").lines.join(" "), /agrees/);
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
