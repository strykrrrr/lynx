// GET /api/wallet?address=... — judge a trader rather than a coin.
import { buildWalletProfile } from "../shared/wallet-profile.mjs";
import { botSignals, copyVerdict, describeWallet, summarise, walletNotes } from "../../site/js/walletscore.mjs";
import { LruMap, clientKey, rateLimiter } from "../shared/limits.mjs";

const ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const cache = new LruMap(200);
const TTL_MS = 5 * 60 * 1000;
const take = rateLimiter({ burst: 8, perMinute: 6 });
const env = (k) => globalThis.Netlify?.env?.get?.(k) ?? process.env[k];

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json; charset=utf-8" },
});

export default async (req) => {
  const address = (new URL(req.url).searchParams.get("address") || "").trim();
  if (!ADDRESS_RE.test(address)) return json({ error: "That doesn't look like a Solana wallet address." }, 400);
  if (!take(clientKey(req)).ok) return json({ error: "Too many lookups. Wait a minute." }, 429);
  const key = env("HELIUS_API_KEY");
  if (!key) return json({ error: "HELIUS_API_KEY isn't set." }, 503);

  const hit = cache.get(address);
  if (hit && Date.now() - hit.at < TTL_MS) return json({ ...hit.body, cached: true });

  try {
    const profile = await buildWalletProfile(key, address);
    if (!profile.positions.length)
      return json({ address, error: "No token trades found for this wallet in the history Lynx can read." }, 404);

    const stats = summarise(profile.positions);
    const bot = botSignals(profile.positions, {
      firstSeen: profile.firstSeen, lastSeen: profile.lastSeen,
      trades: profile.txs, cheapFeeShare: profile.cheapFeeShare,
    });
    const body = {
      address,
      kind: describeWallet(stats, bot),
      ...copyVerdict(stats, bot),
      bot,
      stats,
      notes: walletNotes(stats, bot),
      recent: profile.positions.slice(0, 8).map((p) => ({
        mint: p.mint, symbol: p.symbol, spent: Math.round(p.spent * 100) / 100,
        received: Math.round(p.received * 100) / 100, dead: p.dead,
        heldSec: p.lastSell && p.firstBuy ? p.lastSell - p.firstBuy : null,
        secondsAfterLaunch: p.secondsAfterLaunch,
      })),
      readTransactions: profile.txs,
      disclaimer: "Based on the recent history Lynx could read. Not financial advice.",
    };
    cache.set(address, { at: Date.now(), body });
    return json(body);
  } catch (e) {
    return json({ error: `Couldn't read that wallet: ${String(e?.message || e).slice(0, 140)}` }, 502);
  }
};

export const config = { path: "/api/wallet" };
