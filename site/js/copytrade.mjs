// Copy trading leaves a signature on-chain: one wallet buys, and within seconds
// a crowd of others buy the same coin. Apps like FOMO alert followers, and
// mirror bots press the button for them, so the pattern shows up either way.
//
// Why it matters: the crowd's exit is tied to one person. When the leader sells,
// the copies sell into the same liquidity, and the last ones out get nothing.

export const COPY_SETTINGS = {
  windowSec: 90,          // a copy lands within this long after the leader's buy
  minFollowers: 5,        // this many wallets in one window looks like a herd
  minEvents: 2,           // and it has to happen more than once
  leaderMinSol: 0.5,      // ignore dust "leaders"
  herdHeavy: 0.1,         // herd holding this much of supply is a real problem
};

const sum = (a) => a.reduce((s, x) => s + x, 0);
const pct = (x) => `${Math.round(x * 100)}%`;
const shortAddr = (a) => (a && a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a || "");

export function findCopyHerd(d, { ignored }) {
  const ign = ignored(d);
  const buys = d.trades
    .filter((t) => t.side === "buy" && !ign.has(t.wallet))
    .sort((a, b) => a.ts - b.ts);
  if (buys.length < 20) return null;

  // for every decent buy, who bought right after it
  const leaders = new Map();
  for (let i = 0; i < buys.length; i++) {
    const lead = buys[i];
    if (lead.solAmount < COPY_SETTINGS.leaderMinSol) continue;
    const followers = new Set();
    for (let j = i + 1; j < buys.length; j++) {
      if (buys[j].ts - lead.ts > COPY_SETTINGS.windowSec) break;
      if (buys[j].wallet !== lead.wallet) followers.add(buys[j].wallet);
    }
    if (followers.size < COPY_SETTINGS.minFollowers) continue;
    if (!leaders.has(lead.wallet)) leaders.set(lead.wallet, { events: 0, seen: new Map(), sol: 0 });
    const entry = leaders.get(lead.wallet);
    entry.events++;
    entry.sol += lead.solAmount;
    for (const f of followers) entry.seen.set(f, (entry.seen.get(f) || 0) + 1);
  }

  // a real copier follows the same wallet more than once; one shared window is coincidence
  const ranked = [...leaders.entries()]
    .filter(([, v]) => v.events >= COPY_SETTINGS.minEvents)
    .map(([wallet, v]) => {
      const repeat = new Set([...v.seen.entries()]
        .filter(([, times]) => (v.events >= 3 ? times >= 2 : times >= v.events))
        .map(([w]) => w));
      return { wallet, events: v.events, sol: v.sol, followers: repeat, followerCount: repeat.size };
    })
    .filter((x) => x.followerCount >= COPY_SETTINGS.minFollowers)
    .sort((a, b) => b.followerCount - a.followerCount);
  return ranked[0] || null;
}

// Is this wallet part of the launch crew, or just someone who turned up and bought?
function leaderProfile(d, wallet, helpers) {
  const insiders = helpers.insiderSet ? helpers.insiderSet(d) : new Set();
  const buys = d.trades.filter((t) => t.wallet === wallet && t.side === "buy");
  const sells = d.trades.filter((t) => t.wallet === wallet && t.side === "sell");
  const firstBuy = buys[0];
  return {
    insider: insiders.has(wallet),
    sniped: firstBuy ? firstBuy.slot <= d.launchSlot + 1 : false,
    spentSol: sum(buys.map((t) => t.solAmount)),
    boughtAfter: firstBuy && d.launchTs ? Math.max(0, firstBuy.ts - d.launchTs) : null,
    selling: sells.length > 0,
  };
}

export function checkCopyTrading(d, newResult, { CRITICAL, HIGH, WATCH }, helpers) {
  const r = newResult("Copy trading");
  const herd = findCopyHerd(d, helpers);
  if (!herd) {
    r.risk = 0;
    r.lines.push("No sign of one wallet being copy traded");
    return r;
  }

  const held = new Map(d.holders.map((h) => [h.wallet, h.amount]));
  const holdOf = (w) => (held.get(w) || 0) / d.totalSupply;
  const leaderHolds = holdOf(herd.wallet);
  const herdHolds = sum([...herd.followers].map(holdOf));
  const leaderSold = sum(d.trades
    .filter((t) => t.wallet === herd.wallet && t.side === "sell").map((t) => t.tokenAmount)) / d.totalSupply;
  const leaderBought = sum(d.trades
    .filter((t) => t.wallet === herd.wallet && t.side === "buy").map((t) => t.tokenAmount)) / d.totalSupply;
  const leaderOut = leaderBought > 0 && leaderSold / leaderBought >= 0.8;

  const who = leaderProfile(d, herd.wallet, helpers);
  r.lines.push(`${shortAddr(herd.wallet)} looks copy traded: ${herd.followerCount} wallets bought right after them, ` +
    `${herd.events} times`);
  r.lines.push(`That wallet holds ${pct(leaderHolds)}; the wallets copying it hold ${pct(herdHolds)} between them`);
  if (who.insider) r.lines.push("That wallet is tied to the launch (dev, launch block, or the same funding source)");
  else if (who.sniped) r.lines.push("That wallet bought in the launch block");
  else r.lines.push(`That wallet turned up ${Math.round((who.boughtAfter || 0) / 60)} minutes after launch and spent ` +
    `${who.spentSol.toFixed(1)} SOL of its own`);
  if (leaderOut) r.lines.push("The copied wallet has already sold almost everything it bought");
  else if (!who.selling) r.lines.push("It hasn't sold any of it yet");

  // An independent buyer who is still holding is a point in the coin's favour,
  // not against it. The danger is a launch-linked wallet, or one already leaving.
  const independentConviction = !who.insider && !who.sniped && !leaderOut && !who.selling && leaderHolds >= 0.02;
  r.risk = Math.min(1,
    (leaderOut ? 0.6 : 0) +
    (who.insider ? 0.4 : 0) +
    herdHolds / COPY_SETTINGS.herdHeavy * 0.3 -
    (independentConviction ? 0.25 : 0));
  r.risk = Math.max(0, r.risk);

  if (independentConviction && !leaderOut) {
    r.metrics = { conviction: true, wallet: herd.wallet, holds: leaderHolds, followers: herd.followerCount };
    r.banner(WATCH, "People are following one big buyer",
      `${herd.followerCount} wallets buy seconds after ${shortAddr(herd.wallet)}, who bought ${pct(leaderHolds)} ` +
      "after launch and is still holding. That's a real conviction buy, but your exit is tied to theirs: " +
      "if they sell, the copies sell too.", "copy-leader");
    return r;
  }

  if (leaderOut && herdHolds >= 0.03) {
    r.alert = true;
    r.banner(CRITICAL, "The wallet everyone copied has sold",
      `${herd.followerCount} wallets bought right behind ${shortAddr(herd.wallet)} and still hold ${pct(herdHolds)}, ` +
      "but that wallet is already out. The copies are the exit liquidity.", "copy-exit");
  } else if (who.insider && herdHolds >= 0.05) {
    r.banner(HIGH, "The copied wallet is part of the launch",
      `${herd.followerCount} wallets are copying ${shortAddr(herd.wallet)}, which is tied to the launch itself. ` +
      `They hold ${pct(herdHolds)} between them, and the launch side decides when that ends.`, "copy-herd");
  } else if (herdHolds >= COPY_SETTINGS.herdHeavy || (leaderHolds >= 0.03 && herd.followerCount >= 10)) {
    r.banner(HIGH, "One wallet is being copy traded",
      `${herd.followerCount} wallets buy seconds after ${shortAddr(herd.wallet)} does, and together they hold ` +
      `${pct(herdHolds + leaderHolds)}. If that wallet sells, the copies sell into the same liquidity.`, "copy-herd");
  } else {
    r.banner(WATCH, "Some traders are copying one wallet",
      `${herd.followerCount} wallets bought right after ${shortAddr(herd.wallet)}. Worth knowing whose trade you're really in.`,
      "copy-herd");
  }
  return r;
}

// Summary for the page and for wallet-follow suggestions.
export function copyView(d, helpers) {
  const herd = findCopyHerd(d, helpers);
  if (!herd) return null;
  const who = leaderProfile(d, herd.wallet, helpers);
  const held = new Map(d.holders.map((h) => [h.wallet, h.amount]));
  return {
    wallet: herd.wallet, followers: herd.followerCount, events: herd.events,
    holds: (held.get(herd.wallet) || 0) / d.totalSupply,
    insider: who.insider, sniped: who.sniped, selling: who.selling,
    spentSol: Math.round(who.spentSol * 10) / 10,
  };
}
