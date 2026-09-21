import { test } from "node:test";
import assert from "node:assert/strict";
import { botSignals, copyVerdict, describeWallet, summarise, walletNotes } from "../site/js/walletscore.mjs";
import { positionsFrom } from "../netlify/shared/wallet-profile.mjs";

const pos = (o) => ({
  mint: o.mint || `m${Math.random()}`, spent: o.spent ?? 1, received: o.received ?? 0,
  bought: 1, sold: o.sold ?? 1, firstBuy: o.firstBuy ?? 1000,
  lastSell: o.lastSell ?? null, dead: o.dead ?? null, secondsAfterLaunch: o.after ?? null,
});

test("a sniper is called out as one", () => {
  const ps = Array.from({ length: 20 }, (_, i) => pos({ after: 8, lastSell: 1120, dead: i < 14, received: i % 3 ? 0.6 : 2 }));
  const s = summarise(ps);
  assert.equal(describeWallet(s).label, "Sniper");
  const v = copyVerdict(s);
  assert.equal(v.verdict, "avoid");
  assert.match(v.advice, /sell into the people who copy them/);
});

test("a patient wallet is safe enough to follow", () => {
  const ps = Array.from({ length: 12 }, (_, i) => pos({ after: 40_000, lastSell: 1000 + 3 * 86_400, dead: i < 2, received: i % 2 ? 2 : 0.4 }));
  const s = summarise(ps);
  assert.equal(describeWallet(s).label, "Holder");
  assert.equal(copyVerdict(s).verdict, "clear");
});

test("a bot is named a bot, ahead of everything else", () => {
  const ps = Array.from({ length: 20 }, (_, i) => pos({ spent: 0.02, received: 0.021, firstBuy: 1000 + i * 60, lastSell: 1060 + i * 60 }));
  const bot = botSignals(ps, { firstSeen: 0, lastSeen: 86_400, trades: 900, cheapFeeShare: 0.95 });
  assert.equal(bot.isBot, true);
  assert.ok(bot.signs.length >= 3);
  assert.equal(describeWallet(summarise(ps), bot).label, "Bot");
  assert.match(copyVerdict(summarise(ps), bot).advice, /trades on a script/);
  assert.match(walletNotes(summarise(ps), bot)[0].text, /Looks automated/);
});

test("a normal trader isn't mistaken for a bot", () => {
  const ps = Array.from({ length: 12 }, (_, i) => pos({ spent: 0.5 + i * 0.4, received: i % 2 ? 1.2 : 0.2,
    firstBuy: 1000 + i * 9000, lastSell: 1000 + i * 9000 + 7200, dead: i < 3, after: 4000 }));
  const bot = botSignals(ps, { firstSeen: 0, lastSeen: 86_400 * 20, trades: 140, cheapFeeShare: 0.1 });
  assert.equal(bot.isBot, false);
  assert.equal(bot.signs.length, 0);
});

test("thin history means no claims", () => {
  const s = summarise([pos({}), pos({})]);
  assert.equal(describeWallet(s).tone, "unknown");
  assert.match(walletNotes(s)[0].text, /nothing solid to say/);
});

test("swaps become one position per coin", () => {
  const W = "Wallet1";
  const tx = (sig, mint, { in: gets = 0, out = 0, sol = 0, ts = 100 }) => ({
    signature: sig, feePayer: W, timestamp: ts,
    tokenTransfers: [
      ...(gets ? [{ mint, fromUserAccount: "POOL", toUserAccount: W, tokenAmount: gets }] : []),
      ...(out ? [{ mint, fromUserAccount: W, toUserAccount: "POOL", tokenAmount: out }] : []),
    ],
    accountData: [{ account: W, nativeBalanceChange: sol * 1e9 }],
  });
  const positions = positionsFrom([
    tx("a", "MintA", { in: 100, sol: -2, ts: 100 }),
    tx("b", "MintA", { out: 100, sol: 3, ts: 400 }),
    tx("c", "MintB", { in: 50, sol: -1, ts: 500 }),
    tx("d", "So11111111111111111111111111111111111111112", { in: 1, sol: -1, ts: 600 }),  // wrapped SOL ignored
  ], W);
  assert.equal(positions.length, 2);
  const a = positions.find((p) => p.mint === "MintA");
  assert.equal(a.spent, 2);
  assert.equal(a.received, 3);
  assert.equal(a.firstBuy, 100);
  assert.equal(a.lastSell, 400);
});
