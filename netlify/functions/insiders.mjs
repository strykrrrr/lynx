// GET /api/insiders — wallets that keep showing up in launch blocks across the
// coins this site has scanned, with how they behave afterwards.
import { rankInsiders, readInsiders, readRecord } from "../shared/store.mjs";

export default async () => {
  const [all, record] = await Promise.all([readInsiders(), readRecord()]);
  const outcomes = new Map(record.filter((e) => e.outcome).map((e) => [e.mint, e.outcome]));
  const wallets = rankInsiders(all, outcomes).slice(0, 60);
  return new Response(JSON.stringify({
    wallets,
    scanned: record.length,
    note: "Built only from coins scanned on this site. Not a complete picture of anyone's activity.",
  }), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=120" } });
};

export const config = { path: "/api/insiders" };
