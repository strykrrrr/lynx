// Lynx scoring engine. Runs in the browser (practice coins) and in the
// Netlify function (live scans). Same logic as the Python version.
//
// Token data shape (plain object):
// { mint, chain, name, symbol, totalSupply, devWallet, launchSlot, launchTs, nowTs,
//   mintAuthority, freezeAuthority,
//   trades:    [{ sig, wallet, ts, slot, side:"buy"|"sell", tokenAmount, solAmount, feeSol }],
//   transfers: [{ sig, ts, slot, src, dst, amount }],
//   holders:   [{ wallet, amount }]            // largest first
//   funders:   { wallet: funder }              // exchanges left out
//   fundedAt:  { wallet: unix seconds }        // when the wallet first got SOL
//   balances:  { wallet: amount }              // live on-chain balances (dev, bundlers)
//   bundleFlows: { wallet: { sold, sentOut, recipients: [] } }  // what launch wallets did
//   pastLaunches: null | [{ mint, dead }]      // null = unknown
//   exclude:   [wallet]                        // pools, bonding curves
//   social:    see social.mjs (optional)
//   candles:   [{ t, o, h, l, c, v }] 1-minute, oldest first (optional, see chart.mjs)
//   launch:    { stage: "curve"|"pool"|null, venue, lpLockedPct }   (optional)
//   rugcheck:  { score, risks: [{ name, level, description }], rugged, holders, incomplete } (optional)
//   market:    null | { listed, liquidityUsd, marketCapUsd, volumeH1Usd, volumeH24Usd,
//                       txnsH1, txnsH24, pairCreatedTs, dex } }

import { checkChatter, checkSocials, detectNarrative } from "./social.mjs";
import { checkChart } from "./chart.mjs";
import { organicSignals } from "./organic.mjs";

export const CRITICAL = "critical";
export const HIGH = "high";
export const WATCH = "watch";
const SEVERITY_ORDER = { critical: 0, high: 1, watch: 2 };

// ---- SETTINGS (tune these on real coins) -----------------------------------
export const SETTINGS = {
  bundleSlots: 1,            // buys within launchSlot + this count as "first blocks"
  sellWindowSec: 10,         // sells in the same window count as "together"
  minSharedWindows: 3,       // wallets must sell together at least this often
  minClusterSize: 3,
  maxWalletsPerWindow: 60,   // skip market-wide dump windows
  flipSeconds: 300,          // buy -> sell within 5 min counts as a flip
  topHolders: 20,
  minFeeSol: 0.00001,        // at or below this = no priority fee
  newCoinSec: 3600,          // younger than this = brand new
  freshWalletSec: 86_400,    // funded this soon before launch = fresh wallet
  microTradeSol: 0.02,       // trades smaller than this are "bot-sized"
  microTradeUsd: 10,         // average trade under this with lots of trades = fake activity
  youngCoinSec: 3 * 86_400,  // "young" for market cap backing and holder spread checks
  tooEarlySec: 30 * 60,      // no green verdicts before this age unless the chart was read
  whaleYoungSec: 86_400,     // stricter biggest-wallet rule for coins younger than this
  whaleYoungShare: 0.08,     // one wallet this big on a young coin gets a warning
  minLockedPct: 50,          // after graduating, less locked/burned liquidity than this is a warning
};
const BURN_ADDRESSES = ["1nc1nerator11111111111111111111111111111111"];

export const WEIGHTS = {
  "Dev history": 10, "Dev behavior": 10,             // Dev 20
  "Bundles": 10,                                     // Launch 10
  "Linked holders": 8, "Holdings": 7,                // Holders 15
  "Real volume": 5, "Trade sizes": 5, "Fees paid": 3, "Activity": 2,   // Trading 15
  "Market cap backing": 5,                           // Market 5
  "Chart": 8,                                        // Chart 8
  "Coordinated selling": 15,                         // Patterns 15
  "Liquidity": 7, "Liquidity lock": 5,               // Liquidity 12
  "Second opinion": 0,                               // shown, not scored
  "Socials": 6, "Chatter": 4,                        // Socials 10
  "Authorities": 0,                                  // warnings only
};
const BEHAVIOR_CHECKS = ["Real volume", "Coordinated selling"];

export const DISCLAIMER =
  "Risk signals only, not financial advice. A coin can pass every check and still rug.";

// ---- helpers ---------------------------------------------------------------
const clamp = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));
const sum = (a) => a.reduce((s, x) => s + x, 0);
const mean = (a) => sum(a) / a.length;
const pstdev = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))); };
const cv = (a) => { if (a.length < 2) return null; const m = mean(a); return m ? pstdev(a) / m : null; };
const median = (a) => {
  const s = [...a].sort((x, y) => x - y), n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
};
const pct = (x) => `${Math.round(x * 100)}%`;
const plural = (n, word) => `${n} ${n === 1 ? word : word + "s"}`;
export const usd = (x) =>
  x >= 1e6 ? `$${(x / 1e6).toFixed(1)}M` : x >= 1e3 ? `$${(x / 1e3).toFixed(1)}K` : `$${Math.round(x)}`;

const ignored = (d) => new Set([...(d.exclude || []), ...BURN_ADDRESSES]);

// Live balance if the adapter fetched it, otherwise rebuilt from trades.
// (Rebuilt balances can be off when only part of the history was read.)
function heldBy(d, rebuilt, wallet) {
  if (d.balances && wallet in d.balances) return d.balances[wallet];
  return rebuilt.get(wallet) || 0;
}

function newResult(name) {
  return {
    name, risk: null, lines: [], banners: [], alert: false,
    banner(severity, title, meaning, key = "") { this.banners.push({ severity, title, meaning, key }); },
  };
}

export function currentBalances(d) {
  const events = [
    ...d.trades.map((e) => ({ e, kind: 0 })),
    ...d.transfers.map((e) => ({ e, kind: 1 })),
  ].sort((a, b) => a.e.slot - b.e.slot || a.e.ts - b.e.ts || a.kind - b.kind);
  const bal = new Map();
  const get = (w) => bal.get(w) || 0;
  const sellFraction = new Map();
  for (const { e, kind } of events) {
    if (kind === 0) {
      if (e.side === "buy") bal.set(e.wallet, get(e.wallet) + e.tokenAmount);
      else {
        const before = get(e.wallet);
        sellFraction.set(e.sig, before > 0 ? clamp(e.tokenAmount / before) : null);
        bal.set(e.wallet, Math.max(0, before - e.tokenAmount));
      }
    } else {
      bal.set(e.src, Math.max(0, get(e.src) - e.amount));
      bal.set(e.dst, get(e.dst) + e.amount);
    }
  }
  return { bal, sellFraction };
}

class UnionFind {
  constructor() { this.parent = new Map(); }
  find(x) {
    if (!this.parent.has(x)) this.parent.set(x, x);
    while (this.parent.get(x) !== x) {
      this.parent.set(x, this.parent.get(this.parent.get(x)));
      x = this.parent.get(x);
    }
    return x;
  }
  union(a, b) { this.parent.set(this.find(a), this.find(b)); }
  groups(items, minSize = 2) {
    const out = new Map();
    for (const i of items) {
      const r = this.find(i);
      if (!out.has(r)) out.set(r, new Set());
      out.get(r).add(i);
    }
    return [...out.values()].filter((g) => g.size >= minSize);
  }
}

function groupByFunder(wallets, funders) {
  const uf = new UnionFind();
  for (const w of wallets) {
    const f = funders[w];
    if (f) {
      uf.union(w, "funder:" + f);
      if (wallets.has(f)) uf.union(w, f);
    }
  }
  return uf.groups(wallets);
}

// ============================================================================
// CONTRACT
// ============================================================================
function checkAuthorities(d) {
  const r = newResult("Authorities");
  if (d.freezeAuthority)
    r.banner(CRITICAL, "Freeze authority is on",
      "The dev can freeze your wallet so you can't sell.", "freeze-authority");
  if (d.mintAuthority)
    r.banner(CRITICAL, "Mint authority is on",
      "The dev can print unlimited tokens and dump them on you.", "mint-authority");
  if (!r.banners.length) r.lines.push("Mint and freeze authority revoked");
  r.risk = r.banners.length ? 1 : 0;
  return r;
}

// ============================================================================
// DEV
// ============================================================================
function checkDevHistory(d) {
  const r = newResult("Dev history");
  if (d.pastLaunches == null) { r.lines.push("Dev history unavailable"); return r; }
  const past = d.pastLaunches.filter((p) => p.mint !== d.mint);
  const n = past.length, dead = past.filter((p) => p.dead).length;
  if (n === 0) {
    r.risk = 0.3;
    r.lines.push("Dev has no previous launches (fresh wallet)");
    return r;
  }
  const ratio = dead / n;
  r.risk = clamp(n >= 3 ? ratio : ratio * 0.6);
  if (n >= 10) r.risk = clamp(r.risk + 0.15);
  r.lines.push(`Dev has ${n} past launch${n === 1 ? "" : "es"}, ${dead} dead`);
  if (n >= 3 && ratio >= 0.7)
    r.banner(HIGH, "Dev has a history of dead coins",
      `This dev launched ${n} coins before and ${dead} died.`, "serial-dev");
  return r;
}

// Selling their own bag is normal and even means the dev can't dump on you
// later. What matters is how much the dev still controls, and whether they're
// hiding tokens in other wallets.
function checkDevBehavior(d) {
  const r = newResult("Dev behavior");
  const dev = d.devWallet;
  const ign = ignored(d);
  const { bal } = currentBalances(d);
  const bought = sum(d.trades.filter((t) => t.wallet === dev && t.side === "buy").map((t) => t.tokenAmount));
  const sold = sum(d.trades.filter((t) => t.wallet === dev && t.side === "sell").map((t) => t.tokenAmount));
  const received = sum(d.transfers.filter((t) => t.dst === dev).map((t) => t.amount));
  const start = bought + received;
  const traders = new Set(d.trades.map((t) => t.wallet));
  const fresh = d.transfers.filter((t) => t.src === dev && !traders.has(t.dst));
  const moved = sum(fresh.map((t) => t.amount));

  const devNow = heldBy(d, bal, dev) / d.totalSupply;
  const devFunded = d.holders.filter((h) => d.funders[h.wallet] === dev && !ign.has(h.wallet));
  const hidden = sum(devFunded.map((h) => h.amount)) / d.totalSupply;
  const movedPct = start > 0 ? clamp(moved / start) : 0;

  r.risk = clamp(devNow / 0.15 * 0.7 + movedPct + hidden * 4);

  if (start <= 0) r.lines.push("Dev didn't buy at launch");
  else {
    const soldPct = clamp(sold / start);
    r.lines.push(soldPct >= 0.95
      ? "Dev has sold their whole bag, so they can't dump on you anymore"
      : `Dev sold ${pct(soldPct)} of their bag`);
  }
  r.lines.push(`Dev wallet holds ${pct(devNow)} of supply now`);

  if (devNow >= 0.1)
    r.banner(HIGH, "Dev still holds a big bag",
      `The creator holds ${pct(devNow)} of the supply and could sell at any time.`, "dev-bag");
  if (fresh.length) {
    r.alert = true;
    r.lines.push(`Dev sent ${pct(movedPct)} of their tokens to ${plural(new Set(fresh.map((t) => t.dst)).size, "fresh wallet")}`);
    r.banner(HIGH, "Dev moved tokens to new wallets",
      "This is often done to sell without it showing as the dev.", "dev-hiding");
  }
  if (devFunded.length) {
    r.lines.push(`Wallets funded by the dev hold ${pct(hidden)} of supply`);
    if (hidden >= 0.05) {
      r.alert = true;
      r.banner(HIGH, "Dev controls hidden wallets",
        `Wallets funded by the dev hold ${pct(hidden)} of the supply.`, "hidden-wallets");
    }
  }
  return r;
}

// ============================================================================
// LAUNCH
// ============================================================================
// A bundle is only dangerous while the bundlers still hold. If they already
// sold, the damage is done and the chart has absorbed it.
function checkBundles(d) {
  const r = newResult("Bundles");
  if (!d.trades.length) return r;
  const early = d.trades.filter((t) =>
    t.side === "buy" && t.wallet !== d.devWallet && t.slot <= d.launchSlot + SETTINGS.bundleSlots);
  const wallets = new Set(early.map((t) => t.wallet));
  if (!wallets.size) {
    r.risk = 0;
    r.lines.push("No other wallets bought in the first blocks");
    return r;
  }
  const { bal } = currentBalances(d);
  const boughtShare = sum(early.map((t) => t.tokenAmount)) / d.totalSupply;
  const stillHeld = sum([...wallets].map((w) => heldBy(d, bal, w))) / d.totalSupply;
  const sameBlock = new Set(early.filter((t) => t.slot === d.launchSlot).map((t) => t.wallet));
  const linkedN = sum(groupByFunder(wallets, d.funders).map((g) => g.size));
  const devLinked = [...wallets].filter((w) => d.funders[w] === d.devWallet);
  const fundedAt = d.fundedAt || {};
  const fresh = [...wallets].filter((w) => {
    const ts = fundedAt[w];
    return ts != null && ts <= d.launchTs && d.launchTs - ts <= SETTINGS.freshWalletSec;
  });
  const coordinated = linkedN >= 3 || devLinked.length > 0 || fresh.length >= 3;

  // Tokens the bundlers sent to other wallets instead of selling: still controlled by them.
  const flows = d.bundleFlows || {};
  const sentFromHistory = sum(d.transfers.filter((t) => wallets.has(t.src) && !wallets.has(t.dst)).map((t) => t.amount));
  const sentFromFlows = sum([...wallets].map((w) => flows[w]?.sentOut || 0));
  const sentOut = Math.max(sentFromHistory, sentFromFlows) / d.totalSupply;
  const recipients = new Set([
    ...d.transfers.filter((t) => wallets.has(t.src) && !wallets.has(t.dst)).map((t) => t.dst),
    ...[...wallets].flatMap((w) => flows[w]?.recipients || []),
  ]);

  r.risk = clamp(stillHeld / 0.2 + sentOut / 0.15 + (coordinated ? 0.15 : 0) + boughtShare * 0.3);

  r.lines.push(`${pct(boughtShare)} of supply bought by ${plural(wallets.size, "wallet")} in the first blocks`);
  if (sameBlock.size) r.lines.push(`${plural(sameBlock.size, "wallet")} bought in the same block the coin was created`);
  if (linkedN) r.lines.push(`${linkedN} of them are linked by funding`);
  if (devLinked.length) r.lines.push(`${plural(devLinked.length, "wallet")} funded by the dev`);
  if (fresh.length) r.lines.push(`${plural(fresh.length, "wallet")} got their first SOL less than a day before launch`);
  r.lines.push(`Those wallets still hold ${pct(stillHeld)} of supply`);
  if (sentOut > 0)
    r.lines.push(`They sent ${pct(sentOut)} of supply to ${plural(recipients.size, "other wallet")} instead of selling`);

  const who = coordinated ? "Linked wallets" : "Wallets";
  if (sentOut >= 0.1) {
    r.alert = true;
    r.banner(CRITICAL, "Launch bundle was split into other wallets",
      `Wallets that bought in the first seconds passed ${pct(sentOut)} of the supply to ` +
      `${plural(recipients.size, "other wallet")} instead of selling. They likely still control it.`, "bundle-split");
    return r;
  }
  if (sentOut >= 0.03)
    r.banner(HIGH, "Bundlers moved tokens to other wallets",
      `${pct(sentOut)} of the supply went from launch wallets to other wallets instead of being sold.`, "bundle-split");
  if (stillHeld >= 0.15) {
    r.alert = true;
    r.banner(CRITICAL, "Bundlers still hold a big bag",
      `${who} that bought in the first seconds still hold ${pct(stillHeld)}. They can dump at any time.`, "bundles");
  } else if (stillHeld >= 0.05) {
    r.banner(HIGH, "Bundled launch",
      `${who} bought ${pct(boughtShare)} in the first seconds and still hold ${pct(stillHeld)}.`, "bundles");
  } else if (boughtShare >= 0.15) {
    r.banner(WATCH, "Bundlers have mostly sold",
      `${pct(boughtShare)} was bought in the first seconds, but those wallets now hold only ${pct(stillHeld)}.`, "bundles");
  }
  return r;
}

// ============================================================================
// HOLDERS
// ============================================================================
function checkLinkedHolders(d) {
  const r = newResult("Linked holders");
  const ign = ignored(d);
  const top = d.holders.filter((h) => !ign.has(h.wallet)).slice(0, SETTINGS.topHolders);
  if (!top.length) return r;
  const amounts = new Map(top.map((h) => [h.wallet, h.amount]));
  const groups = groupByFunder(new Set(amounts.keys()), d.funders);
  if (!groups.length) {
    r.risk = 0;
    r.lines.push(`Top ${top.length} holders: no shared funding found`);
    return r;
  }
  const held = (g) => sum([...g].map((w) => amounts.get(w)));
  const biggest = groups.reduce((a, b) => (held(b) > held(a) ? b : a));
  const share = held(biggest) / d.totalSupply;
  r.risk = clamp((share - 0.05) / 0.25);
  r.lines.push(`${biggest.size} of the top ${top.length} holders were funded from one source (${pct(share)} of supply)`);
  if (share >= 0.15)
    r.banner(HIGH, "One group holds a big chunk",
      `${biggest.size} wallets funded from the same place hold ${pct(share)}.`, "clusters");
  return r;
}

function checkHoldings(d) {
  const r = newResult("Holdings");
  const ign = ignored(d);
  const top = d.holders.filter((h) => !ign.has(h.wallet));
  if (!top.length) return r;
  const top1 = top[0].amount / d.totalSupply;
  const top10 = sum(top.slice(0, 10).map((h) => h.amount)) / d.totalSupply;
  const poolShare = sum(d.holders.filter((h) => ign.has(h.wallet)).map((h) => h.amount)) / d.totalSupply;
  r.risk = clamp(Math.max((top10 - 0.2) / 0.4, (top1 - 0.05) / 0.2));
  r.lines.push(`Top 10 holders own ${pct(top10)}, the biggest wallet owns ${pct(top1)}`);
  if (poolShare > 0) r.lines.push(`The pool holds ${pct(poolShare)} of supply`);

  const age = d.nowTs && d.launchTs ? d.nowTs - d.launchTs : null;
  const young = age !== null && age < SETTINGS.youngCoinSec;
  // Real young coins always have some big early holders. Almost none, with the
  // supply outside the pool, means it was split across many wallets.
  if (young && top10 < 0.03 && poolShare < 0.5) {
    r.risk = Math.max(r.risk, 0.8);
    r.banner(HIGH, "Holders look farmed",
      `The top 10 wallets hold only ${pct(top10)} of a brand-new coin. The supply looks split across ` +
      "many small wallets to fake a big community.", "farmed-holders");
  } else if (top1 >= 0.2 || (age !== null && age < SETTINGS.whaleYoungSec && top1 >= SETTINGS.whaleYoungShare)) {
    const whale = top[0].wallet;
    const early = new Set(d.trades
      .filter((t) => t.side === "buy" && t.slot <= d.launchSlot + SETTINGS.bundleSlots)
      .map((t) => t.wallet));
    const f = d.funders[whale];
    const bundleFunders = new Set([...early].map((w) => d.funders[w]).filter(Boolean));
    const ts = (d.fundedAt || {})[whale];
    const ties = [];
    if (whale === d.devWallet) ties.push("it's the dev's own wallet");
    else if (f && f === d.devWallet) ties.push("it was funded by the dev");
    if (early.has(whale)) ties.push("it bought in the launch block");
    else if (f && bundleFunders.has(f)) ties.push("it shares a funder with the launch wallets");
    if (ts != null && d.launchTs && Math.abs(d.launchTs - ts) < SETTINGS.freshWalletSec) ties.push("it got its first SOL around launch");
    r.lines.push(`Biggest wallet: ${whale.slice(0, 4)}…${whale.slice(-4)}` + (ties.length ? `, ${ties.join(", ")}` : ", no link to the dev or launch wallets found"));
    r.risk = Math.max(r.risk, ties.length ? 0.8 : 0.5);
    r.banner(ties.length || top1 >= 0.2 ? HIGH : WATCH, "One wallet holds a big share",
      `A single wallet holds ${pct(top1)}${ties.length ? `, and ${ties[0]}` : ""}. One sell could crash the price.`, "whale");
  }
  else if (top10 >= 0.5)
    r.banner(WATCH, "Supply is concentrated", `The top 10 wallets hold ${pct(top10)} of the supply.`, "whale");
  return r;
}

// ============================================================================
// TRADING
// ============================================================================
function checkRealVolume(d) {
  const r = newResult("Real volume");
  // launch-block buys are judged by the bundle check, not here
  const trades = d.trades.filter((t) => t.slot > d.launchSlot + SETTINGS.bundleSlots);
  if (trades.length < 10) { r.lines.push("Not enough trades to judge volume"); return r; }
  const byWallet = new Map();
  for (const t of trades) {
    if (!byWallet.has(t.wallet)) byWallet.set(t.wallet, []);
    byWallet.get(t.wallet).push(t);
  }
  const flagged = new Set();
  for (const [w, list] of byWallet) {
    const ts = [...list].sort((a, b) => a.ts - b.ts);
    const buys = ts.filter((t) => t.side === "buy");
    const sells = ts.filter((t) => t.side === "sell");
    let flips = 0;
    for (let i = 1; i < ts.length; i++)
      if (ts[i - 1].side === "buy" && ts[i].side === "sell" && ts[i].ts - ts[i - 1].ts <= SETTINGS.flipSeconds) flips++;
    const bought = sum(buys.map((t) => t.tokenAmount));
    const net = bought - sum(sells.map((t) => t.tokenAmount));
    const flat = buys.length >= 2 && sells.length >= 2 && bought > 0 && Math.abs(net) < 0.1 * bought;
    const sizes = ts.map((t) => t.solAmount).filter((x) => x > 0);
    const c = sizes.length >= 4 ? cv(sizes) : null;
    const robotic = c !== null && c < 0.05;
    if (flips >= 2 || flat || robotic) flagged.add(w);
  }
  // bots that use a fresh wallet for every tiny trade
  const microShare = trades.filter((t) => t.solAmount < SETTINGS.microTradeSol).length / trades.length;
  if (microShare >= 0.5)
    for (const [w, list] of byWallet)
      if (list.every((t) => t.solAmount < SETTINGS.microTradeSol)) flagged.add(w);

  // odd, non-round sizes repeated across several wallets (script signature)
  const buckets = new Map();
  for (const t of trades) {
    const amt = Math.round(t.solAmount * 1000) / 1000;
    if (amt > 0 && Math.abs(amt * 10 - Math.round(amt * 10)) > 1e-9) {
      if (!buckets.has(amt)) buckets.set(amt, []);
      buckets.get(amt).push(t.wallet);
    }
  }
  for (const ws of buckets.values())
    if (ws.length >= 8 && new Set(ws).size >= 3) ws.forEach((w) => flagged.add(w));

  // judge by both money and number of trades, and use the worse of the two
  const total = sum(trades.map((t) => t.solAmount));
  const fake = sum(trades.filter((t) => flagged.has(t.wallet)).map((t) => t.solAmount));
  const realByMoney = total ? 1 - fake / total : 1;
  const realByCount = 1 - trades.filter((t) => flagged.has(t.wallet)).length / trades.length;
  const real = Math.min(realByMoney, realByCount);
  r.risk = clamp((0.8 - real) / 0.6);
  r.lines.push(`About ${pct(real)} of trading looks real (${plural(flagged.size, "bot-like wallet")})`);
  if (real < 0.5)
    r.banner(HIGH, "Fake volume",
      `Only about ${pct(real)} of the trading looks real. The rest is bots.`, "fake-volume");
  return r;
}

// EXPERIMENTAL: lots of volume from trades paying the bare minimum fee
// points to scripted volume. Low weight until tested on real coins.
// Real traders race each other and pay priority fees. Most of the volume
// paying the bare minimum fee points to a script.
function checkFeesPaid(d) {
  const r = newResult("Fees paid");
  const known = d.trades.filter((t) => t.feeSol != null && t.solAmount > 0);
  if (known.length < 20) return r;
  const total = sum(known.map((t) => t.solAmount));
  const cheap = sum(known.filter((t) => t.feeSol <= SETTINGS.minFeeSol).map((t) => t.solAmount));
  const share = total ? cheap / total : 0;
  r.risk = clamp((share - 0.3) / 0.5);
  r.lines.push(`Median fee ${median(known.map((t) => t.feeSol)).toFixed(5)} SOL per trade, ` +
    `${pct(share)} of volume paid no priority fee`);
  if (share >= 0.7 && known.length >= 50)
    r.banner(HIGH, "Trading looks automated",
      `${pct(share)} of the volume paid the bare minimum network fee. People racing to buy don't do that; bots do.`,
      "bot-fees");
  return r;
}

// Thousands of trades worth a few dollars each = bots making the chart look busy.
function checkTradeSizes(d) {
  const r = newResult("Trade sizes");
  const m = d.market;
  let decided = false;
  if (m && m.txnsH1 >= 200 && m.volumeH1Usd != null) {
    decided = true;
    const avg = m.volumeH1Usd / m.txnsH1;
    r.lines.push(`Average trade in the last hour: ${usd(avg)} across ${m.txnsH1.toLocaleString("en-US")} trades`);
    if (avg < SETTINGS.microTradeUsd && m.txnsH1 >= 300) {
      r.risk = 0.9;
      r.banner(HIGH, "Fake activity: thousands of tiny trades",
        `${m.txnsH1.toLocaleString("en-US")} trades in an hour averaging ${usd(avg)} each. ` +
        "That's bots making the coin look busy, not real buyers.", "micro-trades");
    } else r.risk = avg < 25 ? 0.4 : 0;
  }
  const sized = d.trades.filter((t) => t.solAmount > 0);
  if (sized.length >= 50) {
    const micro = sized.filter((t) => t.solAmount < SETTINGS.microTradeSol).length / sized.length;
    r.lines.push(`${pct(micro)} of sampled trades were under ${SETTINGS.microTradeSol} SOL`);
    const risk = clamp((micro - 0.3) / 0.4);
    r.risk = Math.max(r.risk ?? 0, risk);
    if (micro >= 0.6 && !r.banners.length)
      r.banner(HIGH, "Fake activity: thousands of tiny trades",
        `${pct(micro)} of trades were bot-sized (under ${SETTINGS.microTradeSol} SOL).`, "micro-trades");
    decided = true;
  }
  if (!decided) r.lines.push("Not enough trades to judge trade sizes");
  return r;
}

// A young coin with a big market cap but little money actually traded.
function checkMarketCapBacking(d) {
  const r = newResult("Market cap backing");
  const m = d.market;
  if (!m || m.marketCapUsd == null || m.volumeH24Usd == null) return r;
  const created = m.pairCreatedTs || d.launchTs;
  const age = d.nowTs && created ? d.nowTs - created : null;
  const ratio = m.marketCapUsd ? m.volumeH24Usd / m.marketCapUsd : 0;
  r.lines.push(`Traded ${usd(m.volumeH24Usd)} against a ${usd(m.marketCapUsd)} market cap (${pct(ratio)})`);
  if (age !== null && age < SETTINGS.youngCoinSec && m.marketCapUsd >= 300_000 && ratio < 0.1) {
    r.risk = 0.8;
    r.banner(HIGH, "Market cap isn't backed by real money",
      `This coin shows a ${usd(m.marketCapUsd)} market cap, but only ${usd(m.volumeH24Usd)} has been traded. ` +
      "The price can collapse the moment anyone sells.", "unbacked-mcap");
  } else r.risk = 0;
  return r;
}

function checkActivity(d) {
  const r = newResult("Activity");
  const m = d.market;
  const created = (m && m.pairCreatedTs) || d.launchTs;
  const age = d.nowTs && created ? d.nowTs - created : null;
  if (age !== null && age < SETTINGS.newCoinSec)
    r.banner(WATCH, "Brand new coin",
      `It's ${Math.max(1, Math.floor(age / 60))} minutes old. Most coins die in their first hours.`, "new-coin");
  if (!m || m.txnsH1 == null) return r;
  if (m.buysH1 != null && m.sellsH1 != null && m.buysH1 + m.sellsH1 >= 200) {
    const sellShare = m.sellsH1 / (m.buysH1 + m.sellsH1);
    r.lines.push(`Last hour: ${m.buysH1.toLocaleString("en-US")} buys and ${m.sellsH1.toLocaleString("en-US")} sells`);
    if (sellShare < 0.12)
      r.banner(WATCH, "Hardly anyone is selling",
        `Only ${pct(sellShare)} of trades in the last hour were sells. Either buys are bots, or selling is hard.`,
        "one-sided");
  }
  r.lines.push(`Last hour: ${m.txnsH1.toLocaleString("en-US")} trade${m.txnsH1 === 1 ? "" : "s"}, ${usd(m.volumeH1Usd || 0)} volume`);
  if ((age === null || age >= SETTINGS.newCoinSec) && m.txnsH1 < 5) {
    r.risk = 0.7;
    r.banner(WATCH, "Almost no trading", "You might not find a buyer when you want to sell.", "dead-coin");
  } else r.risk = 0;
  return r;
}

// ============================================================================
// PATTERNS
// ============================================================================
function checkCoordinatedSelling(d) {
  const r = newResult("Coordinated selling");
  const ign = ignored(d);
  const sells = d.trades.filter((t) => t.side === "sell" && !ign.has(t.wallet));
  if (sells.length < 10) { r.lines.push("Not enough sells to judge"); return r; }
  const { bal, sellFraction } = currentBalances(d);

  const windows = new Map();
  for (const t of sells) {
    const k = Math.floor(t.ts / SETTINGS.sellWindowSec);
    if (!windows.has(k)) windows.set(k, new Set());
    windows.get(k).add(t.wallet);
  }
  const pairCount = new Map();
  for (const ws of windows.values()) {
    if (ws.size < 2 || ws.size > SETTINGS.maxWalletsPerWindow) continue;
    const list = [...ws].sort();
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length; j++) {
        const key = list[i] + "|" + list[j];
        pairCount.set(key, (pairCount.get(key) || 0) + 1);
      }
  }
  const uf = new UnionFind();
  for (const [key, n] of pairCount)
    if (n >= SETTINGS.minSharedWindows) { const [a, b] = key.split("|"); uf.union(a, b); }
  const clusters = uf.groups([...uf.parent.keys()], SETTINGS.minClusterSize);
  if (!clusters.length) { r.risk = 0; r.lines.push("No coordinated selling detected"); return r; }

  const held = (c) => sum([...c].map((w) => heldBy(d, bal, w))) / d.totalSupply;
  const worst = clusters.reduce((a, b) =>
    held(b) > held(a) || (held(b) === held(a) && b.size > a.size) ? b : a);
  const shareLeft = held(worst);

  const syncWindows = [...windows.entries()]
    .filter(([, ws]) => [...ws].filter((w) => worst.has(w)).length >= 2)
    .map(([k]) => k).sort((a, b) => a - b);
  const gaps = syncWindows.slice(1).map((k, i) => (k - syncWindows[i]) * SETTINGS.sellWindowSec);
  const gapCv = cv(gaps);
  const fracs = sells.filter((t) => worst.has(t.wallet))
    .map((t) => sellFraction.get(t.sig)).filter((x) => x != null);
  const fracCv = cv(fracs);
  const regular = gapCv !== null && gapCv < 0.35;
  const sameSize = fracCv !== null && fracCv < 0.35;

  r.risk = clamp(0.4 + shareLeft * 3 + (regular ? 0.15 : 0) + (sameSize ? 0.15 : 0));
  r.lines.push(`${worst.size} wallets sold in sync ${syncWindows.length} times`);
  if (regular && gaps.length) r.lines.push(`They sell about every ${(mean(gaps) / 60).toFixed(1)} minutes`);
  if (sameSize && fracs.length) r.lines.push(`Each sells about ${pct(mean(fracs))} of their bag per round`);
  r.lines.push(`The group still holds ${pct(shareLeft)} of supply`);
  if (shareLeft >= 0.1) {
    r.alert = true;
    r.banner(CRITICAL, "Slow rug in progress",
      `${worst.size} linked wallets keep selling together and still hold ${pct(shareLeft)}.`, "slow-rug");
  } else {
    r.banner(HIGH, "Wallets are selling together",
      `${worst.size} wallets keep selling at the same moments, like one person.`, "slow-rug");
  }
  return r;
}

// ============================================================================
// LIQUIDITY
// ============================================================================
function checkLiquidity(d) {
  const r = newResult("Liquidity");
  const m = d.market;
  if (!m) { r.lines.push("Market data unavailable"); return r; }
  if (m.listed === false) {
    r.risk = 0.6;
    r.lines.push("No trading pool found");
    r.banner(HIGH, "No market found",
      "We couldn't find a pool for this coin, so you may not be able to sell.", "no-liquidity");
    return r;
  }
  if (m.liquidityUsd == null) { r.lines.push("Liquidity unknown"); return r; }
  const liq = m.liquidityUsd;
  r.lines.push(`Liquidity ${usd(liq)}` + (m.marketCapUsd ? `, market cap ${usd(m.marketCapUsd)}` : ""));
  if (liq < 100) {
    r.risk = 1;
    if (d.trades.length >= 20)
      r.banner(CRITICAL, "Liquidity is gone", "The pool is empty, so there's nothing to sell into.", "liquidity-pull");
    else
      r.banner(CRITICAL, "No liquidity", "There's no money in the pool, so you can't sell.", "no-liquidity");
    return r;
  }
  let risk = 0;
  if (liq < 5000) {
    risk = 0.6;
    r.banner(WATCH, "Very low liquidity",
      `Only ${usd(liq)} in the pool. Even small sells will move the price a lot.`, "low-liquidity");
  }
  if (m.marketCapUsd) {
    const ratio = liq / m.marketCapUsd;
    r.lines.push(`Liquidity is ${pct(ratio)} of market cap`);
    if (ratio < 0.03) {
      risk = Math.max(risk, 0.7);
      r.banner(HIGH, "Market cap is mostly air",
        "Liquidity is tiny compared to market cap, so the price can't hold if people sell.", "thin-liquidity");
    }
  }
  r.risk = risk;
  return r;
}

// Coins still on a launchpad curve have no LP to lock yet. After they move to a
// normal pool, unlocked liquidity means someone can pull it.
function checkLiquidityLock(d) {
  const r = newResult("Liquidity lock");
  const l = d.launch;
  if (!l || !l.stage) { r.lines.push("Launch stage unknown"); return r; }
  const where = l.venue ? ` (${l.venue})` : "";
  if (l.stage === "curve") {
    r.risk = 0;
    r.lines.push(`Still on its launch curve${where}. The launchpad holds the liquidity, so there's nothing to lock yet.`);
    return r;
  }
  r.lines.push(`Trading in a normal pool${where}`);
  if (l.lpLockedPct == null) { r.lines.push("Locked or burned liquidity unknown"); r.risk = null; return r; }
  r.lines.push(`${Math.round(l.lpLockedPct)}% of the pool's liquidity is locked or burned`);
  if (l.lpLockedPct < SETTINGS.minLockedPct) {
    r.risk = 0.9;
    r.banner(HIGH, "Liquidity can be pulled",
      `Only ${Math.round(l.lpLockedPct)}% of the pool's liquidity is locked or burned. Whoever holds the rest can remove it.`,
      "unlocked-lp");
  } else r.risk = l.lpLockedPct < 90 ? 0.3 : 0;
  return r;
}

// RugCheck's view, shown next to Lynx's. Only a "rugged" mark changes the verdict.
function checkSecondOpinion(d) {
  const r = newResult("Second opinion");
  const rc = d.rugcheck;
  if (!rc) { r.lines.push("RugCheck report unavailable"); return r; }
  r.lines.push(`RugCheck score: ${rc.score ?? "?"} out of 100 (higher is riskier)`);
  for (const k of rc.risks || []) r.lines.push(`RugCheck: ${k.name}${k.level ? ` (${k.level})` : ""}`);
  if (rc.incomplete) r.lines.push("RugCheck's data for this coin looks incomplete (no holders or no creator), so its score may be off");
  if (rc.rugged)
    r.banner(CRITICAL, "RugCheck marks this coin as rugged",
      "Another scanner already recorded this coin as rugged.", "rugged");
  return r;
}

export const ALL_CHECKS = [
  checkAuthorities, checkDevHistory, checkDevBehavior, checkBundles,
  checkLinkedHolders, checkHoldings, checkRealVolume, checkTradeSizes, checkFeesPaid,
  checkActivity, checkMarketCapBacking, checkCoordinatedSelling, checkLiquidity,
  checkLiquidityLock, checkSecondOpinion,
];

// ============================================================================
// SCORE + VERDICT
// ============================================================================
export const VERDICTS = {
  avoid: "Avoid",
  risky: "Risky",
  organic: "Looks organic",
  clear: "No obvious red flags",
  unknown: "Not enough data yet",
};

export function scan(d) {
  const onchain = ALL_CHECKS.map((check) => check(d));
  const sev = { CRITICAL, HIGH, WATCH };
  const onchainBanners = onchain.flatMap((r) => r.banners);
  const results = [
    ...onchain,
    checkChart(d, newResult, sev),
    checkSocials(d, newResult, sev),
    checkChatter(d, newResult, sev, onchainBanners),
  ];
  const scored = results.filter((r) => r.risk !== null);
  const totalW = sum(scored.map((r) => WEIGHTS[r.name]));
  const raw = sum(scored.map((r) => WEIGHTS[r.name] * r.risk));
  let score = totalW ? (raw / totalW) * 100 : 0;
  const banners = results.flatMap((r) => r.banners)
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const critical = banners.some((b) => b.severity === CRITICAL);
  const highCount = banners.filter((b) => b.severity === HIGH).length;
  const coverage = totalW / sum(Object.values(WEIGHTS));

  let verdict;
  if (critical) { score = Math.max(score, 85); verdict = "avoid"; }
  else if (highCount >= 3) { score = Math.max(score, 70); verdict = "avoid"; }
  else if (coverage < 0.5) verdict = "unknown";
  else if (score >= 65) verdict = "avoid";
  else if (score >= 35 || highCount >= 1) { score = Math.max(score, 35); verdict = "risky"; }
  else if (results.some((r) => BEHAVIOR_CHECKS.includes(r.name) && r.risk === null)) verdict = "unknown";
  else verdict = "clear";

  const byName = Object.fromEntries(results.map((r) => [r.name, r]));
  const organic = organicSignals(d, byName);
  if (verdict === "clear" && organic.looksOrganic) verdict = "organic";
  const created = d.market?.pairCreatedTs || d.launchTs;
  const ageSec = d.nowTs && created ? d.nowTs - created : null;
  const tooEarly = ageSec !== null && ageSec < SETTINGS.tooEarlySec && byName.Chart?.risk == null;
  if (tooEarly && (verdict === "clear" || verdict === "organic")) verdict = "unknown";
  const chartMetrics = byName.Chart?.metrics;

  return {
    mint: d.mint,
    chain: d.chain || "solana",
    name: d.name || "",
    symbol: d.symbol || "",
    scannedAt: d.nowTs,
    score: Math.round(score),
    verdict,
    coverage: Math.round(coverage * 100) / 100,
    alert: results.some((r) => r.alert),
    banners,
    checks: results.map((r) => ({
      name: r.name,
      risk: r.risk === null ? null : Math.round(r.risk * 1000) / 1000,
      lines: r.lines,
    })),
    market: d.market || null,
    narrative: detectNarrative(d),
    organic,
    tooEarly,
    launch: d.launch || null,
    rugcheck: d.rugcheck || null,
    chart: chartMetrics ? { points: chartMetrics.points, peakIndex: chartMetrics.peakIndex, minutes: chartMetrics.minutes } : null,
    links: d.social?.links || null,
    disclaimer: DISCLAIMER,
  };
}
