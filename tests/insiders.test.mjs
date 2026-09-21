import { test } from "node:test";
import assert from "node:assert/strict";
import { earlyWalletList, scan } from "../site/js/engine.mjs";
import { rankInsiders } from "../netlify/shared/store.mjs";
import { riskClass } from "../site/js/insiders.mjs";
import { slowRug, clean } from "../site/js/fakes.mjs";

test("launch-block wallets are listed with what they did next", () => {
  const coin = slowRug();
  const early = earlyWalletList(coin);
  assert.ok(early.length >= 5);
  const dev = early.find((w) => w.isDev);
  assert.ok(dev, "the dev's own launch buy is included");
  assert.ok(dev.share > 0);
  assert.ok(dev.soldShare > 0, "and what it sold");
  assert.ok(early.every((w) => w.spentSol >= 0));
});

test("a coin with no launch-block buyers gives an empty list", () => {
  assert.deepEqual(earlyWalletList(clean()).filter((w) => !w.isDev), []);
});

test("scans expose the early wallets for tracking", () => {
  const v = scan(slowRug());
  assert.ok(Array.isArray(v.earlyWallets));
  assert.ok(v.earlyWallets.length > 0);
});

test("wallets run by one operator are grouped and ranked by profit", () => {
  const all = {
    A: { wallet: "A", root: "Boss", lastSeen: 3, coins: [
      { mint: "x", share: 0.05, soldShare: 0.05, stillHolds: 0, profitSol: 9, verdict: "avoid" },
      { mint: "y", share: 0.04, soldShare: 0.04, stillHolds: 0, profitSol: 5, verdict: "avoid" }] },
    B: { wallet: "B", root: "Boss", lastSeen: 3, coins: [
      { mint: "x", share: 0.03, soldShare: 0.03, stillHolds: 0, profitSol: 4, verdict: "avoid" }] },
    C: { wallet: "C", root: "C", lastSeen: 2, coins: [
      { mint: "z", share: 0.02, soldShare: 0, stillHolds: 0.02, profitSol: -1, verdict: "organic" },
      { mint: "w", share: 0.02, soldShare: 0, stillHolds: 0.02, profitSol: 3, verdict: "organic" }] },
  };
  const ranked = rankInsiders(all, new Map([["x", "rugged"]]));
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].wallets, 2, "A and B share a funder, so they're one operator");
  assert.equal(ranked[0].coins, 2, "and the coin they both bought counts once");
  assert.equal(ranked[0].profitSol, 18, "both wallets' profit on the shared coin counts");
  assert.equal(ranked[0].exitRate, 1);
  assert.ok(ranked[0].profitSol > ranked[1].profitSol, "ranked by what they actually made");
});

test("wallets that keep appearing in the same launches are treated as a crew", () => {
  const coins = (mints) => mints.map((m) => ({ mint: m, share: 0.02, soldShare: 0.02, stillHolds: 0, profitSol: 2, verdict: "risky" }));
  const all = {
    P: { wallet: "P", root: "P", lastSeen: 5, coins: coins(["1", "2", "3"]) },
    Q: { wallet: "Q", root: "Q", lastSeen: 5, coins: coins(["1", "2", "3"]) },
    R: { wallet: "R", root: "R", lastSeen: 5, coins: coins(["9", "8"]) },
  };
  const ranked = rankInsiders(all);
  const crew = ranked.find((g) => g.wallets === 2);
  assert.ok(crew, "P and Q shared three launches, so they're one crew");
  assert.equal(crew.coins, 3);
  assert.ok(ranked.some((g) => g.wallets === 1), "R stays on its own");
});

test("wallets are ranked by how often they turn up", () => {
  const all = {
    Serial: { wallet: "Serial", lastSeen: 3, coins: [
      { mint: "a", share: 0.05, soldShare: 0.05, stillHolds: 0, verdict: "avoid" },
      { mint: "b", share: 0.04, soldShare: 0.04, stillHolds: 0, verdict: "avoid" },
      { mint: "c", share: 0.03, soldShare: 0.03, stillHolds: 0, verdict: "risky" }] },
    Patient: { wallet: "Patient", lastSeen: 2, coins: [
      { mint: "d", share: 0.02, soldShare: 0, stillHolds: 0.02, verdict: "organic" },
      { mint: "e", share: 0.02, soldShare: 0, stillHolds: 0.02, verdict: "organic" }] },
    Once: { wallet: "Once", lastSeen: 1, coins: [{ mint: "f", share: 0.9, soldShare: 0, stillHolds: 0.9, verdict: "organic" }] },
  };
  const ranked = rankInsiders(all, new Map([["a", "rugged"], ["b", "rugged"]]));
  assert.equal(ranked.length, 2, "wallets seen once are left out");
  assert.equal(ranked[0].wallet, "Serial");
  assert.equal(ranked[0].exitRate, 1);
  assert.ok(ranked[0].ruggedShare >= 0.66);
  assert.equal(ranked[1].holdRate, 1);
});

test("wallets that exit everything are marked as the dangerous ones", () => {
  assert.equal(riskClass({ exitRate: 0.9, ruggedShare: 0.2, holdRate: 0 }), "bad");
  assert.equal(riskClass({ exitRate: 0.2, ruggedShare: 0.8, holdRate: 0.5 }), "bad");
  assert.equal(riskClass({ exitRate: 0.1, ruggedShare: 0.1, holdRate: 0.8 }), "ok");
  assert.equal(riskClass({ exitRate: 0.4, ruggedShare: 0.4, holdRate: 0.3 }), "");
});

test("entering cheap on a coin that ran is what counts", async () => {
  const { describeInsider, rankInsiders: rank } = await import("../netlify/shared/store.mjs");
  const coin = (o) => ({
    mint: o.m, share: o.share ?? 0.01, soldShare: o.sold ? 0.01 : 0, stillHolds: o.sold ? 0 : 0.01,
    profitSol: o.profit ?? 5, verdict: "organic", isDev: !!o.dev, caught: !!o.caught,
    launchBlock: !!o.lb, entryMcap: o.entry ?? 5000, peakMcap: o.peak ?? 2e6,
    multiple: Math.round((o.peak ?? 2e6) / (o.entry ?? 5000)), secondsAfterLaunch: o.secs ?? 300,
  });
  const all = {
    Caller: { wallet: "Caller", root: "Caller", lastSeen: 9, coins: [
      coin({ m: "a", caught: true, entry: 2000, peak: 3e6 }),
      coin({ m: "b", caught: true, entry: 4000, peak: 1.5e6 }),
      coin({ m: "c", entry: 60_000, peak: 200_000 })] },
    Sniper: { wallet: "Sniper", root: "Sniper", lastSeen: 9, coins: [
      coin({ m: "d", lb: true, sold: true, secs: 0 }),
      coin({ m: "e", lb: true, sold: true, secs: 0 }),
      coin({ m: "f", lb: true, sold: true, secs: 0 })] },
    Dev: { wallet: "Dev", root: "Dev", lastSeen: 9, coins: [
      coin({ m: "g", dev: true, lb: true }), coin({ m: "h", dev: true, lb: true })] },
  };
  const ranked = rank(all);
  assert.equal(ranked[0].wallet, "Caller", "the one catching runners ranks first");
  assert.equal(ranked[0].kind, "Early caller");
  assert.equal(ranked[0].informedRunners, 2);
  assert.equal(ranked[0].medianEntryMcap, 4000);
  assert.equal(ranked[0].bestMultiple, 1500);
  assert.equal(ranked.find((g) => g.wallet === "Sniper").kind, "Sniper");
  assert.equal(ranked.find((g) => g.wallet === "Dev").kind, "Launches their own");
  assert.equal(describeInsider({ informedRunners: 3, exitRate: 0.9, devCount: 0, launchBlockCount: 0, runners: 3, holdRate: 0 }), "Early and gone");
});

test("entry market cap and the multiple to peak are measured per coin", async () => {
  const { scan } = await import("../site/js/engine.mjs");
  const { clean } = await import("../site/js/fakes.mjs");
  const coin = clean();
  coin.trades.unshift({ sig: "early", wallet: "Informed", ts: coin.launchTs + 30, slot: coin.launchSlot + 400,
    side: "buy", tokenAmount: 0.02e9, solAmount: 0.6, feeSol: 0.01 });
  const w = scan(coin).earlyWallets.find((x) => x.wallet === "Informed");
  assert.ok(w.entryMcapUsd > 0);
  assert.ok(w.peakMcapUsd > w.entryMcapUsd);
  assert.ok(w.multiple > 5, `multiple was ${w.multiple}`);
  assert.equal(w.inLaunchBlock, false);
  assert.equal(w.secondsAfterLaunch, 30);
});

test("selling into the collapse, and getting out just before it", async () => {
  const { rankInsiders: rank, describeInsider } = await import("../netlify/shared/store.mjs");
  const coin = (o) => ({
    mint: o.m, share: 0.04, soldShare: 0.035, stillHolds: 0, profitSol: 8, verdict: "avoid",
    isDev: false, caught: false, launchBlock: true, entryMcap: 5000, peakMcap: 3e5, multiple: 60,
    secondsAfterLaunch: 0, collapsed: true, exitedBeforeCrash: !!o.before,
    minutesBeforeTurn: o.before ? o.mins : null, shareOfCrash: o.share,
  });
  const crew = {};
  for (const w of ["w1", "w2", "w3"])
    crew[w] = { wallet: w, root: "Crew", lastSeen: 5, coins: [coin({ m: "a", share: 0.2 }), coin({ m: "b", share: 0.18 })] };
  const timed = { E: { wallet: "E", root: "E", lastSeen: 5, coins: [
    coin({ m: "x", share: 0.05, before: true, mins: 12 }),
    coin({ m: "y", share: 0.04, before: true, mins: 3 })] } };

  const ranked = rank({ ...crew, ...timed });
  const dumper = ranked.find((g) => g.wallets === 3);
  assert.equal(dumper.kind, "Pulls the plug");
  assert.equal(dumper.ledDumps, 2, "three wallets each selling 20% of the collapse adds up to the dump");

  const timer = ranked.find((g) => g.wallets === 1);
  assert.equal(timer.kind, "Out before the rug");
  assert.equal(timer.timedExits, 2);
  assert.equal(timer.soonestExitMinutes, 3);

  assert.equal(describeInsider({ ledDumps: 0, timedExits: 0, devCount: 0, launchBlockCount: 0, runners: 0, informedRunners: 0, exitRate: 0, holdRate: 0.9 }), "Holds what it buys");
});

test("a wallet that sold out as the coin turned is marked on the coin scan", async () => {
  const { scan } = await import("../site/js/engine.mjs");
  const { softRug } = await import("../site/js/fakes.mjs");
  const early = scan(softRug()).earlyWallets.filter((w) => w.collapsed);
  assert.ok(early.length, "the collapse is detected");
  assert.ok(early.some((w) => w.shareOfCrash > 0.1), "and their share of the selling is measured");
});
