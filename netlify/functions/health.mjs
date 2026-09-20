// GET /api/health — what's switched on, for uptime checks and debugging a deploy.
import { readRecord, stats, storageWorks } from "../shared/store.mjs";
import { EVM_CHAINS, resolveRpcUrls } from "../shared/evm.mjs";

const env = (k) => globalThis.Netlify?.env?.get?.(k) ?? process.env[k];

const WSOL = "So11111111111111111111111111111111111111112";

// /api/health?probe=1 checks the data sources for real and reports what they said.
async function probeSources(key) {
  const out = {};
  const timeout = () => AbortSignal.timeout(8000);
  const tell = async (name, run) => {
    const started = Date.now();
    try { out[name] = { ...(await run()), ms: Date.now() - started }; }
    catch (e) { out[name] = { ok: false, error: String(e?.message || e).slice(0, 120), ms: Date.now() - started }; }
  };

  if (key) {
    await tell("heliusRpc", async () => {
      const res = await fetch(`https://mainnet.helius-rpc.com/?api-key=${key}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }), signal: timeout(),
      });
      return { ok: res.ok, status: res.status };
    });
    for (const [name, host] of [
      ["heliusHistoryRpcHost", "https://mainnet.helius-rpc.com/v0/addresses"],
      ["heliusHistoryApiHost", "https://api.helius.xyz/v0/addresses"],
    ]) {
      await tell(name, async () => {
        const res = await fetch(`${host}/${WSOL}/transactions?api-key=${key}&limit=1`, { signal: timeout() });
        const text = res.ok ? "" : (await res.text()).slice(0, 120);
        return { ok: res.ok, status: res.status, said: text };
      });
    }
    await tell("heliusSortOrder", async () => {
      const res = await fetch(`https://mainnet.helius-rpc.com/v0/addresses/${WSOL}/transactions?api-key=${key}&limit=1&sort-order=asc`, { signal: timeout() });
      return { ok: res.ok, status: res.status, said: res.ok ? "" : (await res.text()).slice(0, 120) };
    });
  }
  for (const [chain, cfg] of Object.entries(EVM_CHAINS)) {
    const [url] = resolveRpcUrls(env(cfg.rpcEnv), cfg);
    await tell(`${chain}Rpc`, async () => {
      if (!url) return { ok: false, error: `${cfg.rpcEnv} isn't a usable RPC address` };
      const res = await fetch(url, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }), signal: timeout(),
      });
      const body = res.ok ? await res.json() : null;
      return { ok: res.ok && !!body?.result, status: res.status, host: new URL(url).host,
        said: res.ok ? "" : (await res.text()).slice(0, 100) };
    });
  }
  await tell("dexscreener", async () => {
    const res = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${WSOL}`, { signal: timeout() });
    return { ok: res.ok, status: res.status };
  });
  await tell("geckoterminal", async () => {
    const res = await fetch("https://api.geckoterminal.com/api/v2/networks?page=1",
      { headers: { accept: "application/json" }, signal: timeout() });
    return { ok: res.ok, status: res.status };
  });
  await tell("rugcheck", async () => {
    const res = await fetch(`https://api.rugcheck.xyz/v1/tokens/${WSOL}/report/summary`, { signal: timeout() });
    return { ok: res.ok, status: res.status };
  });
  return out;
}

export default async (req) => {
  let record = null, storage = false;
  try {
    storage = await storageWorks();
    if (storage) record = stats(await readRecord());
  } catch { /* storage not available */ }

  const wantProbe = new URL(req.url).searchParams.get("probe") === "1";
  const sources = wantProbe ? await probeSources(env("HELIUS_API_KEY")) : undefined;

  return new Response(JSON.stringify({
    ok: !!env("HELIUS_API_KEY"),
    sources,
    features: {
      solanaScans: !!env("HELIUS_API_KEY"),
      bnbScans: true,
      robinhoodScans: !!env("RPC_ROBINHOOD"),
      xPosts: !!env("X_BEARER_TOKEN"),
      aiNarrative: !!env("ANTHROPIC_API_KEY"),
      telegramBot: !!env("TELEGRAM_BOT_TOKEN"),
      trackRecord: storage,
    },
    record,
    time: new Date().toISOString(),
  }, null, 2), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
};

export const config = { path: "/api/health" };
