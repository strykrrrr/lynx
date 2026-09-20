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
import { EVM_CHAINS, buildEvmToken } from "../netlify/shared/evm.mjs";

const key = process.env.HELIUS_API_KEY;
if (!key) { console.error("Set HELIUS_API_KEY first"); process.exit(1); }
const file = process.argv[2] || "data/labels.json";
const minutes = Number(process.argv[3] || 60);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const env = (k) => process.env[k];

// which chain is this address on?
async function whichChain(address, hint) {
  if (hint && hint !== "auto") return hint;
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${address}`);
    const pairs = ((await res.json())?.pairs || [])
      .filter((p) => p?.baseToken?.address?.toLowerCase() === address.toLowerCase())
      .sort((a, b) => (b?.liquidity?.usd || 0) - (a?.liquidity?.usd || 0));
    const id = pairs[0]?.chainId;
    if (id === "solana") return "solana";
    for (const [key, cfg] of Object.entries(EVM_CHAINS)) if (cfg.dex === id) return key;
    return id || null;
  } catch {
    return null;
  }
}

// Market data for the EVM adapter (present-day only: EVM replay isn't supported).
async function evmMarket(address, dexChain) {
  const res = await fetch(`https://api.dexscreener.com/tokens/v1/${dexChain}/${address}`);
  const pairs = ((await res.json()) || []).filter((p) => p?.baseToken?.address?.toLowerCase() === address);
  if (!pairs.length) return { market: { listed: false }, name: "", symbol: "", pool: null, priceUsd: 0, candles: null };
  const liq = (p) => p?.liquidity?.usd ?? 0;
  const best = pairs.reduce((a, b) => (liq(b) > liq(a) ? b : a));
  const tx = (w) => { const t = best?.txns?.[w]; return t ? (t.buys || 0) + (t.sells || 0) : null; };
  return {
    market: {
      listed: true, liquidityUsd: pairs.reduce((s2, p) => s2 + liq(p), 0),
      marketCapUsd: best.marketCap ?? best.fdv ?? null,
      volumeH1Usd: best?.volume?.h1 ?? null, volumeH24Usd: best?.volume?.h24 ?? null,
      txnsH1: tx("h1"), txnsH24: tx("h24"),
      buysH1: best?.txns?.h1?.buys ?? null, sellsH1: best?.txns?.h1?.sells ?? null,
      pairCreatedTs: best.pairCreatedAt ? Math.floor(best.pairCreatedAt / 1000) : null,
      dex: best.dexId || null,
    },
    candles: null, pool: best.pairAddress, priceUsd: Number(best.priceUsd || 0),
    name: best?.baseToken?.name || "", symbol: best?.baseToken?.symbol || "",
  };
}

async function autoLabel(mint, chain = "solana") {
  try {
    const res = await fetch(`https://api.dexscreener.com/tokens/v1/${chain}/${mint}`);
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
  if (!mint) continue;
  const chain = await whichChain(mint, row.chain);
  if (!chain) { console.log(`couldn't work out the chain for ${mint}`); continue; }
  if (chain !== "solana" && !EVM_CHAINS[chain]) { console.log(`${mint}: ${chain} isn't supported yet`); continue; }
  const label = row.label === "rug" || row.label === "survivor" ? row.label : await autoLabel(mint, chain);
  if (!label) { console.log(`no label for ${mint}`); continue; }
  try {
    let token;
    if (chain === "solana") {
      const launch = await buildToken(key, mint, { asOf: Math.floor(Date.now() / 1000) });
      token = await buildToken(key, mint, { asOf: launch.launchTs + minutes * 60 });
    } else {
      // EVM replay isn't supported yet: this scans the coin as it is now
      token = await buildEvmToken({ chain, token: mint, env, fetchMarket: evmMarket });
    }
    const v = scan(token);
    results.push({
      mint, chain, label, replayed: chain === "solana",
      symbol: v.symbol, verdict: v.verdict, score: v.score,
      organic: v.organic.known ? `${v.organic.passed}/${v.organic.known}` : "",
      warnings: v.banners.map((b) => b.key || b.title),
      expected: row.expect || [], expectedNot: row.expectNot || [],
      missing: (row.expect || []).filter((k) => !v.banners.some((b) => b.key === k)),
      wrongly: (row.expectNot || []).filter((k) => v.banners.some((b) => b.key === k)),
      checks: Object.fromEntries(v.checks.filter((c) => c.risk != null).map((c) => [c.name, c.risk])),
      note: row.note || "",
    });
    console.log(`${label.padEnd(9)} ${v.verdict.padEnd(8)} ${String(v.score).padStart(3)}  ` +
      `${(v.symbol ? "$" + v.symbol : mint.slice(0, 8)).padEnd(12)} ${chain}${chain === "solana" ? ` @${minutes}min` : " (now)"}`);
    if (v.banners.length) console.log(`          ${v.banners.slice(0, 3).map((b) => b.title).join(" | ")}`);
    if (row.verify) console.log(`          ⚠ address unverified: check the symbol above is the coin you meant`);
    if (row.note) console.log(`          note: ${row.note.slice(0, 110)}`);
    const last = results[results.length - 1];
    if (last.missing.length) console.log(`          MISSED: expected ${last.missing.join(", ")}`);
    if (last.wrongly.length) console.log(`          FALSE ALARM: shouldn't have said ${last.wrongly.join(", ")}`);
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

const missed = results.filter((r) => r.missing.length);
const falseAlarms = results.filter((r) => r.wrongly.length);
if (missed.length || falseAlarms.length) {
  console.log("\nExpectations that didn't hold:");
  for (const r of missed) console.log(`  ${r.symbol || r.mint.slice(0, 8)}: missed ${r.missing.join(", ")}`);
  for (const r of falseAlarms) console.log(`  ${r.symbol || r.mint.slice(0, 8)}: false alarm ${r.wrongly.join(", ")}`);
} else if (results.some((r) => r.expected.length || r.expectedNot.length)) {
  console.log("\nEvery expectation held.");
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
