import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import handler, { parseActivity } from "../netlify/functions/scan.mjs";

const MINT = "So1aNaTestMint1111111111111111111111111pump";

test("parses buys, sells, transfers and the pool", () => {
  const txs = [
    { signature: "s1", feePayer: "U", timestamp: 10, slot: 5, type: "SWAP", fee: 105000,
      tokenTransfers: [{ mint: "M", fromUserAccount: "CURVE", toUserAccount: "U", tokenAmount: 1000 }],
      accountData: [{ account: "U", nativeBalanceChange: -500105000 }] },
    { signature: "s2", feePayer: "U", timestamp: 15, slot: 6, type: "SWAP", fee: 5000,
      tokenTransfers: [{ mint: "M", fromUserAccount: "U", toUserAccount: "CURVE", tokenAmount: 200 }],
      accountData: [{ account: "U", nativeBalanceChange: 99995000 }] },
    { signature: "s3", feePayer: "U", timestamp: 20, slot: 7, type: "TRANSFER", fee: 5000,
      tokenTransfers: [{ mint: "M", fromUserAccount: "U", toUserAccount: "NEW", tokenAmount: 400 }],
      accountData: [{ account: "U", nativeBalanceChange: -5000 }] },
    { signature: "bad", transactionError: {}, tokenTransfers: [] },
  ];
  const { trades, transfers, pools } = parseActivity(txs, "M");
  assert.equal(trades[0].side, "buy");
  assert.ok(Math.abs(trades[0].solAmount - 0.5) < 1e-9);
  assert.ok(Math.abs(trades[1].solAmount - 0.1) < 1e-9);
  assert.equal(transfers[0].dst, "NEW");
  assert.deepEqual(pools, ["CURVE"]);
});

const reply = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => { process.env.HELIUS_API_KEY = "test-key"; });

test("rejects bad addresses", async () => {
  const res = await handler(new Request("http://x/api/scan?mint=nope"));
  assert.equal(res.status, 400);
});

test("explains a missing API key", async () => {
  delete process.env.HELIUS_API_KEY;
  const res = await handler(new Request(`http://x/api/scan?mint=${MINT}`));
  assert.equal(res.status, 503);
});

test("full scan with mocked Helius and DEX Screener", async () => {
  const trades = [];
  for (let i = 0; i < 30; i++) {
    trades.push({
      signature: `t${i}`, feePayer: `W${i}`, timestamp: 1000 + i * 60, slot: 100 + i * 5, type: "SWAP", fee: 50000,
      tokenTransfers: [{ mint: MINT, fromUserAccount: "CURVE", toUserAccount: `W${i}`, tokenAmount: 1e6 }],
      accountData: [{ account: `W${i}`, nativeBalanceChange: -(0.3 + i / 100) * 1e9 }],
    });
  }
  trades[0].feePayer = "DEV";
  trades[0].tokenTransfers[0].toUserAccount = "DEV";
  trades[0].accountData[0].account = "DEV";
  trades[1].slot = 100;   // W1 bought in the same block the coin was created

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("dexscreener")) return reply([{
      baseToken: { address: MINT, name: "Test", symbol: "TEST" },
      liquidity: { usd: 60000 }, marketCap: 500000, volume: { h1: 5000, h24: 50000 },
      txns: { h1: { buys: 40, sells: 30 } }, pairCreatedAt: 1000000, dexId: "pumpswap", pairAddress: "POOL1",
    }]);
    if (u.includes("api.rugcheck.xyz")) return reply({
      score_normalised: 12, rugged: false, totalHolders: 900, creator: "DEV",
      risks: [], markets: [{ marketType: "pump_fun_amm", lp: { lpLockedPct: 100 } }],
    });
    if (u.includes("geckoterminal")) {
      assert.ok(u.includes("/pools/POOL1/ohlcv/minute"));
      return reply({ data: { attributes: { ohlcv_list: Array.from({ length: 30 }, (_, i) =>
        [1000 + i * 60, 1 + i, 1.1 + i, 0.99 + i, 1.05 + i, 100]) } } });
    }
    if (u.includes("/funded-by")) return reply({ funder: "F", funderName: null, funderType: null, timestamp: 900 });
    if (u.includes("/v0/addresses/")) {
      if (u.includes(`/addresses/${MINT}/`)) {
        return u.includes("sort-order=asc") ? reply(trades) : reply(trades.slice().reverse());
      }
      return reply([]); // dev history
    }
    const { method } = JSON.parse(opts.body);
    if (method === "getAccountInfo") return reply({ result: { value: { data: { parsed: { info: {
      decimals: 6, supply: "1000000000000000", mintAuthority: null, freezeAuthority: null } } } } } });
    if (method === "getTokenLargestAccounts") return reply({ result: { value: [
      { address: "acc1", uiAmount: 9e8 }, { address: "acc2", uiAmount: 1e6 }] } });
    if (method === "getTokenAccountsByOwner") {
      const owner = JSON.parse(opts.body).params[0];
      const amount = owner === "W1" ? 2e8 : 0;   // W1 (an early buyer) still holds 20%
      return reply({ result: { value: [{ account: { data: { parsed: { info: { tokenAmount: { uiAmount: amount } } } } } }] } });
    }
    if (method === "getMultipleAccounts") return reply({ result: { value: [
      { data: { parsed: { info: { owner: "CURVE" } } } },
      { data: { parsed: { info: { owner: "W1" } } } }] } });
    throw new Error("unexpected " + u);
  };

  const res = await handler(new Request(`http://x/api/scan?mint=${MINT}`));
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.symbol, "TEST");
  assert.ok(["clear", "risky", "avoid", "unknown"].includes(body.verdict));
  assert.equal(body.market.liquidityUsd, 60000);
  const holdings = body.checks.find((c) => c.name === "Holdings");
  assert.ok(holdings.lines[0].includes("biggest wallet owns 0%"), holdings.lines[0]); // pool excluded

  const bundles = body.checks.find((c) => c.name === "Bundles");
  assert.ok(bundles.lines.some((l) => l.includes("still hold 20%")), bundles.lines.join(" / "));
  assert.ok(body.banners.some((b) => b.title === "Bundlers still hold a big bag"));
  assert.ok(bundles.lines.some((l) => l.includes("first SOL less than a day")), bundles.lines.join(" / "));

  const chart = body.checks.find((c) => c.name === "Chart");
  assert.match(chart.lines[0], /Read 30 one-minute candles/);
  assert.equal(body.chart.points.length, 30);

  assert.equal(body.rugcheck.score, 12);
  assert.deepEqual(body.launch, { stage: "pool", venue: "pump fun amm", lpLockedPct: 100 });

  const again = await (await handler(new Request(`http://x/api/scan?mint=${MINT}`))).json();
  assert.equal(again.cached, true);
});
