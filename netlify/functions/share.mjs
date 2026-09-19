// /s/<address> — a small page with proper preview tags, so a scan link posted
// on X shows the coin and the verdict instead of the generic site card.
import { readRecord } from "../shared/store.mjs";

const WORD = { avoid: "Avoid", risky: "Risky", clear: "No obvious red flags", organic: "Looks organic", unknown: "Not enough data yet" };
let cachedRecord = { at: 0, list: [] };
const esc = (s) => String(s).replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]));

export default async (req) => {
  const url = new URL(req.url);
  const address = url.pathname.split("/").filter(Boolean)[1] || "";
  const site = `${url.protocol}//${url.host}`;
  const target = `${site}/?ca=${encodeURIComponent(address)}`;

  let title = "Lynx scan";
  let description = "Paste a contract address and see what's behind a coin.";
  try {
    if (Date.now() - cachedRecord.at > 60_000) cachedRecord = { at: Date.now(), list: await readRecord() };
    const entry = cachedRecord.list.find((e) => e.mint === address);
    if (entry) {
      const label = entry.symbol ? `$${entry.symbol}` : `${address.slice(0, 4)}…${address.slice(-4)}`;
      title = `${label}: ${WORD[entry.verdict] || entry.verdict} — Lynx`;
      description = `Risk score ${entry.score}/100.` +
        (entry.warnings?.length ? ` Warnings: ${entry.warnings.slice(0, 3).join(", ")}.` : "") +
        " Risk signals only, not financial advice.";
    }
  } catch { /* no record yet */ }

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:image" content="${site}/assets/og.png">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description)}">
<meta name="twitter:image" content="${site}/assets/og.png">
<link rel="canonical" href="${esc(target)}">
<meta http-equiv="refresh" content="0; url=${esc(target)}">
</head><body style="background:#19212a;color:#eee6d7;font-family:system-ui;padding:2rem">
<p>Opening the scan… <a style="color:#e2a93b" href="${esc(target)}">continue</a></p>
</body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=120" } });
};

export const config = { path: "/s/:address" };
