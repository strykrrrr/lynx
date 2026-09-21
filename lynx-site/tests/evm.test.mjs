import { test } from "node:test";
import assert from "node:assert/strict";
import { balancesFrom, decodeTransfers, readPowers, splitTransfers, buildEvmToken } from "../netlify/shared/evm.mjs";
import { scan } from "../site/js/engine.mjs";
import { clean } from "../site/js/fakes.mjs";

const TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const topic = (a) => "0x" + a.replace(/^0x/, "").padStart(64, "0");
const log = (from, to, tokens, block, i = 0) => ({
  topics: [TOPIC, topic(from), topic(to)],
  data: "0x" + (BigInt(tokens) * 10n ** 18n).toString(16),
  blockNumber: "0x" + block.toString(16), transactionHash: `0x${block}${i}`, logIndex: i,
});
const ZERO = "0x0000000000000000000000000000000000000000";
const POOL = "0x1111111111111111111111111111111111111111";
const DEV = "0x2222222222222222222222222222222222222222";
const BUYER = "0x3333333333333333333333333333333333333333";

test("transfer logs decode and split into trades and moves", () => {
  const transfers = decodeTransfers([
    log(ZERO, DEV, 1000, 1), log(DEV, POOL, 800, 2),
    log(POOL, BUYER, 100, 3), log(BUYER, POOL, 40, 4), log(DEV, BUYER, 10, 5),
  ]);
  assert.equal(transfers.length, 5);
  const { trades, moves } = splitTransfers(transfers, POOL, 18, 2, new Map([[3, 300], [4, 400]]));
  assert.deepEqual(trades.map((t) => t.side), ["sell", "buy", "sell"]);
  assert.equal(trades[1].wallet, BUYER);
  assert.ok(trades[1].solAmount > 0);
  assert.equal(moves.length, 1);
  assert.equal(moves[0].dst, BUYER);
});

test("balances come out of the logs", () => {
  const bal = balancesFrom(decodeTransfers([log(ZERO, DEV, 1000, 1), log(DEV, BUYER, 250, 2)]), 18);
  assert.equal(bal.get(DEV), 750);
  assert.equal(bal.get(BUYER), 250);
});

test("owner powers are read from the bytecode", () => {
  const powers = readPowers("0x6080604052806340c10f1980638456cb59");
  assert.equal(powers.canMint, true);
  assert.equal(powers.canPause, true);
  assert.equal(powers.canBlacklist, false);
});

test("an owner who can block selling is critical", () => {
  const coin = clean();
  coin.contract = { owner: DEV, renounced: false, canMint: false, canPause: false, canBlacklist: true, canSetFees: false };
  const v = scan(coin);
  const b = v.banners.find((x) => x.key === "owner-powers");
  assert.equal(b.severity, "critical");
  assert.equal(v.verdict, "avoid");
});

test("renounced ownership passes quietly", () => {
  const coin = clean();
  coin.contract = { owner: ZERO, renounced: true, canMint: true, canPause: true, canBlacklist: true, canSetFees: true };
  const v = scan(coin);
  assert.equal(v.banners.find((x) => x.key === "owner-powers"), undefined);
  assert.equal(v.verdict, "organic");
});

test("an unknown chain says so plainly", async () => {
  await assert.rejects(() => buildEvmToken({ chain: "nope", token: "0x1", env: () => null, fetchMarket: async () => ({}) }),
    /Unsupported chain/);
});

test("the RPC setting takes a full URL or just the key", async () => {
  const { resolveRpcUrls, EVM_CHAINS } = await import("../netlify/shared/evm.mjs");
  const rh = EVM_CHAINS.robinhood;
  assert.equal(resolveRpcUrls("alch_abcdefghijklmnop", rh)[0], "https://robinhood-mainnet.g.alchemy.com/v2/alch_abcdefghijklmnop");
  assert.equal(resolveRpcUrls("https://my-node.example/rpc", rh)[0], "https://my-node.example/rpc");
  assert.equal(resolveRpcUrls("wss://robinhood-mainnet.g.alchemy.com/v2/k", rh)[0], "https://robinhood-mainnet.g.alchemy.com/v2/k");
  assert.deepEqual(resolveRpcUrls("", rh), rh.rpcDefaults);     // free public endpoint
  assert.deepEqual(resolveRpcUrls("nonsense here", rh), []);
  assert.ok(resolveRpcUrls("https://my-node.example/rpc", EVM_CHAINS.bsc).length > 1);  // spares kept
});

test("a refusing endpoint is skipped and the error names the host", async () => {
  const { makeRpc } = await import("../netlify/shared/evm.mjs");
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(new URL(url).host);
    if (seen.length === 1) return new Response("no", { status: 403 });
    return new Response(JSON.stringify({ result: "0x1" }), { headers: { "content-type": "application/json" } });
  };
  const rpc = makeRpc(["https://blocked.example", "https://works.example"]);
  assert.equal(await rpc("eth_blockNumber", []), "0x1");
  assert.deepEqual(seen, ["blocked.example", "works.example"]);
  assert.equal(await rpc("eth_blockNumber", []), "0x1");        // sticks with the good one
  assert.equal(seen.length, 3);

  globalThis.fetch = async () => new Response("denied", { status: 403 });
  await assert.rejects(() => makeRpc(["https://blocked.example"])("eth_blockNumber", []),
    /blocked.example refused the request \(403\)/);
});

test("a bad RPC setting explains what to put there", async () => {
  await assert.rejects(
    () => buildEvmToken({ chain: "robinhood", token: "0x1", env: () => "nonsense here", fetchMarket: async () => ({}) }),
    /full URL/);
});

test("a full EVM scan runs from mocked RPC data", async () => {
  const TOKEN = "0x4444444444444444444444444444444444444444";
  const logs = [log(ZERO, DEV, 1_000_000, 100), log(DEV, POOL, 900_000, 101)];
  for (let i = 0; i < 40; i++) logs.push(log(POOL, `0x55555555555555555555555555555555555555${(10 + i).toString().slice(0, 2)}`, 1000, 102 + i, i));
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const reply = (result) => new Response(JSON.stringify({ result }), { headers: { "content-type": "application/json" } });
    if (body.method === "eth_call") {
      if (body.params[0].data === "0x313ce567") return reply("0x12");
      if (body.params[0].data === "0x18160ddd") return reply("0x" + (1_000_000n * 10n ** 18n).toString(16));
      return reply("0x" + ZERO.slice(2).padStart(64, "0"));
    }
    if (body.method === "eth_blockNumber") return reply("0x" + (200).toString(16));
    if (body.method === "eth_getCode") {
      const who = String(body.params[0]).toLowerCase();
      return reply(who === POOL || who === TOKEN ? "0x6080604052" : "0x");   // only contracts have code
    }
    if (body.method === "eth_getLogs") return reply(logs);
    if (body.method === "eth_getBlockByNumber") return reply({ timestamp: "0x" + (1_700_000_000 + Number(BigInt(body.params[0]))).toString(16) });
    throw new Error("unexpected " + body.method);
  };
  const token = await buildEvmToken({
    chain: "bsc", token: TOKEN, env: () => null,
    fetchMarket: async () => ({
      market: { listed: true, liquidityUsd: 50_000, marketCapUsd: 300_000, volumeH24Usd: 100_000, txnsH1: 60, buysH1: 35, sellsH1: 25 },
      candles: null, pool: POOL, priceUsd: 0.3, name: "Test", symbol: "TST",
    }),
  });
  assert.equal(token.chain, "bsc");
  assert.equal(token.totalSupply, 1_000_000);
  assert.equal(token.devWallet, DEV);
  assert.equal(token.contract.renounced, true);
  assert.ok(token.trades.length >= 40);
  assert.ok(!token.exclude.includes(DEV));
  const v = scan(token);
  assert.ok(["avoid", "risky", "clear", "organic", "unknown"].includes(v.verdict));
  assert.equal(v.chain, "bsc");
});

test("chain detection picks the chain with the deepest pool", async () => {
  const { chainFromPairs, chainKeyFor } = await import("../netlify/functions/scan.mjs");
  const pairs = [
    { chainId: "solana", baseToken: { address: "So1" }, liquidity: { usd: 200 } },
    { chainId: "bsc", baseToken: { address: "So1" }, liquidity: { usd: 90_000 } },
    { chainId: "bsc", baseToken: { address: "other" }, liquidity: { usd: 1e9 } },
  ];
  assert.equal(chainFromPairs(pairs, "so1"), "bsc");
  assert.equal(chainKeyFor("solana"), "solana");
  assert.equal(chainKeyFor("bsc"), "bsc");
  assert.equal(chainKeyFor("base"), "base");
  assert.equal(chainKeyFor("arbitrum"), null);    // not covered yet
  assert.equal(chainFromPairs([], "x"), null);
});

test("a scan survives a data source failing", async () => {
  const handler = (await import("../netlify/functions/scan.mjs")).default;
  process.env.HELIUS_API_KEY = "test-key";
  const MINT = "So1aNaTestMint1111111111111111111111111pump";
  const reply = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json" } });
  const trades = Array.from({ length: 12 }, (_, i) => ({
    signature: `t${i}`, feePayer: `W${i}`, timestamp: 1000 + i * 60, slot: 100 + i, type: "SWAP", fee: 50_000,
    tokenTransfers: [{ mint: MINT, fromUserAccount: "CURVE", toUserAccount: `W${i}`, tokenAmount: 1e6 }],
    accountData: [{ account: `W${i}`, nativeBalanceChange: -3e8 }],
  }));
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("dexscreener") || u.includes("geckoterminal") || u.includes("rugcheck")) return reply({}, 500);
    if (u.includes("/funded-by")) return reply({}, 500);
    if (u.includes("/v0/addresses/")) return u.includes(`/addresses/${MINT}/`) ? reply(trades) : reply([]);
    const { method } = JSON.parse(opts.body);
    if (method === "getAccountInfo") return reply({ result: { value: { data: { parsed: { info: {
      decimals: 6, supply: "1000000000000000", mintAuthority: null, freezeAuthority: null } } } } } });
    if (method === "getTokenLargestAccounts") return reply({}, 500);   // this one fails
    if (method === "getTokenAccountsByOwner") return reply({ result: { value: [] } });
    return reply({ result: { value: [] } });
  };
  const res = await handler(new Request(`http://x/api/scan?mint=${MINT}&chain=solana`));
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body).slice(0, 200));
  assert.ok(body.verdict);                        // still answered
  assert.ok(body.checks.length > 5);
});

test("swaps through a shared contract count as trades, and the contract isn't a holder", async () => {
  const { splitTransfers } = await import("../netlify/shared/evm.mjs");
  const MANAGER = "0x9999999999999999999999999999999999999999";   // a v4-style PoolManager
  const ROUTER = "0x8888888888888888888888888888888888888888";
  const transfers = decodeTransfers([
    log(MANAGER, BUYER, 100, 3), log(BUYER, MANAGER, 40, 4),
    log(MANAGER, ROUTER, 5, 5),                                   // contract to contract: routing, not a trade
    log(DEV, BUYER, 10, 6),                                       // a plain move
  ]);
  const { trades, moves } = splitTransfers(transfers, new Set([MANAGER, ROUTER]), 18, 1, new Map());
  assert.deepEqual(trades.map((t) => [t.side, t.wallet]), [["buy", BUYER], ["sell", BUYER]]);
  assert.equal(moves.length, 1);
});

test("Ethereum is a supported chain, with its own RPC setting", async () => {
  const { EVM_CHAINS, resolveRpcUrls } = await import("../netlify/shared/evm.mjs");
  assert.ok(EVM_CHAINS.ethereum);
  assert.equal(EVM_CHAINS.ethereum.rpcEnv, "RPC_ETHEREUM");
  assert.equal(resolveRpcUrls("alch_abcdefghijklmnop", EVM_CHAINS.ethereum)[0],
    "https://eth-mainnet.g.alchemy.com/v2/alch_abcdefghijklmnop");
});
