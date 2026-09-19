// Every 15 minutes: rescan watched coins and message people when one gets worse.
import { scan } from "../../site/js/engine.mjs";
import { buildToken } from "./scan.mjs";
import { allWatchlists, setWatchlist } from "../shared/store.mjs";
import { formatScan } from "./telegram.mjs";

const RANK = { organic: 0, clear: 1, unknown: 1, risky: 2, avoid: 3 };
const MAX_SCANS_PER_RUN = 40;
const env = (k) => globalThis.Netlify?.env?.get?.(k) ?? process.env[k];

export function worthAlerting(before, now) {
  if (RANK[now.verdict] > RANK[before.verdict]) return true;             // verdict got worse
  if (now.score - (before.score ?? 0) >= 25) return true;                // score jumped
  return now.banners.some((b) => b.severity === "critical") && before.verdict !== "avoid";
}

export default async () => {
  const token = env("TELEGRAM_BOT_TOKEN");
  const key = env("HELIUS_API_KEY");
  if (!token || !key) return new Response("not configured", { status: 503 });

  const lists = await allWatchlists();
  // scan each coin once, however many people watch it, and cap the run
  const wanted = [...new Set(lists.flatMap(({ list }) => list.map((w) => w.mint)))].slice(0, MAX_SCANS_PER_RUN);
  const scans = new Map();
  for (const mint of wanted) {
    try { scans.set(mint, scan(await buildToken(key, mint))); } catch { /* skip this coin */ }
  }

  let alerts = 0;
  for (const { chatId, list } of lists) {
    let changed = false;
    for (const item of list) {
      const res = scans.get(item.mint);
      if (!res) continue;
      if (worthAlerting(item, res)) {
        alerts++;
        await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chat_id: chatId,
            parse_mode: "Markdown",
            disable_web_page_preview: true,
            text: `*Heads up on a coin you're watching*\n\n${formatScan(res, { short: true })}`,
          }),
          signal: AbortSignal.timeout(10_000),
        }).catch(() => {});
      }
      if (item.verdict !== res.verdict || item.score !== res.score) {
        item.verdict = res.verdict;
        item.score = res.score;
        item.symbol = res.symbol || item.symbol;
        changed = true;
      }
    }
    if (changed) await setWatchlist(chatId, list);
  }
  return new Response(JSON.stringify({ watchlists: lists.length, alerts }), {
    headers: { "content-type": "application/json" },
  });
};

export const config = { schedule: "*/15 * * * *" };
