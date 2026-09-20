// Start a deep replay (POST) or collect the result (GET /api/replay?id=...).
// Falls back to a plain answer if background functions aren't available.
import { readJob, saveJob } from "../shared/store.mjs";
import { progressOf, startJob, stepJob } from "../shared/replay.mjs";
import { clientKey, rateLimiter } from "../shared/limits.mjs";

const start = rateLimiter({ burst: 4, perMinute: 3 });
const step = rateLimiter({ burst: 60, perMinute: 120 });
const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

export default async (req) => {
  const url = new URL(req.url);

  if (req.method === "GET") {
    const id = url.searchParams.get("id") || "";
    if (!/^[a-z0-9-]{6,40}$/i.test(id)) return json({ error: "bad job id" }, 400);
    const job = await readJob(id);
    if (!job) return json({ state: "unknown" }, 404);
    return json(job);
  }

  if (req.method !== "POST") return json({ error: "use POST" }, 405);

  let body = {};
  try { body = await req.json(); } catch { /* empty */ }

  // continue an existing job: one short slice of work per call
  if (body.id) {
    if (!step(clientKey(req)).ok) return json({ error: "Slow down a moment." }, 429);
    const job = await stepJob(String(body.id));
    if (!job) return json({ state: "unknown" }, 404);
    return json({
      id: job.id, state: job.state, progress: progressOf(job),
      pagesRead: job.pagesRead, trades: job.trades?.length ?? 0,
      error: job.error || null, result: job.result || null,
    });
  }

  // start a new one
  if (!start(clientKey(req)).ok) return json({ error: "Too many scans queued. Wait a minute." }, 429);
  const mint = String(body.mint || "").trim();
  const minutes = Number(body.minutes ?? 60);
  if (!MINT_RE.test(mint)) return json({ error: "Chunked scanning is Solana only for now." }, 400);
  if (!process.env.HELIUS_API_KEY && !globalThis.Netlify?.env?.get?.("HELIUS_API_KEY"))
    return json({ error: "HELIUS_API_KEY isn't set." }, 503);

  const job = await startJob({ mint, minutes });
  if (!job) return json({ error: "Storage isn't available, so chunked scans can't run here." }, 503);
  return json({ id: job.id, state: job.state }, 202);
};

export const config = { path: "/api/replay" };
