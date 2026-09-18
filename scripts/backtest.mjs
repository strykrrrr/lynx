// Test Lynx against coins whose ending you already know.
//
//   HELIUS_API_KEY=xxx node scripts/backtest.mjs data/labels.json [minutesAfterLaunch]
//
// Each coin is replayed as it looked N minutes after launch (default 60), so the
// score only uses what was knowable back then. Labels can be "rug" or "survivor";
// anything else is labelled automatically from its market today.
import { readFile, writeFile } from "node:fs/promises";
import { scan } from "../site/js/engine.mjs";
import { buildToken } from "../netlify/functions/scan.mjs";

const key = process.env.HELIUS_API_KEY;
if (!key) { console.error("Set HELIUS_API_KEY first"); process.exit(1); }
const file = process.argv[2] || "data/labels.json";
const minutes = Number(process.argv[3] || 60);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function autoLabel(mint) {
  try {
    const res = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${mint}`);
    const pairs = (await res.json()) || [];
    const mine = pairs.filter((p) => p?.baseToken?.address === mint);
    if (!mine.length) return "rug";
    const liq = Math.max(...mine.map((p) => p?.liquidity?.usd || 0));
    return liq < 500 ? "rug" : "survivor";
  } catch {
    return null;
  }
}

const rows = JSON.parse(await readFile(file, "utf8"));
const results = [];

for (const row of rows) {
  const mint = (row.mint || "").trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) { console.log(`skipping ${mint}`); continue; }
  const label = row.label === "rug" || row.label === "survivor" ? row.label : await autoLabel(mint);
  if (!label) { console.log(`no label for ${mint}`); continue; }
  try {
    const launch = await buildToken(key, mint, { asOf: Math.floor(Date.now() / 1000) });
    const asOf = launch.launchTs + minutes * 60;
    const token = await buildToken(key, mint, { asOf });
    const v = scan(token);
    results.push({
      mint, label, verdict: v.verdict, score: v.score,
      organic: v.organic.known ? `${v.organic.passed}/${v.organic.known}` : "",
      warnings: v.banners.map((b) => b.key || b.title),
      checks: Object.fromEntries(v.checks.filter((c) => c.risk != null).map((c) => [c.name, c.risk])),
      note: row.note || "",
    });
    console.log(`${label.padEnd(9)} ${v.verdict.padEnd(8)} ${String(v.score).padStart(3)}  ${mint}`);
  } catch (e) {
    console.log(`failed ${mint}: ${e.message}`);
  }
  await sleep(400);   // stay inside free API limits
}

// ---- how well did it do? --------------------------------------------------------
const rugs = results.filter((r) => r.label === "rug");
const alive = results.filter((r) => r.label === "survivor");
const warned = (r) => r.verdict === "avoid" || r.verdict === "risky";

console.log(`\nRugs: ${rugs.length}, survivors: ${alive.length}`);
if (rugs.length) console.log(`Caught (warned before it rugged): ${Math.round(rugs.filter(warned).length / rugs.length * 100)}%`);
if (alive.length) console.log(`False alarms on survivors: ${Math.round(alive.filter(warned).length / alive.length * 100)}%`);

console.log("\nScore cutoff sweep (avoid at or above):");
for (const cut of [25, 35, 45, 55, 65, 75, 85]) {
  const caught = rugs.filter((r) => r.score >= cut).length;
  const wrong = alive.filter((r) => r.score >= cut).length;
  console.log(`  ${String(cut).padStart(3)}  catches ${caught}/${rugs.length} rugs, flags ${wrong}/${alive.length} survivors`);
}

console.log("\nWhich warnings actually predicted a rug:");
const keys = [...new Set(results.flatMap((r) => r.warnings))];
const rate = (rows2, k) => (rows2.length ? Math.round(rows2.filter((r) => r.warnings.includes(k)).length / rows2.length * 100) : 0);
for (const k of keys.sort((a, b) => rate(rugs, b) - rate(rugs, a)))
  console.log(`  ${k.padEnd(24)} fired on ${String(rate(rugs, k)).padStart(3)}% of rugs, ${String(rate(alive, k)).padStart(3)}% of survivors`);

console.log("\nAverage risk per check (rugs vs survivors):");
const names = [...new Set(results.flatMap((r) => Object.keys(r.checks)))];
const avg = (rows2, n) => {
  const vals = rows2.map((r) => r.checks[n]).filter((x) => x != null);
  return vals.length ? (vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(2) : "  - ";
};
for (const n of names) console.log(`  ${n.padEnd(22)} rugs ${avg(rugs, n)}   survivors ${avg(alive, n)}`);

await writeFile("data/backtest-results.json", JSON.stringify(results, null, 2));
console.log("\nFull results saved to data/backtest-results.json");
