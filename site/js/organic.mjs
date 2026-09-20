// Positive evidence that a coin's activity is real. Lynx only says
// "Looks organic" when enough of these are true and nothing bad was found.

import { analyzePosts } from "./social.mjs";

const DAY = 86_400;
const sum = (a) => a.reduce((s, x) => s + x, 0);

export const ORGANIC_SETTINGS = {
  minKnown: 6,       // need at least this many signals with data
  minPassed: 6,      // and at least this many passing
  minRatio: 0.75,    // and this share of the known ones passing
};

function signal(label, ok, detail) {
  return { label, ok, detail };
}

export function organicSignals(d, byName) {
  const out = [];
  const m = d.market || {};
  const ign = new Set(d.exclude || []);

  // 1. chart with natural dips
  const chart = byName.Chart?.metrics;
  out.push(signal("Chart has natural dips and recoveries",
    chart ? !chart.staircase && !chart.cycles && chart.dropNow < 0.3 && chart.dipsRecovered >= 2 : null,
    chart
      ? (chart.cycles
        ? `${chart.cycles} pump-and-dump cycles`
        : chart.staircase
          ? "one straight-line pump, no dips"
          : `${chart.dipsRecovered} recovered dips, ${Math.round(chart.green * 100)}% green candles`)
      : ""));

  // 2. people both buy and sell
  const buys = m.buysH1, sells = m.sellsH1;
  const sideOk = buys != null && sells != null && buys + sells >= 30
    ? sells / (buys + sells) >= 0.25 && sells / (buys + sells) <= 0.65 : null;
  out.push(signal("People are both buying and selling", sideOk,
    sideOk === null ? "" : `${buys.toLocaleString("en-US")} buys, ${sells.toLocaleString("en-US")} sells in the last hour`));

  // 3. normal trade sizes
  const avg = m.txnsH1 >= 30 && m.volumeH1Usd != null ? m.volumeH1Usd / m.txnsH1 : null;
  out.push(signal("Trades are normal sizes", avg === null ? null : avg >= 15 && avg <= 5000,
    avg === null ? "" : `about $${Math.round(avg).toLocaleString("en-US")} per trade`));

  // 4. traders pay priority fees
  const known = d.trades.filter((t) => t.feeSol != null && t.solAmount > 0);
  let feeOk = null, cheapShare = 0;
  if (known.length >= 20) {
    const total = sum(known.map((t) => t.solAmount));
    cheapShare = total ? sum(known.filter((t) => t.feeSol <= 0.00001).map((t) => t.solAmount)) / total : 0;
    feeOk = cheapShare < 0.3;
  }
  out.push(signal("Traders pay to get in fast (priority fees)", feeOk,
    feeOk === null ? "" : `${Math.round((1 - cheapShare) * 100)}% of volume paid priority fees`));

  // 5. many different traders
  const later = d.trades.filter((t) => t.slot > d.launchSlot + 1);
  let uniqueOk = null, ratio = 0;
  if (later.length >= 30) {
    ratio = new Set(later.map((t) => t.wallet)).size / later.length;
    uniqueOk = ratio >= 0.4 && byName["Real volume"]?.risk !== null && (byName["Real volume"]?.risk ?? 1) < 0.2;
  }
  out.push(signal("Lots of different real traders", uniqueOk,
    uniqueOk === null ? "" : `${Math.round(ratio * 100)}% of trades came from different wallets`));

  // 6. healthy holder spread
  const holders = d.holders.filter((h) => !ign.has(h.wallet));
  let spreadOk = null, top10 = 0, top1 = 0;
  if (holders.length >= 5) {
    top10 = sum(holders.slice(0, 10).map((h) => h.amount)) / d.totalSupply;
    top1 = holders[0].amount / d.totalSupply;
    const young = d.nowTs && d.launchTs && d.nowTs - d.launchTs < DAY;
    spreadOk = top10 >= 0.05 && top10 <= 0.35 && top1 < (young ? 0.08 : 0.1) &&
      !(byName.Holdings?.banners || []).length;
  }
  out.push(signal("Holders are spread in a normal way", spreadOk,
    spreadOk === null ? "" : `top 10 hold ${Math.round(top10 * 100)}%, biggest wallet ${Math.round(top1 * 100)}%`));

  // 7. clean launch
  const bundles = byName.Bundles;
  out.push(signal("No launch bundle still in play",
    bundles?.risk == null ? null : bundles.risk < 0.25 && !bundles.banners.some((b) => b.severity !== "watch"), ""));

  // 8. market cap backed by real money
  let backedOk = null;
  if (m.marketCapUsd && m.volumeH24Usd != null && m.liquidityUsd != null) {
    const created = m.pairCreatedTs || d.launchTs;
    const old = d.nowTs && created && d.nowTs - created > 3 * DAY;
    backedOk = m.liquidityUsd / m.marketCapUsd >= 0.05 &&
      (old || m.volumeH24Usd / m.marketCapUsd >= 0.2);
  }
  out.push(signal("Market cap is backed by real trading", backedOk, ""));

  // 9. real socials
  const s = d.social;
  let socialOk = null;
  if (s) {
    const xAge = s.xAccount?.createdTs && d.nowTs ? (d.nowTs - s.xAccount.createdTs) / DAY : null;
    const siteAge = s.website?.registeredTs && d.nowTs ? (d.nowTs - s.website.registeredTs) / DAY : null;
    socialOk = !(byName.Socials?.banners || []).some((b) => b.severity !== "watch") && (
      (xAge !== null && xAge >= 30) ||
      (siteAge !== null && siteAge >= 7 && s.website?.mentionsMint) ||
      (s.telegram?.members ?? 0) >= 300);
  }
  out.push(signal("Socials look real and established", socialOk, ""));

  // 10. a big independent buyer who is still holding
  const copy = byName["Copy trading"];
  const conviction = copy?.metrics?.conviction === true;
  const leaderKnown = copy?.risk != null;
  out.push(signal("A big buyer bought in and is holding",
    leaderKnown ? conviction : null,
    conviction ? `one wallet holds ${Math.round((copy.metrics.holds || 0) * 100)}% and hasn't sold` : ""));

  // 11. organic chatter
  let chatterOk = null;
  if (s?.posts && s.posts.length >= 8) {
    const a = analyzePosts(d);
    chatterOk = a.farmedShare < 0.3 && a.copyPasteAuthors < 3;
  }
  out.push(signal("People talking about it look real", chatterOk, ""));

  const knownSignals = out.filter((x) => x.ok !== null);
  const passed = knownSignals.filter((x) => x.ok).length;
  const chartOk = out[0].ok === true;   // never call a coin organic without reading its chart
  return {
    signals: out,
    passed,
    known: knownSignals.length,
    looksOrganic:
      chartOk &&
      knownSignals.length >= ORGANIC_SETTINGS.minKnown &&
      passed >= ORGANIC_SETTINGS.minPassed &&
      passed / knownSignals.length >= ORGANIC_SETTINGS.minRatio,
  };
}
