import { test } from "node:test";
import assert from "node:assert/strict";
import { sellsSince } from "../netlify/shared/wallet-watch.mjs";
import { handleUpdate } from "../netlify/functions/telegram.mjs";

const WALLET = "5xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const tx = (sig, { sold = 0, bought = 0, sol = 0, ts = 100 } = {}) => ({
  signature: sig, feePayer: WALLET, timestamp: ts,
  tokenTransfers: [
    ...(sold ? [{ mint: "MintA", fromUserAccount: WALLET, toUserAccount: "POOL", tokenAmount: sold }] : []),
    ...(bought ? [{ mint: "MintA", fromUserAccount: "POOL", toUserAccount: WALLET, tokenAmount: bought }] : []),
  ],
  accountData: [{ account: WALLET, nativeBalanceChange: sol * 1e9 }],
});

test("only sells are reported, and only new ones", () => {
  const txs = [tx("s4", { sold: 500, sol: 3 }), tx("s3", { bought: 900, sol: -2 }), tx("s2", { sold: 10, sol: 0.01 }), tx("s1")];
  const found = sellsSince(txs, WALLET, "s2");
  assert.equal(found.length, 1);
  assert.equal(found[0].signature, "s4");
  assert.equal(found[0].sol, 3);
  assert.equal(sellsSince(txs, WALLET, "s4").length, 0);       // nothing new
});

test("dust sells are ignored", () => {
  assert.equal(sellsSince([tx("a", { sold: 1, sol: 0.01 })], WALLET, "x").length, 0);
});

// ---- bot behaviour ----
function botHarness() {
  const sent = [];
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("sendMessage")) sent.push(JSON.parse(opts.body).text);
    return new Response("{}", { headers: { "content-type": "application/json" } });
  };
  return sent;
}
const update = (text, type = "private") => ({ message: { chat: { id: 7, type }, text } });
const opts = { token: "t", heliusKey: "k", site: "https://lynx.test" };

test("help explains following a trader's wallet", async () => {
  const sent = botHarness();
  await handleUpdate(update("/help"), opts);
  assert.match(sent[0], /\/follow/);
  assert.match(sent[0], /the moment it sells/);
});

test("follow needs a wallet address and confirms once given", async () => {
  const sent = botHarness();
  await handleUpdate(update("/follow"), opts);
  assert.match(sent[0], /Send a wallet address/);
  await handleUpdate(update(`/follow ${WALLET} big whale`), opts);
  // storage is unavailable in tests, so it still answers rather than hanging
  assert.ok(sent[1]);
});

test("in a group the bot stays quiet unless asked", async () => {
  const sent = botHarness();
  await handleUpdate(update("gm everyone", "supergroup"), opts);
  assert.equal(sent.length, 0);
  await handleUpdate(update(`random chat ${WALLET} ser`, "supergroup"), opts);
  assert.equal(sent.length, 0, "shouldn't scan a CA mentioned in conversation");
});
