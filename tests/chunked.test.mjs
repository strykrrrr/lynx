import { test } from "node:test";
import assert from "node:assert/strict";

// A coin with more history than one request could read: 6 pages of trades.
const MINT = "So1aNaBigCoin111111111111111111111111111pump";
const PAGES = 6;

function page(n) {
  return Array.from({ length: 100 }, (_, i) => {
    const idx = n * 100 + i;
    const wallet = idx < 8 ? `bundler${idx}` : `trader${idx % 250}`;
    return {
      signature: `sig-${idx}`, feePayer: wallet, timestamp: 1_700_000_000 + idx * 20,
      slot: 1000 + (idx < 8 ? 0 : idx), type: "SWAP", fee: 50_000,
      tokenTransfers: [{ mint: MINT, fromUserAccount: "CURVE", toUserAccount: wallet, tokenAmount: 1e6 }],
      accountData: [{ account: wallet, nativeBalanceChange: -3e8 }],
    };
  });
}

test("a big coin is read in chunks and still gets scored", async () => {
  process.env.HELIUS_API_KEY = "test-key";
  const { startJob, stepJob } = await import("../netlify/shared/replay.mjs");
  // in-memory job storage, standing in for Netlify Blobs
  const jobs = new Map();
  const io = {
    saveJob: async (id, job) => { jobs.set(id, JSON.parse(JSON.stringify(job))); return true; },
    readJob: async (id) => jobs.get(id) || null,
  };

  const reply = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json" } });
  let pagesServed = 0;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("dexscreener") || u.includes("geckoterminal") || u.includes("rugcheck")) return reply([], 200);
    if (u.includes("/funded-by")) return reply({ funder: "SharedFunder", timestamp: 1_699_000_000 });
    if (u.includes("/v0/addresses/")) {
      if (!u.includes(MINT)) return reply([]);                 // dev history
      const after = new URL(u).searchParams.get("after-signature");
      const n = after ? Math.floor(Number(after.split("-")[1]) / 100) + 1 : 0;
      if (n >= PAGES) return reply([]);
      pagesServed++;
      return reply(page(n));
    }
    const { method } = JSON.parse(opts.body);
    if (method === "getAccountInfo") return reply({ result: { value: { data: { parsed: { info: {
      decimals: 6, supply: "1000000000000000", mintAuthority: null, freezeAuthority: null } } } } } });
    return reply({ result: { value: [] } });
  };

  const job = await startJob({ mint: MINT, minutes: 0 }, io);
  assert.equal(job.state, "new");

  const seen = [];
  let current = job;
  for (let i = 0; i < 60 && current.state !== "done" && current.state !== "failed"; i++) {
    current = await stepJob(job.id, io);
    seen.push(current.state);
  }

  assert.equal(current.state, "done", current.error || "");
  assert.ok(seen.includes("collecting"));
  assert.ok(seen.includes("enriching"));
  assert.ok(pagesServed >= PAGES, `served ${pagesServed} pages`);   // every page was read
  assert.ok(current.result.verdict);
  assert.ok(current.result.checks.length > 5);
  assert.equal(current.result.chunked, true);
  assert.deepEqual(current.trades, []);        // bulk dropped once finished
});

test("the bonding curve and the pool it graduates into are never counted as holders", async () => {
  const { rebuildHolders } = await import("../netlify/functions/scan.mjs");
  const supply = 1e9;
  const trades = [
    { wallet: "buyer1", side: "buy", tokenAmount: 2e7, ts: 1, slot: 1 },
    { wallet: "buyer2", side: "buy", tokenAmount: 1e7, ts: 2, slot: 2 },
  ];
  const transfers = [
    { src: "Mint", dst: "Curve", amount: 8e8, ts: 0, slot: 0 },           // supply lands in the curve
    { src: "Curve", dst: "AmmPool", amount: 2e8, ts: 9, slot: 9 },        // graduation
  ];
  const holders = rebuildHolders(trades, transfers, supply, new Set(["Curve"]));
  const names = holders.map((h) => h.wallet);
  assert.ok(!names.includes("Curve"));
  assert.ok(!names.includes("AmmPool"), "the pool it graduated into is excluded too");
  assert.deepEqual(names, ["buyer1", "buyer2"]);
});

test("pool detection adds up counterparties across every page", async () => {
  const { parseActivity } = await import("../netlify/functions/scan.mjs");
  const mk = (i) => ({
    signature: `s${i}`, feePayer: `W${i}`, timestamp: i, slot: i, type: "SWAP", fee: 5000,
    tokenTransfers: [{ mint: "M", fromUserAccount: "Curve", toUserAccount: `W${i}`, tokenAmount: 10 }],
    accountData: [{ account: `W${i}`, nativeBalanceChange: -1e8 }],
  });
  const { counterparties } = parseActivity(Array.from({ length: 30 }, (_, i) => mk(i)), "M");
  assert.equal(counterparties.Curve, 30, "one count per trade, not per page");
});
