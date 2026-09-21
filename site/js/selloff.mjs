// A big drop on its own means nothing. What matters is who was selling.
// Thousands of different wallets taking profit is a sell-off. The dev, the
// launch wallets or one funded group doing it is a soft rug.
import { chartOf } from "./chart.mjs";

export const SELLOFF_SETTINGS = {
  minDrop: 0.25,          // smaller moves aren't worth explaining
  minSells: 6,            // need at least this many sells in the window to judge
  windowPadSec: 120,      // look slightly before the drop started
  insiderHeavy: 0.5,      // insiders behind this much of the selling = soft rug
  insiderSome: 0.25,
  broadSellers: 15,       // this many different sellers looks like a crowd
};

const sum = (a) => a.reduce((s, x) => s + x, 0);
const pct = (x) => `${Math.round(x * 100)}%`;

// Wallets that aren't ordinary buyers: the dev, anything it funded, the launch
// block buyers, and the biggest group sharing a funding source.
export function insiderSet(d, { fundingRoot, ignored, bundleSlots }) {
  const ign = ignored(d);
  const insiders = new Set([d.devWallet]);
  for (const t of d.trades)
    if (t.side === "buy" && t.slot <= d.launchSlot + bundleSlots && !ign.has(t.wallet)) insiders.add(t.wallet);
  for (const [wallet, funder] of Object.entries(d.funders || {}))
    if (funder === d.devWallet) insiders.add(wallet);

  const devRoot = fundingRoot(d.devWallet, d.funders || {});
  const roots = new Map();
  for (const w of new Set(d.trades.map((t) => t.wallet))) {
    if (ign.has(w)) continue;
    const root = fundingRoot(w, d.funders || {});
    if (root === w && !(d.funders || {})[w]) continue;
    if (!roots.has(root)) roots.set(root, new Set());
    roots.get(root).add(w);
  }
  for (const [root, members] of roots)
    if (members.size >= 3 && (root === devRoot || members.size >= 4)) for (const w of members) insiders.add(w);
  return insiders;
}

export function checkSelloff(d, newResult, { CRITICAL, HIGH, WATCH }, helpers) {
  const r = newResult("Sell-off");
  const a = chartOf(d);
  const drop = a ? Math.max(a.dropNow, a.dropFromPeak) : 0;
  if (!a || drop < SELLOFF_SETTINGS.minDrop) {
    r.risk = 0;
    r.lines.push(a ? "No big drop to explain" : "No chart to read the drop from");
    return r;
  }

  const minutes = Math.max(a.dumpMinutes, a.minutesSincePeak, 5);
  const from = d.nowTs - minutes * 60 - SELLOFF_SETTINGS.windowPadSec;
  const ign = helpers.ignored(d);
  const sells = d.trades.filter((t) => t.side === "sell" && t.ts >= from && !ign.has(t.wallet));
  r.lines.push(`Price is down ${pct(drop)} over about ${minutes} minutes`);

  if (sells.length < SELLOFF_SETTINGS.minSells) {
    r.lines.push("Not enough sell data in that window to say who sold");
    return r;   // unknown rather than guessing
  }

  const insiders = insiderSet(d, helpers);
  const total = sum(sells.map((t) => t.solAmount)) || sells.length;
  const size = (t) => t.solAmount || 1;
  const insiderVolume = sum(sells.filter((t) => insiders.has(t.wallet)).map(size));
  const insiderShare = total ? insiderVolume / total : 0;
  const sellers = new Set(sells.map((t) => t.wallet));
  const insiderSellers = [...sellers].filter((w) => insiders.has(w));
  const devSold = sells.some((t) => t.wallet === d.devWallet);

  r.lines.push(`${sellers.size} different wallets sold into it`);
  r.lines.push(`Launch wallets and linked wallets were ${pct(insiderShare)} of that selling`);
  if (devSold) r.lines.push("The dev's own wallet sold during the drop");
  if (a.recovered) r.lines.push(`The price recovered to ${pct(a.recoveredShare)} of its high after the dip`);

  if (insiderShare >= SELLOFF_SETTINGS.insiderHeavy && insiderSellers.length >= 2) {
    r.risk = 1;
    r.alert = true;
    r.banner(CRITICAL, "Soft rug: insiders sold the top",
      `Most of the selling in this drop (${pct(insiderShare)}) came from the launch wallets, the dev, or wallets ` +
      "funded from the same place. That's the team cashing out into buyers, not the market changing its mind.",
      "soft-rug");
    return r;
  }
  if (insiderShare >= SELLOFF_SETTINGS.insiderSome || devSold) {
    r.risk = 0.75;
    r.banner(HIGH, "Insiders joined the selling",
      `${devSold ? "The dev" : "Launch wallets"} sold during this drop, ${pct(insiderShare)} of the volume. ` +
      "Not the whole story yet, but they're getting out while people buy.", "insiders-selling");
    return r;
  }
  if (sellers.size >= SELLOFF_SETTINGS.broadSellers) {
    r.risk = a.recovered ? 0.1 : 0.3;
    r.banner(WATCH, a.recovered ? "Normal sell-off, already recovering" : "Looks like a normal sell-off",
      `${sellers.size} different wallets took profit and no launch wallet led it. ` +
      (a.recovered ? "The price has come back since." : "Coins often keep falling after this, but it isn't a rug."),
      "selloff");
    return r;
  }
  r.risk = 0.55;
  r.banner(WATCH, "A few wallets did the selling",
    `Only ${sellers.size} wallets sold into this drop, so one holder can move this price a lot.`, "thin-selling");
  return r;
}
