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
import { candlesFromTrades, chartOf, checkChart } from "./chart.mjs";
import { checkSelloff, insiderSet } from "./selloff.mjs";
import { bubbleView, checkBubbles, checkNewWallets } from "./bubbles.mjs";
import { checkCopyTrading, copyView } from "./copytrade.mjs";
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
  "Linked holders": 4, "Insider cluster": 8, "Wallet clusters": 12, "Holdings": 7,
  "New wallets": 6,                                  // Holders 37
  "Real volume": 5, "Trade sizes": 5, "Fees paid": 3, "Activity": 2,   // Trading 15
  "Market cap backing": 5,                           // Market 5
  "Chart": 8, "Sell-off": 12,                        // Chart 20
  "Copy trading": 8,                                 // who the crowd is following
  "Coordinated selling": 15,                         // Patterns 15
  "Liquidity": 7, "Liquidity lock": 5, "Liquidity owner": 12,   // Liquidity 24
  "Organic signs": 10,                               // positive evidence, or its absence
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

export const ignored = (d) => new Set([...(d.exclude || []), ...BURN_ADDRESSES]);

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

const balanceCache = new WeakMap();

export function currentBalances(d) {
  const cached = balanceCache.get(d);
  if (cached) return cached;
  const result = computeBalances(d);
  if (d && typeof d === "object") balanceCache.set(d, result);
  return result;
}

function computeBalances(d) {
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

// Follow the money back a few hops: A funded B funded C means one operator.
export function fundingRoot(wallet, funders, maxHops = 3) {
  let cur = wallet;
  const seen = new Set([wallet]);
  for (let i = 0; i < maxHops; i++) {
    const next = funders[cur];
    if (!next || seen.has(next)) break;
    cur = next;
    seen.add(next);
  }
  return cur;
}

function groupByFunder(wallets, funders) {
  const uf = new UnionFind();
  for (const w of wallets) {
    const root = fundingRoot(w, funders);
    if (root !== w) {
      uf.union(w, "root:" + root);
      if (wallets.has(root)) uf.union(w, root);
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

// What the contract owner can still do to holders (EVM chains).
function checkContract(d) {
  const r = newResult("Contract");
  const c = d.contract;
  if (!c) return r;
  if (c.renounced) {
    r.risk = 0;
    r.lines.push("Ownership renounced, so the owner can't change the token anymore");
    return r;
  }
  const powers = [];
  if (c.canMint) powers.push("print new tokens");
  if (c.canBlacklist) powers.push("block wallets from selling");
  if (c.canPause) powers.push("pause all trading");
  if (c.canSetFees) powers.push("change fees and limits");
  r.lines.push(`Owner ${c.owner ? `${c.owner.slice(0, 6)}…${c.owner.slice(-4)} ` : ""}still controls the contract`);
  if (!powers.length) {
    r.risk = 0.35;
    r.lines.push("No dangerous powers found in the code, but ownership isn't renounced");
    return r;
  }
  r.lines.push(`Owner can: ${powers.join(", ")}`);
  r.risk = 1;
  const worst = c.canBlacklist || c.canPause;
  r.banner(CRITICAL, worst ? "The owner can stop you selling" : "The owner can print more tokens",
    `This contract's owner can ${powers.join(", ")}. Until ownership is given up, they can trap or dilute you at any time.`,
    "owner-powers");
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

  // a bundler tool buys the same amount from every wallet it controls
  const buySizes = [...wallets].map((w) => sum(early.filter((t) => t.wallet === w).map((t) => t.tokenAmount)));
  const sameSize = buySizes.length >= 4 && (cv(buySizes) ?? 1) < 0.12;
  if (sameSize) {
    r.lines.push("Those wallets bought near-identical amounts, the signature of a bundler tool");
    r.risk = clamp(r.risk + 0.2);
  }
  if (sentOut > 0)
    r.lines.push(`They sent ${pct(sentOut)} of supply to ${plural(recipients.size, "other wallet")} instead of selling`);

  const who = coordinated ? "Linked wallets" : "Wallets";

  // A bundle that already sold isn't harmless: it was sold into whoever bought.
  if (boughtShare >= 0.7 && sentOut < 0.1) {
    r.risk = 1;
    r.alert = true;
    r.banner(CRITICAL, "Almost the whole supply was bundled at launch",
      `${pct(boughtShare)} of the supply was taken by ${plural(wallets.size, "wallet")} in the first blocks` +
      (sameSize ? ", in near-identical amounts" : "") +
      `, and they still hold ${pct(stillHeld)}. Coins that launch this way are set up to sell into buyers.`,
      "bundles");
    return r;
  }
  if (boughtShare >= 0.4 && stillHeld < 0.05 && sentOut < 0.1) {
    r.risk = clamp(Math.max(r.risk, 0.85));
    r.banner(HIGH, "Bundled launch, already sold into buyers",
      `${pct(boughtShare)} of the supply was bought in the first seconds` +
      (sameSize ? " in near-identical amounts" : "") +
      " and has since been sold. Whoever bought after launch bought their exit.", "bundles");
    return r;
  }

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

// Every wallet Lynx has seen, grouped by who funded it. A group that both
// holds a lot and trades a lot is one person pretending to be a crowd.
function checkInsiderCluster(d) {
  const r = newResult("Insider cluster");
  const ign = ignored(d);
  const known = new Set([
    ...d.holders.map((h) => h.wallet),
    ...d.trades.map((t) => t.wallet),
  ].filter((w) => w && !ign.has(w)));
  if (known.size < 5 || !Object.keys(d.funders || {}).length) {
    r.lines.push("Not enough funding data to group wallets");
    return r;
  }
  const { bal } = currentBalances(d);
  const holderAmount = new Map(d.holders.map((h) => [h.wallet, h.amount]));
  const held = (w) => holderAmount.get(w) ?? heldBy(d, bal, w);

  const groups = new Map();
  for (const w of known) {
    const root = fundingRoot(w, d.funders);
    if (root === w && !d.funders[w]) continue;      // no funding info
    if (!groups.has(root)) groups.set(root, new Set());
    groups.get(root).add(w);
  }
  const sized = [...groups.entries()]
    .map(([root, members]) => ({
      root, members,
      supply: sum([...members].map(held)) / d.totalSupply,
      sold: sum(d.trades.filter((t) => t.side === "sell" && members.has(t.wallet)).map((t) => t.solAmount)),
    }))
    .filter((g) => g.members.size >= 3)
    .sort((a, b) => b.supply - a.supply);

  if (!sized.length) {
    r.risk = 0;
    r.lines.push("No group of wallets shares a funding source");
    return r;
  }
  const worst = sized[0];
  const totalSold = sum(d.trades.filter((t) => t.side === "sell").map((t) => t.solAmount));
  const sellShare = totalSold ? worst.sold / totalSold : 0;
  r.risk = clamp(worst.supply / 0.2 + sellShare * 0.5);
  r.lines.push(`Biggest linked group: ${worst.members.size} wallets holding ${pct(worst.supply)} of supply`);
  if (sellShare > 0.05) r.lines.push(`That group is behind ${pct(sellShare)} of all selling`);
  if (sized.length > 1) r.lines.push(`${sized.length} linked groups of 3+ wallets in total`);
  if (worst.members.has(d.devWallet) || fundingRoot(d.devWallet, d.funders) === worst.root)
    r.lines.push("The dev's wallet is in that group");

  if (worst.supply >= 0.15) {
    r.alert = true;
    r.banner(CRITICAL, "One group controls the supply",
      `${worst.members.size} wallets funded from the same place hold ${pct(worst.supply)} between them. ` +
      "That's one person holding a bag that looks like a crowd.", "insiders");
  } else if (worst.supply >= 0.07 || (worst.supply >= 0.03 && sellShare >= 0.3)) {
    r.banner(HIGH, "Linked wallets working together",
      `${worst.members.size} wallets share a funding source, hold ${pct(worst.supply)}` +
      (sellShare >= 0.3 ? ` and are behind ${pct(sellShare)} of the selling` : "") + ".", "insiders");
  }
  return r;
}

function checkHoldings(d) {
  const r = newResult("Holdings");
  const ign = ignored(d);
  const locked = d.holders.filter((h) => h.lockedBy && !ign.has(h.wallet));
  for (const h of locked)
    r.lines.push(`${pct(h.amount / d.totalSupply)} is held by ${h.lockedBy}, not a wallet that can sell freely`);
  const top = d.holders.filter((h) => !ign.has(h.wallet) && !h.lockedBy);
  if (!top.length) return r;
  const top1 = top[0].amount / d.totalSupply;
  const top10 = sum(top.slice(0, 10).map((h) => h.amount)) / d.totalSupply;
  const poolShare = sum(d.holders.filter((h) => ign.has(h.wallet)).map((h) => h.amount)) / d.totalSupply;
  r.risk = clamp(Math.max((top10 - 0.2) / 0.4, (top1 - 0.05) / 0.2));
  r.lines.push(`Top 10 holders own ${pct(top10)}, the biggest wallet owns ${pct(top1)}` +
    (d.holdersSampled ? " (among the wallets Lynx sampled, not the full holder list)" : ""));
  if (poolShare > 0) r.lines.push(`The pool holds ${pct(poolShare)} of supply`);
  // A sample can't show how spread the supply is, so don't judge that from one.
  if (d.holdersSampled) r.risk = Math.min(r.risk, 0.5);

  const age = d.nowTs && d.launchTs ? d.nowTs - d.launchTs : null;
  const young = age !== null && age < SETTINGS.youngCoinSec;
  // Real young coins always have some big early holders. Almost none, with the
  // supply outside the pool, means it was split across many wallets.
  if (young && top10 < 0.03 && poolShare < 0.5 && !d.holdersSampled) {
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
  const scalpers = new Set();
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

    // Trading fast isn't the tell. Real traders scalping a pump pay priority fees
    // and vary their size; scripts don't. Only call it a bot when both fit.
    const fees = ts.map((t) => t.feeSol).filter((x) => x != null);
    const cheapFees = fees.length >= 3 && fees.filter((f) => f <= SETTINGS.minFeeSol).length / fees.length >= 0.8;
    const paysToCompete = fees.length >= 3 && median(fees) > SETTINGS.minFeeSol * 3;
    const microOnly = sizes.length >= 3 && sizes.every((x) => x < SETTINGS.microTradeSol);
    const loops = flips >= 2 || flat;

    // Plenty of real traders always buy the same size, so that alone proves
    // nothing. It only counts when they also aren't paying to get filled.
    const looksAutomated = cheapFees || microOnly || (robotic && !paysToCompete);
    if (loops && looksAutomated) flagged.add(w);
    else if (loops) scalpers.add(w);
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
  if (scalpers.size)
    r.lines.push(`${plural(scalpers.size, "wallet")} flipped in and out quickly but paid real fees, so they're counted as traders, not bots`);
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

// Who supplied the liquidity, and did they take it back? Launches like LIBRA
// were rugged this way: the team provided the pool themselves, then withdrew it.
// Selling-based checks can't see that, so it gets its own.
function checkLiquidityOwner(d) {
  const r = newResult("Liquidity owner");
  const events = d.liquidityEvents || [];
  if (!events.length) {
    r.lines.push("No liquidity added or pulled outside the launchpad in the history Lynx read");
    return r;
  }
  const team = insiderSet(d, { fundingRoot, ignored, bundleSlots: SETTINGS.bundleSlots });
  const adds = events.filter((e) => e.kind === "add");
  const removes = events.filter((e) => e.kind === "remove");
  const added = sum(adds.map((e) => e.tokenAmount));
  const teamAdded = sum(adds.filter((e) => team.has(e.wallet)).map((e) => e.tokenAmount));
  const teamRemoves = removes.filter((e) => team.has(e.wallet));
  const pulledUsd = sum(teamRemoves.map((e) => e.quoteUsd || 0));
  const pulledSol = sum(teamRemoves.map((e) => e.quoteSol || 0));
  const teamShare = added ? teamAdded / added : 0;
  const locked = (d.launch?.lpLockedPct ?? 0) >= 90;

  if (adds.length) r.lines.push(`${adds.length} liquidity deposit${adds.length === 1 ? "" : "s"}; ` +
    `${pct(teamShare)} of the tokens deposited came from the dev or launch wallets`);
  if (removes.length) r.lines.push(`${removes.length} withdrawal${removes.length === 1 ? "" : "s"}, ` +
    `${teamRemoves.length} of them by the dev or launch wallets`);
  if (pulledUsd || pulledSol)
    r.lines.push(`The team took back about ${pulledUsd ? usd(pulledUsd) : ""}${pulledUsd && pulledSol ? " and " : ""}` +
      `${pulledSol ? `${pulledSol.toFixed(1)} SOL` : ""}`);

  if (teamRemoves.length) {
    r.risk = 1;
    r.alert = true;
    r.banner(CRITICAL, "The team pulled liquidity",
      "Wallets tied to the launch withdrew liquidity from the pool" +
      (pulledUsd || pulledSol ? `, taking back ${pulledUsd ? usd(pulledUsd) : `${pulledSol.toFixed(1)} SOL`}` : "") +
      ". That's the money buyers paid in, leaving with the people who set the coin up.", "lp-pulled");
    return r;
  }
  if (teamShare >= 0.5 && !locked) {
    r.risk = 0.8;
    r.banner(HIGH, "The team is the liquidity",
      `${pct(teamShare)} of the pool's tokens were deposited by the dev or launch wallets, and it isn't locked. ` +
      "They can withdraw it, and everything buyers paid in with it, whenever they choose.", "lp-team");
    return r;
  }
  r.risk = removes.length ? 0.3 : 0;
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

// RugCheck's findings, checked against Lynx's own data. Anything Lynx can
// confirm raises the score; anything its data contradicts is ignored.
const RC_RULES = [
  { re: /freeze/i, check: (d) => (d.freezeAuthority ? true : false) },
  { re: /mint authority/i, check: (d) => (d.mintAuthority ? true : false) },
  { re: /lp.*(unlock|not locked)|unlocked.*lp/i, check: (d) =>
      d.launch?.stage === "curve" ? false
        : (d.launch?.lpLockedPct ?? d.rugcheck?.lpLockedPct ?? null) == null ? null
          : (d.launch?.lpLockedPct ?? d.rugcheck?.lpLockedPct) < SETTINGS.minLockedPct },
  { re: /single holder|top ?10|high ownership|holder ownership/i, check: (d, b) => {
      const h = b.Holdings;
      if (!h || h.risk === null) return null;
      return h.risk >= 0.3 || h.banners.length > 0;
    } },
  { re: /low liquidity|no liquidity/i, check: (d) =>
      d.market?.liquidityUsd == null ? null : d.market.liquidityUsd < 10_000 },
  { re: /creator|deployer|dev/i, check: (d, b) => {
      const h = b["Dev history"], beh = b["Dev behavior"];
      if (h?.risk == null && beh?.risk == null) return null;
      return (h?.risk ?? 0) >= 0.5 || (beh?.risk ?? 0) >= 0.5;
    } },
  { re: /insider|bundle|sniper/i, check: (d, b) =>
      b.Bundles?.risk == null ? null : b.Bundles.risk >= 0.3 || (b["Linked holders"]?.risk ?? 0) >= 0.3 },
  { re: /copycat|impersonat/i, check: (d, b) =>
      (b.Socials?.banners || []).some((x) => x.key === "brand-copy" || x.key === "copycat") },
  { re: /rugged/i, check: (d, b) => {
      const c = b.Chart?.metrics;
      if (d.market?.liquidityUsd != null && d.market.liquidityUsd < 100) return true;
      if (c) return c.dropFromPeak >= 0.8;
      return null;
    } },
  // things Lynx can't check and that mean little on their own
  { re: /low amount of lp providers|market cap per holder|mutable metadata|low amount of holders/i, check: () => "ignore" },
];

export function crossCheck(d, byName) {
  const r = newResult("Cross-check");
  const rc = d.rugcheck;
  if (!rc) { r.lines.push("No second scanner data"); return { result: r, points: 0 }; }
  r.lines.push(`RugCheck scores it ${rc.score ?? "?"} out of 100 (higher is riskier)`);
  if (rc.incomplete) r.lines.push("RugCheck's data looks incomplete here (no holders or no real creator), so its score carries less weight");

  let points = 0;
  for (const k of rc.risks || []) {
    const rule = RC_RULES.find((x) => x.re.test(k.name));
    const danger = (k.level || "").toLowerCase() === "danger";
    const verdict = rule ? rule.check(d, byName) : null;
    if (verdict === "ignore") {
      r.lines.push(`RugCheck flagged "${k.name}", which Lynx doesn't treat as a risk on its own`);
    } else if (verdict === true) {
      points += danger ? 10 : 5;
      r.lines.push(`RugCheck flagged "${k.name}", and Lynx's own data agrees`);
    } else if (verdict === false) {
      r.lines.push(`RugCheck flagged "${k.name}", but Lynx's own data doesn't back it up, so it's ignored`);
    } else {
      points += danger && !rc.incomplete ? 3 : 0;
      r.lines.push(`RugCheck flagged "${k.name}", which Lynx couldn't check itself`);
    }
  }
  if (rc.rugged) {
    const confirmed = RC_RULES.find((x) => x.re.test("rugged")).check(d, byName);
    if (confirmed !== false) {
      points += 25;
      r.banner(CRITICAL, "Another scanner marks this coin as rugged",
        "RugCheck recorded this coin as rugged, and Lynx's own data doesn't contradict it.", "rugged");
    } else r.lines.push("RugCheck marks this coin as rugged, but Lynx still sees a working market");
  }
  r.risk = null;   // not scored directly: it adds points below
  return { result: r, points: Math.min(points, 40) };
}

export const ALL_CHECKS = [
  checkAuthorities, checkContract, checkDevHistory, checkDevBehavior, checkBundles,
  checkLinkedHolders, checkInsiderCluster, checkHoldings, checkRealVolume, checkTradeSizes, checkFeesPaid,
  checkActivity, checkMarketCapBacking, checkCoordinatedSelling, checkLiquidity,
  checkLiquidityLock, checkLiquidityOwner,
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

const num = (x) => (Number.isFinite(x) ? x : 0);

// Real chain data can arrive broken: zero supply, missing amounts, NaN prices.
// Clean it once here so no check has to guard against it.
export function sanitize(input) {
  const supply = num(input.totalSupply) > 0 ? input.totalSupply : 0;
  const trades = (input.trades || []).filter((t) =>
    t && t.wallet && Number.isFinite(t.tokenAmount) && t.tokenAmount >= 0 &&
    Number.isFinite(t.ts) && Number.isFinite(t.slot))
    .map((t) => ({ ...t, solAmount: num(t.solAmount), feeSol: Number.isFinite(t.feeSol) ? t.feeSol : null }));
  const transfers = (input.transfers || []).filter((t) =>
    t && t.src && t.dst && Number.isFinite(t.amount) && t.amount >= 0);
  const holders = (input.holders || []).filter((h) => h && h.wallet && Number.isFinite(h.amount) && h.amount > 0);
  const market = input.market ? Object.fromEntries(Object.entries(input.market)
    .map(([k, v]) => [k, typeof v === "number" && !Number.isFinite(v) ? null : v])) : input.market;
  const candles = (input.candles || []).filter((c) =>
    c && [c.o, c.h, c.l, c.c].every((x) => Number.isFinite(x) && x > 0) && Number.isFinite(c.t));
  return { ...input, totalSupply: supply, trades, transfers, holders, market,
    candles: candles.length ? candles : input.candles ? [] : null };
}

// Who got in early, and how early in *market cap* terms.
//
// Being in the launch block is speed, not information. What marks someone out is
// entering at a tiny valuation on a coin that then ran, and doing it repeatedly.
export const RUNNER = {
  cheapEntryUsd: 15_000,     // "in at a thousand or two" territory
  runnerPeakUsd: 500_000,    // and the coin actually ran
  maxWallets: 25,
};

export function earlyWalletList(d) {
  const ign = ignored(d);
  const buys = d.trades.filter((t) => t.side === "buy" && !ign.has(t.wallet) && t.tokenAmount > 0);
  if (!buys.length) return [];

  // price now, from the most recent trades we read
  const recent = [...buys].sort((a, b) => b.ts - a.ts).slice(0, 25)
    .map((t) => t.solAmount / t.tokenAmount).filter((x) => x > 0);
  const priceNow = recent.length ? median(recent) : null;
  const mcapNow = d.market?.marketCapUsd ?? null;

  // how far above today's price the coin has been
  const candles = d.candles || [];
  const lastClose = candles.length ? candles[candles.length - 1].c : null;
  const peakHigh = candles.length ? Math.max(...candles.map((c) => c.h)) : null;
  const peakRatio = lastClose && peakHigh ? Math.max(1, peakHigh / lastClose) : 1;
  const peakMcap = mcapNow ? mcapNow * peakRatio : null;

  const { bal } = currentBalances(d);
  const held = new Map(d.holders.map((h) => [h.wallet, h.amount]));
  const launchSlotEnd = d.launchSlot + SETTINGS.bundleSlots;

  // If the coin collapsed, when did it turn, and who was selling into it?
  const chart = chartOf(d);
  const collapsed = !!chart && chart.dropFromPeak >= 0.5;
  const turnTs = collapsed ? chart.peakTs : null;
  const crashSells = collapsed
    ? d.trades.filter((t) => t.side === "sell" && t.ts >= turnTs - 300 && t.ts <= turnTs + 3600)
    : [];
  const crashVolume = sum(crashSells.map((t) => t.solAmount));

  const wallets = new Map();
  for (const t of buys) {
    if (!wallets.has(t.wallet))
      wallets.set(t.wallet, { wallet: t.wallet, bought: 0, sol: 0, firstTs: t.ts, firstSlot: t.slot });
    const w = wallets.get(t.wallet);
    w.bought += t.tokenAmount;
    w.sol += t.solAmount;
    w.firstTs = Math.min(w.firstTs, t.ts);
    w.firstSlot = Math.min(w.firstSlot, t.slot);
  }

  return [...wallets.values()]
    .map((w) => {
      const entryPrice = w.bought > 0 ? w.sol / w.bought : null;
      const entryMcapUsd = entryPrice && priceNow && mcapNow ? (entryPrice / priceNow) * mcapNow : null;
      const sold = sum(d.trades.filter((t) => t.wallet === w.wallet && t.side === "sell").map((t) => t.tokenAmount));
      const out = sum(d.trades.filter((t) => t.wallet === w.wallet && t.side === "sell").map((t) => t.solAmount));
      const holding = held.get(w.wallet) ?? heldBy(d, bal, w.wallet);
      const multiple = entryMcapUsd && peakMcap ? peakMcap / entryMcapUsd : null;

      // did they get out just before it turned, and were they the ones selling?
      const theirSells = d.trades.filter((t) => t.wallet === w.wallet && t.side === "sell");
      const lastSellTs = theirSells.length ? Math.max(...theirSells.map((t) => t.ts)) : null;
      const soldOut = w.bought > 0 && sold >= w.bought * 0.8;
      const minutesBeforeTurn = collapsed && lastSellTs != null && lastSellTs <= turnTs
        ? Math.round((turnTs - lastSellTs) / 60) : null;
      const exitedBeforeCrash = !!(soldOut && minutesBeforeTurn != null && minutesBeforeTurn <= 60);
      const shareOfCrash = collapsed && crashVolume
        ? sum(theirSells.filter((t) => t.ts >= turnTs - 300 && t.ts <= turnTs + 3600).map((t) => t.solAmount)) / crashVolume
        : 0;
      return {
        wallet: w.wallet,
        root: fundingRoot(w.wallet, d.funders || {}),
        share: w.bought / d.totalSupply,
        spentSol: Math.round(w.sol * 100) / 100,
        profitSol: Math.round((out - w.sol) * 100) / 100,
        soldShare: sold / d.totalSupply,
        stillHolds: holding / d.totalSupply,
        isDev: w.wallet === d.devWallet,
        inLaunchBlock: w.firstSlot <= launchSlotEnd,
        secondsAfterLaunch: d.launchTs ? Math.max(0, w.firstTs - d.launchTs) : null,
        entryMcapUsd: entryMcapUsd ? Math.round(entryMcapUsd) : null,
        peakMcapUsd: peakMcap ? Math.round(peakMcap) : null,
        multiple: multiple ? Math.round(multiple * 10) / 10 : null,
        collapsed,
        exitedBeforeCrash,
        minutesBeforeTurn,
        shareOfCrash: Math.round(shareOfCrash * 100) / 100,
        // sold out right as it turned, and was most of the selling that did it
        causedCrash: !!(collapsed && shareOfCrash >= 0.25 && soldOut),
        // the thing that actually marks someone out
        caughtRunner: !!(entryMcapUsd && peakMcap &&
          entryMcapUsd <= RUNNER.cheapEntryUsd && peakMcap >= RUNNER.runnerPeakUsd),
      };
    })
    // the interesting ones: cheap entries and big positions, not every buyer
    .filter((w) => w.caughtRunner || w.inLaunchBlock || w.share >= 0.01)
    .sort((a, b) => (b.caughtRunner - a.caughtRunner) || (b.multiple || 0) - (a.multiple || 0) || b.share - a.share)
    .slice(0, RUNNER.maxWallets);
}

export function scan(rawInput) {
  const input = sanitize(rawInput);
  // too new for minute candles? build short ones from the trades we already read
  if (!input.totalSupply) {
    // without a supply figure, share-of-supply checks are meaningless
    return {
      mint: input.mint, chain: input.chain || "solana", name: input.name || "", symbol: input.symbol || "",
      scannedAt: input.nowTs, score: 0, verdict: "unknown", coverage: 0, alert: false,
      banners: [], checks: [], market: input.market || null,
      narrative: detectNarrative(input), organic: { signals: [], passed: 0, known: 0, looksOrganic: false },
      chart: null, links: null, tooEarly: false, partialHistory: !!input.partialHistory,
      chainName: input.chainName || null, launch: input.launch || null, rugcheck: input.rugcheck || null,
      chartFromTrades: false, disclaimer: DISCLAIMER,
      error: "Couldn't read this token's supply, so Lynx can't judge it.",
    };
  }
  const needCandles = !(input.candles && input.candles.length >= 10);
  const built = needCandles ? candlesFromTrades(input.trades) : null;
  const d = built && built.length >= 10
    ? { ...input, candles: built, candlesFromTrades: true }
    : input;

  const onchain = ALL_CHECKS.map((check) => check(d));
  const sev = { CRITICAL, HIGH, WATCH };
  const onchainBanners = onchain.flatMap((r) => r.banners);
  const results = [
    ...onchain,
    checkChart(d, newResult, sev),
    checkSelloff(d, newResult, sev, { fundingRoot, ignored, bundleSlots: SETTINGS.bundleSlots }),
    checkBubbles(d, newResult, sev, {
      fundingRoot, ignored,
      heldOf: (w) => heldBy(d, currentBalances(d).bal, w),
    }),
    checkNewWallets(d, newResult, sev, { fundingRoot, ignored }),
    checkCopyTrading(d, newResult, sev, {
      ignored,
      insiderSet: (coin) => insiderSet(coin, { fundingRoot, ignored, bundleSlots: SETTINGS.bundleSlots }),
    }),
    checkSocials(d, newResult, sev),
    checkChatter(d, newResult, sev, onchainBanners),
  ];
  // An established coin isn't a launch. Bundles, launch-hour bots and fresh
  // wallets say little about a months-old, nine-figure token, and big holders on
  // one are usually team or treasury allocations. Those checks count for less.
  const listedAt = d.market?.pairCreatedTs || d.launchTs;
  const ageDays = d.nowTs && listedAt ? (d.nowTs - listedAt) / 86_400 : 0;
  const established = ageDays >= 14 && (d.market?.marketCapUsd || 0) >= 20_000_000 &&
    (d.market?.liquidityUsd || 0) >= 100_000;
  const LAUNCH_CHECKS = new Set(["Bundles", "Real volume", "Trade sizes", "Fees paid", "New wallets",
    "Copy trading", "Coordinated selling", "Insider cluster", "Wallet clusters", "Holdings", "Activity"]);
  if (established) {
    // a chart pattern on a big old coin is a warning, not proof of a rug
    for (const r of results)
      if (r.name === "Chart")
        r.banners = r.banners.map((b) => b.key === "pump-dump-cycles" || b.key === "staircase"
          ? { ...b, severity: HIGH, meaning: b.meaning + " (On an established coin this matters less than on a new launch.)" }
          : b);
    // big coins also trade on exchanges, so on-chain liquidity understates them
    for (const r of results)
      if (r.name === "Liquidity")
        r.banners = r.banners.map((b) => b.key === "thin-liquidity"
          ? { ...b, severity: WATCH, meaning: b.meaning + " Large coins also trade on exchanges, so this understates the real market." }
          : b);
    for (const r of results) {
      if (!LAUNCH_CHECKS.has(r.name)) continue;
      if (r.risk != null) r.risk *= 0.35;
      r.banners = r.banners.map((b) => ({
        ...b,
        severity: b.severity === CRITICAL ? HIGH : WATCH,
        meaning: b.meaning + " (On an established coin this matters less than on a new launch.)",
      }));
    }
    const note = newResult("Established coin");
    note.banner(WATCH, "Established coin",
      `This coin is ${Math.round(ageDays)} days old with a ${usd(d.market.marketCapUsd)} market cap. ` +
      "Lynx's launch checks are built for new coins, so they count for less here. Big holders on coins like " +
      "this are often team or treasury allocations: check whether they're locked and when they unlock.",
      "established");
    results.push(note);
  }

  const byName = Object.fromEntries(results.map((r) => [r.name, r]));
  const organic = organicSignals(d, byName);

  // failing organic signs count as their own risk
  const organicResult = newResult("Organic signs");
  if (organic.known >= 5) {
    organicResult.risk = clamp(1 - organic.passed / organic.known);
    organicResult.lines.push(`${organic.passed} of ${organic.known} signs of real activity passed`);
  } else organicResult.lines.push("Not enough data to judge organic signs");
  results.push(organicResult);
  byName["Organic signs"] = organicResult;

  const cross = crossCheck(d, byName);
  results.push(cross.result);

  const banners = results.flatMap((r) => r.banners)
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const critical = banners.some((b) => b.severity === CRITICAL);
  const highCount = banners.filter((b) => b.severity === HIGH).length;
  const watchCount = banners.filter((b) => b.severity === WATCH).length;

  // Score: the worst findings matter most, so a few very bad signals can't be
  // averaged away by checks that happened to pass.
  const scored = results.filter((r) => r.risk !== null);
  const totalW = sum(scored.map((r) => WEIGHTS[r.name] || 0));
  const weighted = totalW ? sum(scored.map((r) => (WEIGHTS[r.name] || 0) * r.risk)) / totalW : 0;
  const worstList = scored.map((r) => r.risk).sort((a, b) => b - a).slice(0, 3);
  const worst = worstList.length ? sum(worstList) / worstList.length : 0;
  let score = clamp(num(40 * weighted + 60 * worst + highCount * 12 + watchCount * 3 + cross.points), 0, 100);
  const coverage = totalW / sum(Object.values(WEIGHTS));

  let verdict;
  if (critical) { score = Math.max(score, 85); verdict = "avoid"; }
  else if (highCount >= 2) { score = Math.max(score, 70); verdict = "avoid"; }
  else if (score >= 65) verdict = "avoid";
  else if (coverage < 0.5) verdict = "unknown";
  else if (score >= 35 || highCount >= 1 ||
           (organic.known >= 5 && organic.passed / organic.known < 0.5)) {
    score = Math.max(score, 35);
    verdict = "risky";
  } else if (results.some((r) => BEHAVIOR_CHECKS.includes(r.name) && r.risk === null)) verdict = "unknown";
  else verdict = "clear";

  if (verdict === "clear" && organic.looksOrganic) verdict = "organic";
  const created = d.market?.pairCreatedTs || d.launchTs;
  const ageSec = d.nowTs && created ? d.nowTs - created : null;
  // under half an hour old, Lynx never gives a green result, even if the numbers look fine
  const tooEarly = ageSec !== null && ageSec < SETTINGS.tooEarlySec;
  if (tooEarly && (verdict === "clear" || verdict === "organic")) verdict = "unknown";
  const chartMetrics = byName.Chart?.metrics;

  // what actually pushed the score, so the number can be argued with
  const drivers = [
    ...scored
      .filter((r) => r.risk >= 0.25 && (WEIGHTS[r.name] || 0) > 0)
      .map((r) => ({
        label: r.name,
        detail: r.banners[0]?.title || r.lines.find((l) => /%|\d/.test(l)) || r.lines[0] || "",
        weight: Math.round(r.risk * (WEIGHTS[r.name] || 0)),
      })),
    ...(highCount ? [{ label: "High-risk warnings", detail: `${highCount} of them`, weight: highCount * 12 }] : []),
    ...(watchCount ? [{ label: "Watch notes", detail: `${watchCount} of them`, weight: watchCount * 3 }] : []),
    ...(cross.points ? [{ label: "Confirmed by another scanner", detail: "RugCheck findings Lynx could verify", weight: cross.points }] : []),
  ].sort((a, b) => b.weight - a.weight).slice(0, 5);

  return {
    mint: d.mint,
    chain: d.chain || "solana",
    name: d.name || "",
    symbol: d.symbol || "",
    scannedAt: d.nowTs,
    score: Math.round(score),
    chartFromTrades: !!d.candlesFromTrades,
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
    drivers,
    tooEarly,
    established,
    partialHistory: !!d.partialHistory,
    chainName: d.chainName || null,
    launch: d.launch || null,
    rugcheck: d.rugcheck || null,
    bubbles: bubbleView(byName["Wallet clusters"]?.metrics),
    earlyWallets: earlyWalletList(d),
    copyTrade: copyView(d, {
      ignored,
      insiderSet: (coin) => insiderSet(coin, { fundingRoot, ignored, bundleSlots: SETTINGS.bundleSlots }),
    }),
    chart: chartMetrics ? { points: chartMetrics.points, peakIndex: chartMetrics.peakIndex, minutes: chartMetrics.minutes } : null,
    links: d.social?.links || null,
    disclaimer: DISCLAIMER,
  };
}
