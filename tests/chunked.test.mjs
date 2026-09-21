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
