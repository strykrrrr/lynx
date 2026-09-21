// Runs every hour: checks what happened to coins scanned 24+ hours ago.
import { dueForFollowup, judgeOutcome, readRecord, saveRecord, stats } from "../shared/store.mjs";

const DEX_URL = "https://api.dexscreener.com/tokens/v1/{chain}/{addrs}";

async function pairsFor(chain, addresses) {
  try {
    const res = await fetch(DEX_URL.replace("{chain}", chain).replace("{addrs}", addresses.join(",")),
      { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return [];
    return (await res.json()) || [];
  } catch {
    return [];
  }
}

export default async () => {
  const list = await readRecord();
  const due = dueForFollowup(list).slice(0, 90);
  if (!due.length) return new Response("nothing due");

  const byChain = new Map();
  for (const e of due) {
    if (!byChain.has(e.chain)) byChain.set(e.chain, []);
    byChain.get(e.chain).push(e);
  }

  let updated = 0;
  for (const [chain, entries] of byChain) {
    for (let i = 0; i < entries.length; i += 30) {
      const batch = entries.slice(i, i + 30);
      const pairs = await pairsFor(chain, batch.map((e) => e.mint));
      for (const entry of batch) {
        const pair = pairs
          .filter((p) => p?.baseToken?.address === entry.mint)
          .sort((a, b) => (b?.liquidity?.usd || 0) - (a?.liquidity?.usd || 0))[0];
        const { outcome, detail } = judgeOutcome(entry, pair);
        entry.outcome = outcome;
        entry.outcomeDetail = detail;
        entry.outcomeAt = Math.floor(Date.now() / 1000);
        updated++;
      }
    }
  }
  await saveRecord(list);
  return new Response(JSON.stringify({ updated, stats: stats(list) }), {
    headers: { "content-type": "application/json" },
  });
};

export const config = { schedule: "@hourly" };
