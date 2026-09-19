// GET /api/record — the public track record: every scan and what happened next.
import { readRecord, stats } from "../shared/store.mjs";

export default async () => {
  const list = await readRecord();
  const body = {
    stats: stats(list),
    scans: list.slice(0, 200).map(({ warnings, ...rest }) => ({ ...rest, warnings: warnings.slice(0, 3) })),
  };
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=60" },
  });
};

export const config = { path: "/api/record" };
