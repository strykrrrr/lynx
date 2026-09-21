// Judge a trader, not a coin.
//
// Everyone scans tokens. Almost nobody scans the wallet they're about to copy.
// This turns a wallet's trade history into the things that actually decide
// whether following them is a good idea: do they get in before everyone else,
// how long do they hold, and what happens to the coins they leave behind.

export const WALLET_SETTINGS = {
  botTradesPerDay: 60,      // a person doesn't trade this much, day after day
  botSameSizeCv: 0.12,      // identical position sizes
  botTinySol: 0.05,         // and tiny ones
  sniperSec: 60,          // bought within a minute of the pool opening
  quickFlipSec: 300,      // in and out inside five minutes
  minTokens: 5,           // fewer than this and we don't make claims
  deadHeavy: 0.6,         // this share of their coins dying is a lot
  sniperHeavy: 0.3,
};

const sum = (a) => a.reduce((s, x) => s + x, 0);
const median = (a) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
};
const pct = (x) => `${Math.round(x * 100)}%`;

// Is this a person or a script? Bots trade constantly, in identical sizes,
// never pay to compete, and churn the same coins.
export function botSignals(positions, meta = {}) {
  const spends = positions.map((p) => p.spent).filter((x) => x > 0);
  const mean = spends.length ? sum(spends) / spends.length : 0;
  const variance = spends.length > 1
    ? Math.sqrt(sum(spends.map((x) => (x - mean) ** 2)) / spends.length) / (mean || 1)
    : null;
  const days = meta.firstSeen && meta.lastSeen ? Math.max(1 / 24, (meta.lastSeen - meta.firstSeen) / 86_400) : null;
  const perDay = days && meta.trades ? meta.trades / days : null;

  const signs = [];
  if (perDay != null && perDay >= WALLET_SETTINGS.botTradesPerDay)
    signs.push(`${Math.round(perDay)} trades a day, every day`);
  if (variance != null && variance < WALLET_SETTINGS.botSameSizeCv && spends.length >= 5)
    signs.push("almost identical position sizes");
  if (spends.length >= 5 && spends.every((x) => x <= WALLET_SETTINGS.botTinySol))
    signs.push("every position is tiny");
  if (meta.cheapFeeShare != null && meta.cheapFeeShare >= 0.8)
    signs.push("pays the bare minimum network fee");
  const roundTrips = positions.filter((p) => p.sold > 0 && p.lastSell - p.firstBuy <= 120).length;
  if (positions.length >= 6 && roundTrips / positions.length >= 0.7)
    signs.push("in and out within two minutes nearly every time");

  return { signs, isBot: signs.length >= 2, perDay: perDay ? Math.round(perDay) : null };
}

// Profit and loss for one position, in the chain's own coin (SOL, ETH, BNB).
// Cost is spread over what they bought, so a half-sold position is split into
// what they've banked and what's still riding.
export function positionPnl(p) {
  const bought = p.bought || 0;
  const sold = Math.min(p.sold || 0, bought || Infinity);
  const remaining = Math.max(0, bought - sold);
  const soldShare = bought ? sold / bought : (p.received > 0 ? 1 : 0);
  const costOfSold = p.spent * soldShare;
  const costOfRest = p.spent - costOfSold;
  const realized = (p.received || 0) - costOfSold;
  const price = p.priceNow ?? p.priceNative ?? null;
  const valueNow = price != null && remaining > 0 ? remaining * price : (remaining > 0 ? null : 0);
  const unrealized = valueNow != null && remaining > 0 ? valueNow - costOfRest : (remaining > 0 ? null : 0);
  const total = realized + (unrealized ?? 0);
  // Holding, partly out, or fully out.
  const status = soldShare >= 0.98 ? "closed" : sold > 0 ? "partial" : "open";
  return {
    status,
    open: status !== "closed",
    remaining,
    soldShare: Math.round(soldShare * 100) / 100,
    realized: round2(realized),
    unrealized: unrealized == null ? null : round2(unrealized),
    total: round2(total),
    pct: p.spent ? Math.round((total / p.spent) * 1000) / 10 : null,
    valueNow: valueNow == null ? null : round2(valueNow),
  };
}
const round2 = (x) => Math.round(x * 100) / 100;

export function summarise(positions) {
  const closed = positions.filter((p) => p.sold > 0 && p.spent > 0);
  const wins = closed.filter((p) => p.received > p.spent);
  const holdTimes = closed.map((p) => p.lastSell - p.firstBuy).filter((x) => x > 0);
  const snipes = positions.filter((p) => p.secondsAfterLaunch != null && p.secondsAfterLaunch <= WALLET_SETTINGS.sniperSec);
  const flips = closed.filter((p) => p.lastSell - p.firstBuy <= WALLET_SETTINGS.quickFlipSec);
  const known = positions.filter((p) => p.dead != null);
  const dead = known.filter((p) => p.dead);
  const stillHolding = positions.filter((p) => p.sold === 0 && p.spent > 0);

  // How much of their money went in during launch minutes. Count alone hides this:
  // two first-minute buys can be most of what a wallet ever spends.
  const totalSpent = sum(positions.map((p) => p.spent));
  const earlySpent = sum(snipes.map((p) => p.spent));
  const biggest = [...positions].sort((a, b) => b.spent - a.spent)[0];

  const pnls = positions.map((p) => ({ p, pnl: positionPnl(p) }));
  const ranked = [...pnls].sort((a, b) => b.pnl.total - a.pnl.total);
  const label = (x) => x && ({ mint: x.p.mint, symbol: x.p.symbol || "", total: x.pnl.total, pct: x.pnl.pct });

  return {
    realizedPnl: round2(sum(pnls.map((x) => x.pnl.realized))),
    unrealizedPnl: pnls.some((x) => x.pnl.unrealized != null)
      ? round2(sum(pnls.map((x) => x.pnl.unrealized ?? 0))) : null,
    totalPnl: round2(sum(pnls.map((x) => x.pnl.total))),
    openPositions: pnls.filter((x) => x.pnl.status === "open").length,
    partialPositions: pnls.filter((x) => x.pnl.status === "partial").length,
    closedPositions: pnls.filter((x) => x.pnl.status === "closed").length,
    bestTrade: label(ranked[0]),
    worstTrade: label(ranked[ranked.length - 1]),
    earlySpendShare: totalSpent ? earlySpent / totalSpent : 0,
    earlySpentSol: Math.round(earlySpent * 100) / 100,
    biggestWasEarly: !!(biggest && biggest.secondsAfterLaunch != null && biggest.secondsAfterLaunch <= WALLET_SETTINGS.sniperSec),
    tokens: positions.length,
    closed: closed.length,
    winRate: closed.length ? wins.length / closed.length : null,
    netSol: Math.round((sum(positions.map((p) => p.received - p.spent))) * 100) / 100,
    medianHoldSec: holdTimes.length ? Math.round(median(holdTimes)) : null,
    sniperRate: positions.length ? snipes.length / positions.length : 0,
    snipes: snipes.length,
    flipRate: closed.length ? flips.length / closed.length : 0,
    deadRate: known.length >= 3 ? dead.length / known.length : null,
    deadKnown: known.length,
    holdingNow: stillHolding.length,
    biggestSpendSol: Math.round(Math.max(0, ...positions.map((p) => p.spent)) * 100) / 100,
  };
}

// One plain sentence for what kind of trader this is.
export function describeWallet(s, bot = { signs: [] }) {
  if (bot.isBot) return { label: "Bot", tone: "bad" };
  if (s.tokens < WALLET_SETTINGS.minTokens) return { label: "Too little history", tone: "unknown" };
  if (s.sniperRate >= WALLET_SETTINGS.sniperHeavy && s.flipRate >= 0.5)
    return { label: "Sniper", tone: "bad" };
  if (s.snipes >= 2 && (s.earlySpendShare >= 0.4 || s.biggestWasEarly))
    return { label: "Big early bets", tone: "mixed" };
  if (s.deadRate != null && s.deadRate >= WALLET_SETTINGS.deadHeavy && s.sniperRate >= 0.15)
    return { label: "Launch farmer", tone: "bad" };
  if (s.medianHoldSec != null && s.medianHoldSec <= WALLET_SETTINGS.quickFlipSec)
    return { label: "Fast scalper", tone: "mixed" };
  if (s.medianHoldSec != null && s.medianHoldSec >= 24 * 3600)
    return { label: "Holder", tone: "good" };
  return { label: "Active trader", tone: "mixed" };
}

export function walletNotes(s, bot = { signs: [] }) {
  const notes = [];
  if (bot.signs.length)
    notes.push({
      tone: bot.isBot ? "bad" : "mixed",
      text: `Looks automated: ${bot.signs.join(", ")}.` +
        (bot.isBot ? " Copying a bot copies its losses too, and it can change its script tomorrow." : ""),
    });
  if (s.tokens < WALLET_SETTINGS.minTokens) {
    notes.push({ tone: "unknown", text: `Only ${s.tokens} coins in the history Lynx can read, so there's nothing solid to say yet.` });
    return notes;
  }
  if (s.sniperRate >= WALLET_SETTINGS.sniperHeavy)
    notes.push({ tone: "bad", text: `Bought within a minute of launch on ${pct(s.sniperRate)} of their coins (${s.snipes}). Copying them puts you in after the part they profit from.` });
  else if (s.snipes > 0)
    notes.push({ tone: "mixed", text: `Was in the first minute on ${s.snipes} of ${s.tokens} coins.` });
  if (s.snipes >= 2 && (s.earlySpendShare >= 0.4 || s.biggestWasEarly))
    notes.push({
      tone: "bad",
      text: `${pct(s.earlySpendShare)} of everything they spent (${s.earlySpentSol} SOL) went in during the first minute of a launch` +
        (s.biggestWasEarly ? ", including their biggest position" : "") +
        ". Sizing up only when it's that early is what informed money looks like, or a very fast sniper. Either way, you can't get their price.",
    });

  if (s.medianHoldSec != null) {
    const mins = Math.round(s.medianHoldSec / 60);
    notes.push({
      tone: mins <= 5 ? "bad" : mins <= 60 ? "mixed" : "good",
      text: mins < 60
        ? `Typically out in ${Math.max(1, mins)} minutes. If you copy the buy and miss the sell, you're the exit.`
        : `Typically holds ${Math.round(mins / 60)} hours, so there's time to react to their exit.`,
    });
  }
  if (s.deadRate != null)
    notes.push({
      tone: s.deadRate >= WALLET_SETTINGS.deadHeavy ? "bad" : s.deadRate >= 0.3 ? "mixed" : "good",
      text: `${pct(s.deadRate)} of the coins they bought are dead now (${s.deadKnown} checked).`,
    });
  if (s.winRate != null)
    notes.push({
      tone: s.winRate >= 0.5 ? "good" : s.winRate >= 0.35 ? "mixed" : "bad",
      text: `They came out ahead on ${pct(s.winRate)} of the ${s.closed} positions they've closed.`,
    });
  if (s.netSol !== 0)
    notes.push({
      tone: s.netSol > 0 ? "good" : "bad",
      text: `Across the history Lynx read, they're ${s.netSol > 0 ? "up" : "down"} about ${Math.abs(s.netSol)} SOL.`,
    });
  if (s.holdingNow)
    notes.push({ tone: "neutral", text: `Still holding ${s.holdingNow} of those coins.` });
  return notes;
}

// Should you copy this wallet? The honest version.
export function copyVerdict(s, bot = { signs: [] }) {
  const kind = describeWallet(s, bot);
  if (kind.label === "Bot")
    return {
      verdict: "avoid", headline: "This is a bot, not a trader",
      advice: `It trades on a script (${bot.signs.slice(0, 2).join(", ")}). There's no judgement to copy, and it can stop or reverse without warning.`,
    };
  if (kind.tone === "unknown")
    return { verdict: "unknown", headline: "Not enough history to judge", advice: "Lynx could only read a few of this wallet's trades." };
  if (kind.label === "Sniper")
    return {
      verdict: "avoid", headline: "Copying this wallet is a losing trade",
      advice: "They buy in the first seconds and sell into the people who copy them. By the time you see the buy, you're paying their exit price.",
    };
  if (kind.label === "Launch farmer")
    return {
      verdict: "avoid", headline: "This wallet farms launches",
      advice: "Most of what they buy is dead now, and they're early on it. That's a volume game, not a call you can follow.",
    };
  if (kind.label === "Big early bets")
    return {
      verdict: "risky", headline: "Their big money goes in at launch",
      advice: "Most of what they spend lands in the first minute, at prices you can't reach. Following their later trades is fine; chasing their launch buys means buying what they're selling.",
    };
  if (kind.label === "Fast scalper")
    return {
      verdict: "risky", headline: "Fast hands: copy the exit or don't copy at all",
      advice: "They're usually out within minutes. Following the buy without following the sell is how copy traders lose.",
    };
  if (kind.label === "Holder")
    return {
      verdict: "clear", headline: "Slow enough to follow",
      advice: "They hold long enough that you'd have time to react when they leave. Set an alert on the wallet anyway.",
    };
  return {
    verdict: "risky", headline: "Ordinary trader, mixed record",
    advice: "Nothing alarming, nothing special. Watch their exits rather than their entries.",
  };
}
