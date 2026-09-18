// GET /api/health — what's switched on, for uptime checks and debugging a deploy.
import { readRecord, stats } from "../shared/store.mjs";

const env = (k) => globalThis.Netlify?.env?.get?.(k) ?? process.env[k];

export default async () => {
  let record = null, storage = false;
  try {
    const list = await readRecord();
    storage = Array.isArray(list);
    record = stats(list);
  } catch { /* storage not available */ }

  return new Response(JSON.stringify({
    ok: !!env("HELIUS_API_KEY"),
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
