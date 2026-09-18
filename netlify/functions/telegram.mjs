// Telegram bot: paste a contract address, get the verdict. /watch keeps an eye
// on a coin and messages you if it gets worse.
// Set TELEGRAM_BOT_TOKEN, then point the bot's webhook at /api/telegram.
import { scan } from "../../site/js/engine.mjs";
import { buildToken } from "./scan.mjs";
import { getWatchlist, setWatchlist } from "../shared/store.mjs";
import { escapeMarkdown } from "../shared/limits.mjs";

const MINT_RE = /[1-9A-HJ-NP-Za-km-z]{32,44}/;
const env = (k) => globalThis.Netlify?.env?.get?.(k) ?? process.env[k];

const ICON = { avoid: "🔴", risky: "🟡", clear: "🟢", organic: "🟢", unknown: "⚪" };
const WORD = { avoid: "Avoid", risky: "Risky", clear: "No obvious red flags", organic: "Looks organic", unknown: "Not enough data yet" };

export function formatScan(res, { short = false } = {}) {
  const label = escapeMarkdown(res.symbol ? `$${res.symbol}` : `${res.mint.slice(0, 4)}…${res.mint.slice(-4)}`);
  const lines = [`${ICON[res.verdict]} *${WORD[res.verdict]}* — ${label}`];
  if (res.verdict !== "unknown") {
    lines.push(`Risk ${res.score}/100` +
      (res.organic?.known ? `, ${res.organic.passed}/${res.organic.known} organic signs` : ""));
  }
  const banners = short ? res.banners.slice(0, 2) : res.banners.slice(0, 6);
  for (const b of banners) lines.push(`${b.severity === "critical" ? "🚨" : b.severity === "high" ? "⚠️" : "🟡"} ${escapeMarkdown(b.title)}`);
  if (!short && res.narrative?.summary) lines.push(`\n_${escapeMarkdown(res.narrative.summary.slice(0, 180))}_`);
  lines.push("\nRisk signals only, not financial advice.");
  return lines.join("\n").slice(0, 3800);   // Telegram caps messages at 4096
}

async function send(token, chatId, text, extra = {}) {
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: "Markdown", disable_web_page_preview: true, ...extra }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch { /* the chat may have blocked the bot */ }
}

const HELP = [
  "*Lynx* checks Solana coins for rug signals.",
  "",
  "Paste a contract address and I'll scan it.",
  "/watch <address> — tell you if it gets worse",
  "/list — what you're watching",
  "/unwatch <address> — stop watching",
].join("\n");

export async function handleUpdate(update, { token, heliusKey, site }) {
  const msg = update?.message || update?.channel_post;
  const chatId = msg?.chat?.id;
  const text = (msg?.text || "").trim();
  if (!chatId || !text) return;

  if (/^\/(start|help)/.test(text)) return send(token, chatId, HELP);

  if (/^\/list/.test(text)) {
    const list = await getWatchlist(chatId);
    return send(token, chatId, list.length
      ? "You're watching:\n" + list.map((w) => `• ${w.symbol ? `$${escapeMarkdown(w.symbol)} ` : ""}\`${w.mint}\``).join("\n")
      : "You're not watching anything yet. Use /watch <address>.");
  }

  const mint = text.match(MINT_RE)?.[0];
  if (!mint) return send(token, chatId, "Send me a Solana contract address, or /help.");

  if (/^\/unwatch/.test(text)) {
    const list = (await getWatchlist(chatId)).filter((w) => w.mint !== mint);
    await setWatchlist(chatId, list);
    return send(token, chatId, "Stopped watching that one.");
  }

  const watching = /^\/watch/.test(text);
  await send(token, chatId, "Scanning…");
  let res;
  try {
    res = scan(await buildToken(heliusKey, mint));
  } catch (e) {
    return send(token, chatId, `Couldn't scan that: ${e.message}`);
  }

  if (watching) {
    const list = await getWatchlist(chatId);
    if (!list.some((w) => w.mint === mint)) {
      list.push({ mint, symbol: res.symbol || "", verdict: res.verdict, score: res.score, at: Math.floor(Date.now() / 1000) });
      await setWatchlist(chatId, list);
    }
  }

  const link = site ? `\n${site}/?ca=${mint}` : "";
  await send(token, chatId, formatScan(res) + (watching ? "\n\nWatching this one now." : "") + link);
}

export default async (req) => {
  const token = env("TELEGRAM_BOT_TOKEN");
  const heliusKey = env("HELIUS_API_KEY");
  if (!token || !heliusKey) return new Response("not configured", { status: 503 });
  // Telegram can be told to send this header; if you set one, we check it.
  const secret = env("TELEGRAM_WEBHOOK_SECRET");
  if (secret && req.headers.get("x-telegram-bot-api-secret-token") !== secret)
    return new Response("no", { status: 401 });
  try {
    const update = await req.json();
    await handleUpdate(update, { token, heliusKey, site: env("URL") || env("SITE_URL") || "" });
  } catch { /* malformed update */ }
  return new Response("ok");
};

export const config = { path: "/api/telegram" };
