// The bubble-map read, done for you.
//
// Bubblemaps links wallets that funded each other or moved tokens to each other.
// Lynx builds the same graph from the data it already has, then measures what
// those groups hold now and what they already sold. A map full of linked bubbles
// is the classic rug shape, but a clean-looking map isn't proof of anything:
// small linked groups holding a lot, or a crowd of wallets all funded the same
// week, matter just as much.

export const BUBBLE_SETTINGS = {
  serviceFunder: 25,        // a "funder" of this many wallets is a service, not a person
  minCluster: 2,            // two linked wallets is already a group
  heavyCluster: 0.15,       // one group holding this much is critical
  watchCluster: 0.07,
  clusteredHeavy: 0.4,      // this much of supply inside linked groups is bad
  clusteredCritical: 0.6,
  clusteredWatch: 0.2,
  freshWindowSec: 7 * 86_400,
  freshShare: 0.5,          // this many holders funded right before launch
  topHolders: 100,
};

const sum = (a) => a.reduce((s, x) => s + x, 0);
const mean = (a) => sum(a) / (a.length || 1);
const cv = (a) => {
  if (a.length < 2) return null;
  const m = mean(a);
  if (!m) return null;
  return Math.sqrt(mean(a.map((x) => (x - m) ** 2))) / m;
};
const pct = (x) => {
  const n = x * 100;
  if (n > 0 && n < 1) return `${n.toFixed(1)}%`;
  return `${Math.round(n)}%`;
};
const shortAddr = (a) => (a && a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a || "");

class Union {
  constructor() { this.parent = new Map(); }
  find(x) {
    if (!this.parent.has(x)) this.parent.set(x, x);
    while (this.parent.get(x) !== x) { this.parent.set(x, this.parent.get(this.parent.get(x))); x = this.parent.get(x); }
    return x;
  }
  union(a, b) { const ra = this.find(a), rb = this.find(b); if (ra !== rb) this.parent.set(ra, rb); }
}

// Build the graph: funded-by links, shared funders, and token transfers between wallets.
export function walletClusters(d, { ignored, fundingRoot, heldOf: heldFallback }) {
  const ign = ignored(d);
  const funders = d.funders || {};
  const uf = new Union();
  const known = new Set();
  const add = (w) => { if (w && !ign.has(w)) { known.add(w); uf.find(w); } };

  for (const h of d.holders) add(h.wallet);
  for (const t of d.trades) add(t.wallet);
  add(d.devWallet);

  const edges = new Map();   // how the link was made, for the explanation
  const link = (a, b, why) => {
    if (!a || !b || a === b || ign.has(a) || ign.has(b)) return;
    add(a); add(b);
    uf.union(a, b);
    edges.set(why, (edges.get(why) || 0) + 1);
  };

  // 1. funding chains: A funded B, and anything sharing a root funder
  const byRoot = new Map();
  for (const w of known) {
    const root = fundingRoot(w, funders);
    if (root === w && !funders[w]) continue;
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root).push(w);
  }
  // A source that funded dozens of wallets is usually an exchange: its customers
  // hold little and buy whenever. A sniper's boss wallet looks the same from the
  // outside, but its wallets hold a lot and buy together near launch. Only the
  // first kind is left out.
  const services = [];
  const holdingOf = (w) => {
    const h = d.holders.find((x) => x.wallet === w);
    return h ? h.amount : (heldFallback ? heldFallback(w) : 0);
  };
  const firstBuyOf = new Map();
  for (const t of d.trades)
    if (t.side === "buy" && !firstBuyOf.has(t.wallet)) firstBuyOf.set(t.wallet, t.ts);
  for (const [root, members] of byRoot) {
    if (members.length >= BUBBLE_SETTINGS.serviceFunder) {
      const held = sum(members.map(holdingOf)) / (d.totalSupply || 1);
      const early = members.filter((w) => {
        const ts = firstBuyOf.get(w);
        return ts != null && d.launchTs && ts - d.launchTs <= 600;
      }).length / members.length;
      if (held < 0.05 && early < 0.5) { services.push({ root, size: members.length }); continue; }
    }
    for (const w of members) link(w, members[0], "funding");
    if (known.has(root)) link(root, members[0], "funding");
  }
  // 2. token transfers between wallets. An address that swaps tokens with dozens
  // of others is a router, bridge or exchange wallet: linking through it would
  // merge every trader into one blob, so it's left out.
  const degree = new Map();
  for (const t of d.transfers)
    for (const [a, b] of [[t.src, t.dst], [t.dst, t.src]]) {
      if (!degree.has(a)) degree.set(a, new Set());
      degree.get(a).add(b);
    }
  const hubs = new Set([...degree.entries()]
    .filter(([, peers]) => peers.size >= BUBBLE_SETTINGS.serviceFunder).map(([a]) => a));
  for (const t of d.transfers)
    if (!hubs.has(t.src) && !hubs.has(t.dst)) link(t.src, t.dst, "transfer");

  // group up and measure
  // Exact balances exist only for the holders we fetched; for everyone else,
  // rebuild what they hold from the trades and transfers we read.
  const holderAmount = new Map(d.holders.map((h) => [h.wallet, h.amount]));
  const heldOf = (w) => holderAmount.get(w) ?? (heldFallback ? heldFallback(w) : 0);
  const bought = new Map(), sold = new Map();
  for (const t of d.trades) {
    const target = t.side === "buy" ? bought : sold;
    target.set(t.wallet, (target.get(t.wallet) || 0) + t.tokenAmount);
  }

  const groups = new Map();
  for (const w of known) {
    const root = uf.find(w);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(w);
  }

  const supply = d.totalSupply || 1;
  const clusters = [...groups.values()]
    .filter((members) => members.length >= BUBBLE_SETTINGS.minCluster)
    .map((members) => ({
      members,
      size: members.length,
      held: sum(members.map(heldOf)) / supply,
      bought: sum(members.map((w) => bought.get(w) || 0)) / supply,
      sold: sum(members.map((w) => sold.get(w) || 0)) / supply,
      hasDev: members.includes(d.devWallet),
    }))
    .sort((a, b) => (b.held + b.sold * 0.5) - (a.held + a.sold * 0.5));

  const holders = d.holders.filter((h) => !ign.has(h.wallet)).slice(0, BUBBLE_SETTINGS.topHolders);
  const clustered = new Set(clusters.flatMap((c) => c.members));
  const holdersInClusters = holders.filter((h) => clustered.has(h.wallet));

  return {
    clusters,
    linkTypes: Object.fromEntries(edges),
    clusteredSupply: sum(clusters.map((c) => c.held)),
    clusteredSold: sum(clusters.map((c) => c.sold)),
    services,
    hubs: hubs.size,
    holdersChecked: holders.length,
    holdersLinked: holdersInClusters.length,
    linkedHolderShare: holders.length ? holdersInClusters.length / holders.length : 0,
    haveFundingData: Object.keys(funders).length > 0,
  };
}

// New wallets aren't suspicious by themselves: every launch pulls in fresh
// accounts. What matters is whether the big new ones were set up together.
export function freshWalletProfile(d, { ignored, fundingRoot }) {
  const at = d.fundedAt || {};
  const ign = ignored(d);
  const traders = [...new Set(d.trades.map((t) => t.wallet))].filter((w) => !ign.has(w));
  const known = traders.filter((w) => at[w] != null);
  if (known.length < 8) return null;

  const fresh = known.filter((w) => d.launchTs - at[w] <= BUBBLE_SETTINGS.freshWindowSec && at[w] <= d.launchTs + 3600);
  const held = new Map(d.holders.map((h) => [h.wallet, h.amount]));
  const firstBuy = new Map();
  for (const t of d.trades) {
    if (t.side !== "buy" || !fresh.includes(t.wallet)) continue;
    if (!firstBuy.has(t.wallet)) firstBuy.set(t.wallet, t);
  }

  const supply = d.totalSupply || 1;
  const ranked = fresh
    .map((w) => ({ wallet: w, held: (held.get(w) || 0) / supply, fundedAt: at[w], buy: firstBuy.get(w) }))
    .sort((a, b) => b.held - a.held);
  const top = ranked.slice(0, 12);

  // were the big new wallets set up together?
  const buckets = new Map();
  for (const x of top) {
    const key = Math.floor(x.fundedAt / 600);        // same ten minutes
    buckets.set(key, (buckets.get(key) || 0) + 1);
  }
  const fundedTogether = Math.max(0, ...buckets.values());

  const roots = new Map();
  for (const x of top) {
    const root = fundingRoot(x.wallet, d.funders || {});
    if (root === x.wallet && !(d.funders || {})[x.wallet]) continue;
    roots.set(root, (roots.get(root) || 0) + 1);
  }
  const sharedFunder = Math.max(0, ...roots.values());

  const buySizes = top.map((x) => x.buy?.solAmount).filter((x) => x > 0);
  const sameBuySize = buySizes.length >= 4 && (cv(buySizes) ?? 1) < 0.15;

  const buyTimes = top.map((x) => x.buy?.ts).filter(Boolean).sort((a, b) => a - b);
  let burst = 0;
  for (let i = 0, j = 0; i < buyTimes.length; i++) {
    while (buyTimes[i] - buyTimes[j] > 120) j++;
    burst = Math.max(burst, i - j + 1);
  }

  const patterns = [];
  if (fundedTogether >= 3) patterns.push(`${fundedTogether} of them got their first SOL in the same ten minutes`);
  if (sharedFunder >= 3) patterns.push(`${sharedFunder} of them were funded from the same place`);
  if (sameBuySize) patterns.push("they bought near-identical amounts");
  if (burst >= 4) patterns.push(`${burst} of them bought within two minutes of each other`);

  return {
    checked: known.length,
    fresh: fresh.length,
    share: fresh.length / known.length,
    heldShare: sum(top.map((x) => x.held)),
    top: top.slice(0, 5).map((x) => ({ wallet: shortAddr(x.wallet), held: x.held })),
    patterns,
  };
}

export function checkNewWallets(d, newResult, { CRITICAL, HIGH, WATCH }, helpers) {
  const r = newResult("New wallets");
  const f = freshWalletProfile(d, helpers);
  if (!f) { r.lines.push("Not enough funding data to tell new wallets from old ones"); return r; }

  r.lines.push(`${f.fresh} of ${f.checked} traders (${pct(f.share)}) were funded within a week of launch`);
  if (f.heldShare > 0) r.lines.push(`The biggest new wallets hold ${pct(f.heldShare)} of supply between them`);
  for (const p of f.patterns) r.lines.push(`Pattern: ${p}`);
  if (!f.patterns.length && f.fresh >= 5)
    r.lines.push("They don't share funding, timing or sizes, so they look like ordinary new traders");

  const patternScore = f.patterns.length;
  r.risk = Math.min(1, f.heldShare * 2 + patternScore * 0.2 + (f.share > 0.7 ? 0.15 : 0));

  if (patternScore >= 2 && f.heldShare >= 0.08) {
    r.alert = true;
    r.banner(CRITICAL, "New wallets were set up together",
      `The biggest new wallets hold ${pct(f.heldShare)} and were prepared as a group: ${f.patterns[0]}, and ` +
      `${f.patterns[1].toLowerCase()}. That's one person with many wallets, not a crowd.`, "fresh-cluster");
  } else if (patternScore >= 2 || (patternScore >= 1 && f.heldShare >= 0.05)) {
    r.banner(HIGH, "New wallets look prepared",
      `${f.patterns[0]}, and together the big ones hold ${pct(f.heldShare)}.`, "fresh-cluster");
  } else if (f.share >= BUBBLE_SETTINGS.freshShare && f.fresh >= 8) {
    r.banner(WATCH, "Mostly brand-new wallets",
      `${pct(f.share)} of traders here are new accounts. Common on a fresh launch, and nothing links them, ` +
      "but it means there's little history to judge.", "fresh-wallets");
  }
  return r;
}

// Wallets that appeared out of nowhere just before this coin launched.
function freshWalletShare(d) {
  const at = d.fundedAt || {};
  const wallets = [...new Set(d.trades.map((t) => t.wallet))].filter((w) => at[w] != null);
  if (wallets.length < 8) return null;
  const fresh = wallets.filter((w) => d.launchTs - at[w] <= BUBBLE_SETTINGS.freshWindowSec && at[w] <= d.launchTs + 3600);
  return { share: fresh.length / wallets.length, checked: wallets.length, fresh: fresh.length };
}

export function checkBubbles(d, newResult, { CRITICAL, HIGH, WATCH }, helpers) {
  const r = newResult("Wallet clusters");
  const b = walletClusters(d, helpers);
  r.metrics = b;

  const fresh = freshWalletShare(d);
  const freshNote = () => {
    if (!fresh) return;
    r.lines.push(`${pct(fresh.share)} of traders got their first SOL within a week of launch (${fresh.fresh} of ${fresh.checked})`);
    if (fresh.share >= BUBBLE_SETTINGS.freshShare) {
      r.risk = Math.max(r.risk ?? 0, 0.5);
      r.banner(WATCH, "Most traders are brand-new wallets",
        `${pct(fresh.share)} of the wallets trading this were funded within a week of launch. ` +
        "That can be a fresh crowd, or one person with many wallets nothing links yet.", "fresh-wallets");
    }
  };

  if (!b.haveFundingData && !d.transfers.length) {
    r.lines.push("No funding or transfer data to link wallets with");
    freshNote();
    return r;
  }
  if (!b.clusters.length) {
    r.risk = 0;
    r.lines.push(`Checked ${b.holdersChecked} holders: none of them are linked to each other`);
    freshNote();
    return r;
  }

  const top = b.clusters[0];
  r.lines.push(`${b.clusters.length} linked group${b.clusters.length === 1 ? "" : "s"} found; ` +
    `${pct(b.clusteredSupply)} of supply sits inside them`);
  r.lines.push(`Biggest group: ${top.size} wallets holding ${pct(top.held)}` +
    (top.sold > 0.01 ? `, and they already sold ${pct(top.sold)}` : "") +
    (top.hasDev ? ", including the dev's wallet" : ""));
  if (b.holdersChecked) r.lines.push(`${b.holdersLinked} of the top ${b.holdersChecked} holders belong to a group`);
  const links = Object.entries(b.linkTypes).map(([k, n]) => `${n} by ${k}`).join(", ");
  if (links) r.lines.push(`Links found: ${links}`);
  if (b.hubs) r.lines.push(`${b.hubs} address${b.hubs === 1 ? "" : "es"} swapped tokens with dozens of wallets (a router, bridge or exchange), so ${b.hubs === 1 ? "it isn't" : "they aren't"} used to link wallets`);
  for (const s2 of b.services.slice(0, 2))
    r.lines.push(`${s2.size} wallets came from one busy source (an exchange, router or bot service), so they're not grouped together`);

  if (fresh) r.lines.push(`${pct(fresh.share)} of traders got their first SOL within a week of launch (${fresh.fresh} of ${fresh.checked})`);

  r.risk = Math.min(1,
    b.clusteredSupply / BUBBLE_SETTINGS.clusteredHeavy * 0.6 +
    top.held / BUBBLE_SETTINGS.heavyCluster * 0.3 +
    b.linkedHolderShare * 0.2 +
    (fresh && fresh.share >= BUBBLE_SETTINGS.freshShare ? 0.15 : 0));

  if (b.clusteredSupply >= BUBBLE_SETTINGS.clusteredCritical || top.held >= BUBBLE_SETTINGS.heavyCluster) {
    r.alert = true;
    r.banner(CRITICAL, "The bubble map is one big group",
      `${pct(b.clusteredSupply)} of the supply sits in wallets linked to each other, and the biggest group ` +
      `(${top.size} wallets) holds ${pct(top.held)}. That's one person holding what looks like a crowd.`,
      "bubbles");
  } else if (b.clusteredSupply >= BUBBLE_SETTINGS.clusteredHeavy || top.held >= BUBBLE_SETTINGS.watchCluster) {
    r.banner(HIGH, "Linked wallets hold a lot of the supply",
      `${pct(b.clusteredSupply)} of the supply is held by wallets tied together by funding or transfers` +
      (top.hasDev ? ", and the dev is in the biggest group" : "") + ".", "bubbles");
  } else if (b.clusteredSupply >= BUBBLE_SETTINGS.clusteredWatch) {
    r.banner(WATCH, "Some wallets here are linked",
      `${pct(b.clusteredSupply)} of the supply is in linked wallets. Not unusual on its own, but worth knowing.`,
      "bubbles");
  }

  // groups that already sold still tell you the coin was farmed
  const soldHeavy = sum(b.clusters.map((c) => c.sold));
  if (soldHeavy >= 0.25 && !r.banners.some((x) => x.severity === CRITICAL)) {
    r.risk = Math.max(r.risk, 0.8);
    r.banner(HIGH, "Linked wallets already sold a big chunk",
      `Groups of connected wallets have sold ${pct(soldHeavy)} of the supply into buyers.`, "bubbles-sold");
  }
  if (fresh && fresh.share >= BUBBLE_SETTINGS.freshShare && b.clusteredSupply < BUBBLE_SETTINGS.clusteredWatch)
    r.banner(WATCH, "Most traders are brand-new wallets",
      `${pct(fresh.share)} of the wallets trading this were funded within a week of launch. ` +
      "That can be a fresh crowd, or one person with many wallets nothing links yet.", "fresh-wallets");
  return r;
}

// Compact data for drawing the map on the page.
export function bubbleView(metrics, limit = 8) {
  if (!metrics?.clusters?.length) return null;
  return {
    clusteredSupply: metrics.clusteredSupply,
    clusters: metrics.clusters.slice(0, limit).map((c) => ({
      size: c.size, held: c.held, sold: c.sold, hasDev: c.hasDev,
      label: `${c.size} wallets`,
      sample: c.members.slice(0, 3).map(shortAddr),
    })),
  };
}
