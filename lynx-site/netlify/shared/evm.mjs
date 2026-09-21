// Reads EVM chains (BNB Chain, Robinhood Chain) into the same shape the
// scoring engine uses. Data comes from a public RPC plus DEX Screener.
//
// Limits, stated plainly: holdings are rebuilt from the transfer log slice we
// can read, not from a full archive, and Lynx doesn't simulate a sell yet, so
// honeypots are inferred from contract powers rather than proven.

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ZERO = "0x0000000000000000000000000000000000000000";
const LOG_CHUNK = 2_000;         // blocks per eth_getLogs call
const MAX_CHUNKS = 8;
const SOL_USD_GUESS = 200;       // trade sizes are kept in "SOL-equivalent" units

// Selectors that show what the owner can still do to holders.
const POWERS = {
  canMint: ["40c10f19"],                       // mint(address,uint256)
  canPause: ["8456cb59"],                      // pause()
  canBlacklist: ["f9f92be4", "44337ea1", "e47d6060"],  // common blacklist/blocklist setters
  canSetFees: ["c0246668", "8c0b5e22", "b515566a"],    // fee/limit exclusion setters
};

export const EVM_CHAINS = {
  ethereum: {
    name: "Ethereum", rpcEnv: "RPC_ETHEREUM",
    rpcDefaults: ["https://ethereum-rpc.publicnode.com", "https://eth.llamarpc.com"],
    alchemyHost: "https://eth-mainnet.g.alchemy.com/v2/",
    dex: "ethereum", gecko: "eth", native: "ETH",
    wrapped: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
  },
  bsc: {
    name: "BNB Chain", rpcEnv: "RPC_BSC",
    // public endpoints often refuse calls from cloud hosts, so keep spares
    rpcDefaults: [
      "https://bsc-rpc.publicnode.com",
      "https://binance.llamarpc.com",
      "https://bsc-dataseed1.defibit.io",
      "https://bsc-dataseed.binance.org",
    ],
    alchemyHost: "https://bnb-mainnet.g.alchemy.com/v2/",
    dex: "bsc", gecko: "bsc", native: "BNB",
    wrapped: "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c",
  },
  base: {
    name: "Base", rpcEnv: "RPC_BASE",
    rpcDefaults: ["https://mainnet.base.org", "https://base-rpc.publicnode.com", "https://base.llamarpc.com"],
    alchemyHost: "https://base-mainnet.g.alchemy.com/v2/",
    dex: "base", gecko: "base", native: "ETH",
    wrapped: "0x4200000000000000000000000000000000000006",
  },
  robinhood: {
    name: "Robinhood Chain", rpcEnv: "RPC_ROBINHOOD",
    // Robinhood's own endpoint is free but rate limited, so it's only the fallback
    rpcDefaults: ["https://rpc.mainnet.chain.robinhood.com"],
    alchemyHost: "https://robinhood-mainnet.g.alchemy.com/v2/",
    dexEnv: "DEXSCREENER_ROBINHOOD", dex: "robinhood", gecko: "robinhood", native: "ETH",
    wrappedEnv: "WRAPPED_ROBINHOOD",
  },
};

// People paste the API key instead of the whole URL. Accept either.
export function resolveRpcUrls(value, cfg) {
  const raw = (value || "").trim();
  const spares = cfg.rpcDefaults || [];
  if (!raw) return [...spares];
  if (/^(https?|wss?):\/\//i.test(raw)) return [raw.replace(/^ws/i, "http"), ...spares];
  if (/^[A-Za-z0-9_-]{16,}$/.test(raw) && cfg.alchemyHost) return [cfg.alchemyHost + raw, ...spares];
  return [];
}

const hexToBig = (h) => BigInt(h || "0x0");
const addrFromTopic = (t) => "0x" + t.slice(26).toLowerCase();
const pad = (a) => "0x" + a.replace(/^0x/, "").toLowerCase().padStart(64, "0");

const hostOf = (url) => { try { return new URL(url).host; } catch { return url; } };

// Tries each endpoint in turn and sticks with the first that answers.
export function makeRpc(urls, timeout = 6_000) {
  const list = Array.isArray(urls) ? urls.filter(Boolean) : [urls].filter(Boolean);
  let id = 1;
  let preferred = 0;
  return async function rpc(method, params) {
    let lastError;
    for (let i = 0; i < list.length; i++) {
      const url = list[(preferred + i) % list.length];
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: id++, method, params }),
          signal: AbortSignal.timeout(timeout),
        });
        if (!res.ok) {
          lastError = new Error(res.status === 401 || res.status === 403
            ? `${hostOf(url)} refused the request (${res.status}). Check the API key and that the app is on this network.`
            : `${hostOf(url)} returned ${res.status}`);
          continue;                         // try the next endpoint
        }
        const body = await res.json();
        if (body.error) { lastError = new Error(`${hostOf(url)}: ${body.error.message || "RPC error"}`); continue; }
        preferred = (preferred + i) % list.length;
        return body.result;
      } catch (e) {
        lastError = new Error(`${hostOf(url)}: ${String(e?.message || e).slice(0, 80)}`);
      }
    }
    throw lastError || new Error("No RPC endpoint answered");
  };
}

export function decodeTransfers(logs) {
  return logs
    .filter((l) => l.topics?.[0] === TRANSFER_TOPIC && l.topics.length >= 3)
    .map((l) => ({
      from: addrFromTopic(l.topics[1]),
      to: addrFromTopic(l.topics[2]),
      value: hexToBig(l.data),
      block: Number(l.blockNumber),
      tx: l.transactionHash,
      index: Number(l.logIndex || 0),
    }));
}

// Transfers to and from the pool are trades; everything else is a plain move.
export function splitTransfers(transfers, pools, decimals, priceUsd, blockTimes) {
  const unit = 10 ** decimals;
  const trades = [], moves = [];
  const routing = pools instanceof Set
    ? pools : new Set([String(pools || "").toLowerCase()].filter(Boolean));
  for (const t of transfers) {
    const amount = Number(t.value) / unit;
    if (!amount) continue;
    const ts = blockTimes.get(t.block) ?? t.block;   // falls back to block height
    const fromPool = routing.has(t.from), toPool = routing.has(t.to);
    if (fromPool && toPool) continue;                  // routed between contracts, not a trade
    if (fromPool || toPool) {
      const side = fromPool ? "buy" : "sell";
      trades.push({
        sig: `${t.tx}:${t.index}`, wallet: fromPool ? t.to : t.from,
        ts, slot: t.block, side, tokenAmount: amount,
        solAmount: (amount * (priceUsd || 0)) / SOL_USD_GUESS, feeSol: null,
      });
    } else if (t.from !== ZERO && t.to !== ZERO) {
      moves.push({ sig: `${t.tx}:${t.index}`, ts, slot: t.block, src: t.from, dst: t.to, amount });
    }
  }
  return { trades, moves };
}

export function balancesFrom(transfers, decimals) {
  const unit = 10 ** decimals;
  const bal = new Map();
  const add = (w, n) => bal.set(w, (bal.get(w) || 0) + n);
  for (const t of transfers) {
    const amount = Number(t.value) / unit;
    if (t.from !== ZERO) add(t.from, -amount);
    if (t.to !== ZERO) add(t.to, amount);
  }
  return bal;
}

export function readPowers(code) {
  const hex = (code || "").toLowerCase();
  const out = {};
  for (const [name, selectors] of Object.entries(POWERS)) out[name] = selectors.some((s) => hex.includes(s));
  return out;
}

export async function buildEvmToken({ chain, token, env, fetchMarket }) {
  const cfg = EVM_CHAINS[chain];
  if (!cfg) throw new Error("Unsupported chain");
  const urls = resolveRpcUrls(env(cfg.rpcEnv), cfg);
  if (!urls.length) throw new Error(
    `${cfg.rpcEnv} doesn't look like an RPC address. Set it to the full URL, for example ` +
    `${cfg.alchemyHost || "https://"}YOUR_KEY`);
  const rpc = makeRpc(urls);
  const addr = token.toLowerCase();

  const dexChain = (cfg.dexEnv && env(cfg.dexEnv)) || cfg.dex;
  const market = await fetchMarket(addr, dexChain);
  const pool = (market.pool || "").toLowerCase();

  const [decimalsHex, supplyHex, latestHex, code] = await Promise.all([
    rpc("eth_call", [{ to: addr, data: "0x313ce567" }, "latest"]).catch(() => "0x12"),   // decimals()
    rpc("eth_call", [{ to: addr, data: "0x18160ddd" }, "latest"]),                        // totalSupply()
    rpc("eth_blockNumber", []),
    rpc("eth_getCode", [addr, "latest"]).catch(() => ""),
  ]);
  const decimals = Number(hexToBig(decimalsHex));
  const supply = Number(hexToBig(supplyHex)) / 10 ** decimals;
  const latest = Number(hexToBig(latestHex));

  // walk back through blocks until we have the launch or run out of budget
  let logs = [];
  for (let i = 0; i < MAX_CHUNKS; i++) {
    const toBlock = latest - i * LOG_CHUNK;
    const fromBlock = Math.max(0, toBlock - LOG_CHUNK + 1);
    let chunk = [];
    try {
      chunk = await rpc("eth_getLogs", [{
        address: addr, topics: [TRANSFER_TOPIC],
        fromBlock: "0x" + fromBlock.toString(16), toBlock: "0x" + toBlock.toString(16),
      }]);
    } catch { break; }
    logs = chunk.concat(logs);
    const mintSeen = chunk.some((l) => l.topics?.[1] === pad(ZERO));
    if (mintSeen || fromBlock === 0) break;
  }
  const transfers = decodeTransfers(logs).sort((a, b) => a.block - b.block || a.index - b.index);
  const reachedLaunch = transfers.some((t) => t.from === ZERO);

  // timestamps for the blocks we care about (sampled, to keep calls down)
  const blockTimes = new Map();
  const blocks = [...new Set(transfers.map((t) => t.block))];
  const sample = blocks.filter((_, i) => i % Math.ceil(blocks.length / 40 || 1) === 0).slice(0, 40);
  await Promise.all(sample.map(async (b) => {
    try {
      const blk = await rpc("eth_getBlockByNumber", ["0x" + b.toString(16), false]);
      if (blk?.timestamp) blockTimes.set(b, Number(hexToBig(blk.timestamp)));
    } catch { /* skip */ }
  }));
  // fill gaps by interpolating between the blocks we did fetch
  const known = [...blockTimes.entries()].sort((a, b) => a[0] - b[0]);
  if (known.length >= 2) {
    const perBlock = (known.at(-1)[1] - known[0][1]) / Math.max(1, known.at(-1)[0] - known[0][0]);
    for (const b of blocks) if (!blockTimes.has(b)) blockTimes.set(b, Math.round(known[0][1] + (b - known[0][0]) * perBlock));
  }

  // Which of the busiest counterparties are contracts? Pools, routers and
  // Uniswap v4's shared PoolManager all look like wallets in the logs, and would
  // otherwise link every trader into one giant "cluster".
  const hits = new Map();
  for (const t of transfers)
    for (const a of [t.from, t.to]) if (a !== ZERO) hits.set(a, (hits.get(a) || 0) + 1);
  const busiest = [...hits.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([a]) => a);
  const contracts = new Set();
  await Promise.all(busiest.map(async (a) => {
    try {
      const code = await rpc("eth_getCode", [a, "latest"]);
      if (code && code !== "0x") contracts.add(a);
    } catch { /* unknown: leave it as a wallet */ }
  }));
  if (/^0x[0-9a-f]{40}$/.test(pool)) contracts.add(pool);

  const priceUsd = market.priceUsd || 0;
  const { trades, moves } = splitTransfers(transfers, contracts, decimals, priceUsd, blockTimes);
  const exclude = [...contracts, ZERO, "0x000000000000000000000000000000000000dead"];

  // With only part of the history, rebuilt balances are wrong. Ask the token
  // contract for the real balance of the wallets we've seen most.
  let holders;
  if (reachedLaunch) {
    const bal = balancesFrom(transfers, decimals);
    holders = [...bal.entries()]
      .filter(([w, a]) => a > 0 && !exclude.includes(w))
      .map(([wallet, amount]) => ({ wallet, amount }))
      .sort((a, b) => b.amount - a.amount)
      .slice(0, 50);
  } else {
    const active = [...hits.entries()].filter(([a]) => !exclude.includes(a))
      .sort((a, b) => b[1] - a[1]).slice(0, 40).map(([a]) => a);
    const unit = 10 ** decimals;
    const read = await Promise.all(active.map(async (wallet) => {
      try {
        const raw = await rpc("eth_call", [{ to: addr, data: "0x70a08231" + wallet.slice(2).padStart(64, "0") }, "latest"]);
        return { wallet, amount: Number(hexToBig(raw)) / unit };
      } catch { return { wallet, amount: 0 }; }
    }));
    holders = read.filter((h) => h.amount > 0).sort((a, b) => b.amount - a.amount);
  }

  const first = transfers.find((t) => t.from === ZERO);
  const dev = first?.to || trades[0]?.wallet || ZERO;
  const powers = readPowers(code);
  let owner = null;
  try {
    const raw = await rpc("eth_call", [{ to: addr, data: "0x8da5cb5b" }, "latest"]);   // owner()
    if (raw && raw !== "0x") owner = "0x" + raw.slice(-40).toLowerCase();
  } catch { /* no owner() */ }
  const renounced = !owner || owner === ZERO;

  return {
    mint: addr,
    chain,
    chainName: cfg.name,
    name: market.name,
    symbol: market.symbol,
    totalSupply: supply,
    devWallet: dev,
    launchSlot: transfers[0]?.block ?? 0,
    // without the launch in view, the pair's creation date is the honest age
    launchTs: reachedLaunch
      ? (blockTimes.get(transfers[0]?.block) ?? Math.floor(Date.now() / 1000))
      : (market.market?.pairCreatedTs ?? blockTimes.get(transfers[0]?.block) ?? Math.floor(Date.now() / 1000)),
    nowTs: Math.floor(Date.now() / 1000),
    trades,
    transfers: moves,
    holders,
    funders: {},          // funding traces are Solana-only for now
    fundedAt: {},
    balances: Object.fromEntries(holders.map((h) => [h.wallet, h.amount])),
    pastLaunches: null,
    exclude,
    market: market.market,
    social: null,
    candles: market.candles,
    partialHistory: !reachedLaunch,
    holdersSampled: !reachedLaunch,
    contract: { owner, renounced, ...powers },
    launch: { stage: "pool", venue: market.market?.dex || cfg.name, lpLockedPct: null },
  };
}
