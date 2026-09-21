// Reads the price chart (1-minute candles) and looks for what real buying
// looks like versus a scripted pump.
//
// d.candles: [{ t, o, h, l, c, v }] oldest first, prices in USD

export const CHART_SETTINGS = {
  minCandles: 10,
  pumpGain: 5,             // run-up of 5x or more counts as a pump
  staircaseGreen: 0.8,     // share of green candles in a scripted run
  staircasePullback: 0.12, // biggest dip during a scripted run
  dipSize: 0.15,           // a "real" dip
  crashDrop: 0.8,          // down this much from the high = crashed
  crashRecentMin: 120,     // ...within this many minutes = just rugged
  bigCandleDrop: 0.3,      // one candle losing this much
  dumpCandle: 0.2,         // a candle falling this much splits the chart into climbs
  climbGreen: 0.75,        // a scripted climb is mostly green...
  climbPullback: 0.06,     // ...with almost no dips...
  climbGain: 1.08,         // ...and actually goes up
  tradeCandleSec: 15,      // candle size when building candles from trades
  recentWindow: 15,        // minutes looked at for "dumping right now"
  dumpNow: 0.4,            // fall from the recent high that counts as dumping
  dumpNowCritical: 0.6,
};

const mean = (a) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
const pct = (x) => `${Math.round(x * 100)}%`;
const times = (x) => (x >= 100 ? `${Math.round(x).toLocaleString("en-US")}x` : `${x.toFixed(1)}x`);

// For coins too new for minute candles: build short candles from sampled trades.
// Only the longest stretch without gaps is used, so missing history can't fake a dump.
export function candlesFromTrades(trades, sec = CHART_SETTINGS.tradeCandleSec) {
  const priced = (trades || [])
    .filter((t) => t.tokenAmount > 0 && t.solAmount > 0)
    .map((t) => ({ t: t.ts, p: t.solAmount / t.tokenAmount, v: t.solAmount }))
    .sort((a, b) => a.t - b.t);
  if (!priced.length) return [];
  const runs = [[priced[0]]];
  for (let i = 1; i < priced.length; i++) {
    if (priced[i].t - priced[i - 1].t > 4 * sec) runs.push([]);
    runs[runs.length - 1].push(priced[i]);
  }
  const run = runs.reduce((a, b) => (b.length > a.length ? b : a));
  const buckets = new Map();
  for (const x of run) {
    const k = Math.floor(x.t / sec) * sec;
    const c = buckets.get(k);
    if (!c) buckets.set(k, { t: k, o: x.p, h: x.p, l: x.p, c: x.p, v: x.v });
    else { c.h = Math.max(c.h, x.p); c.l = Math.min(c.l, x.p); c.c = x.p; c.v += x.v; }
  }
  return [...buckets.values()].sort((a, b) => a.t - b.t);
}

function intervalLabel(sec) {
  if (sec >= 50 && sec <= 70) return "one-minute";
  return sec < 60 ? `${sec}-second` : `${Math.round(sec / 60)}-minute`;
}

function rSquared(ys) {
  const n = ys.length;
  if (n < 3) return null;
  const xs = ys.map((_, i) => i);
  const mx = mean(xs), my = mean(ys);
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  return syy === 0 ? 1 : (sxy * sxy) / (sxx * syy);
}

export function analyzeCandles(candles) {
  const cs = (candles || []).filter((c) => c.h > 0 && c.l > 0).sort((a, b) => a.t - b.t);
  if (cs.length < CHART_SETTINGS.minCandles) return null;

  let peakIdx = 0;
  cs.forEach((c, i) => { if (c.h > cs[peakIdx].h) peakIdx = i; });
  let lowIdx = 0;
  for (let i = 0; i <= peakIdx; i++) if (cs[i].l < cs[lowIdx].l) lowIdx = i;

  const run = cs.slice(lowIdx, peakIdx + 1);
  const runGain = cs[peakIdx].h / cs[lowIdx].l;
  const green = run.filter((c) => c.c >= c.o).length / (run.length || 1);

  // biggest dip inside the run, and dips that recovered to a new high
  let top = 0, maxPullback = 0, dipsRecovered = 0, inDip = false;
  for (const c of run) {
    if (top > 0) {                       // compare with earlier highs only
      const pb = 1 - c.l / top;
      maxPullback = Math.max(maxPullback, pb);
      if (pb >= CHART_SETTINGS.dipSize) inDip = true;
    }
    if (c.h > top) {
      if (inDip) dipsRecovered++;
      inDip = false;
      top = c.h;
    }
  }

  const straightness = rSquared(run.map((c) => Math.log(c.c)));
  const lowerWick = mean(cs.map((c) => (c.h - c.l > 0 ? (Math.min(c.o, c.c) - c.l) / (c.h - c.l) : 0)));
  const last = cs[cs.length - 1];
  const dropFromPeak = 1 - last.c / cs[peakIdx].h;
  const minutesSincePeak = Math.round((last.t - cs[peakIdx].t) / 60);
  let worstCandle = 0;
  for (const c of cs) worstCandle = Math.max(worstCandle, 1 - c.l / c.o, 1 - c.c / c.o);

  // what happened in the last few minutes
  const recent = cs.slice(-CHART_SETTINGS.recentWindow);
  let recentHighIdx = 0;
  recent.forEach((c, i) => { if (c.h > recent[recentHighIdx].h) recentHighIdx = i; });
  const dropNow = 1 - last.c / recent[recentHighIdx].h;
  const dumpMinutes = Math.max(1, Math.round((last.t - recent[recentHighIdx].t) / 60));

  // split the chart at dump candles and look at each climb in between
  const dumpIdx = [];
  cs.forEach((c, i) => { if (1 - Math.min(c.l, c.c) / c.o >= CHART_SETTINGS.dumpCandle) dumpIdx.push(i); });
  const pieces = [];
  let from = 0;
  for (const i of dumpIdx) { if (i > from) pieces.push(cs.slice(from, i)); from = i + 1; }
  if (from < cs.length) pieces.push(cs.slice(from));
  const scripted = (seg) => {
    if (seg.length < 3) return false;
    const green = seg.filter((c) => c.c >= c.o).length / seg.length;
    let top = 0, pb = 0;
    for (const c of seg) { if (top > 0) pb = Math.max(pb, 1 - c.l / top); top = Math.max(top, c.h); }
    const gain = seg[seg.length - 1].c / seg[0].o;
    return green >= CHART_SETTINGS.climbGreen && pb < CHART_SETTINGS.climbPullback && gain >= CHART_SETTINGS.climbGain;
  };
  let cycles = 0;
  from = 0;
  for (const i of dumpIdx) {
    const before = cs.slice(from, i);
    if (scripted(before)) cycles++;
    from = i + 1;
  }
  const climbingAgain = pieces.length > 1 && scripted(pieces[pieces.length - 1]);
  const gaps = cs.slice(1).map((c, i) => c.t - cs[i].t).sort((a, b) => a - b);
  const interval = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 60;

  // did the price come back after its deepest dip?
  let deepIdx = 0, runningHigh = 0, deepest = 0;
  cs.forEach((c, i) => {
    if (runningHigh > 0 && 1 - c.l / runningHigh > deepest) { deepest = 1 - c.l / runningHigh; deepIdx = i; }
    runningHigh = Math.max(runningHigh, c.h);
  });
  const afterDip = cs.slice(deepIdx);
  const preDipHigh = Math.max(...cs.slice(0, deepIdx + 1).map((c) => c.h), cs[0].h);
  const recoveredShare = afterDip.length ? Math.max(...afterDip.map((c) => c.h)) / preDipHigh : 0;
  const recovered = deepest >= 0.2 && recoveredShare >= 0.8;

  const staircase =
    runGain >= CHART_SETTINGS.pumpGain &&
    run.length >= 6 &&
    green >= CHART_SETTINGS.staircaseGreen &&
    maxPullback < CHART_SETTINGS.staircasePullback;

  // sparkline: at most 120 closes
  const step = Math.max(1, Math.ceil(cs.length / 120));
  const points = cs.filter((_, i) => i % step === 0 || i === cs.length - 1).map((c) => c.c);

  return {
    candles: cs.length,
    minutes: Math.round((last.t - cs[0].t) / 60) + 1,
    runGain, runMinutes: Math.round((cs[peakIdx].t - cs[lowIdx].t) / 60),
    green, maxPullback, dipsRecovered, straightness, lowerWick,
    dropFromPeak, minutesSincePeak, worstCandle, staircase, dropNow, dumpMinutes,
    peakTs: cs[peakIdx].t, lastTs: last.t,
    cycles, climbingAgain, dumps: dumpIdx.length, interval,
    deepestDip: deepest, recovered, recoveredShare,
    points, peakIndex: Math.floor(peakIdx / step),
  };
}

const chartCache = new WeakMap();

// One analysis per scan, shared by the chart and sell-off checks.
export function chartOf(d) {
  if (chartCache.has(d)) return chartCache.get(d);
  const a = analyzeCandles(d.candles);
  chartCache.set(d, a);
  return a;
}

export function checkChart(d, newResult, { CRITICAL, HIGH, WATCH }) {
  const r = newResult("Chart");
  const a = chartOf(d);
  if (!a) {
    r.lines.push(d.candles ? "Not enough chart history yet" : "Chart data unavailable");
    return r;
  }
  r.metrics = a;
  r.lines.push(`Read ${a.candles} ${intervalLabel(a.interval)} candles${d.candlesFromTrades ? " built from recent trades" : ""}`);
  if (a.runGain >= 1.5)
    r.lines.push(`Biggest run: ${times(a.runGain)} in ${a.runMinutes} minutes, ${pct(a.green)} green candles, deepest dip ${pct(a.maxPullback)}`);
  r.lines.push(`${a.dipsRecovered} dip${a.dipsRecovered === 1 ? "" : "s"} of ${pct(CHART_SETTINGS.dipSize)} or more that recovered`);
  if (a.dropFromPeak > 0.05) r.lines.push(`Now ${pct(a.dropFromPeak)} below its high`);
  if (a.deepestDip >= 0.2)
    r.lines.push(a.recovered
      ? `Deepest dip was ${pct(a.deepestDip)} and the price came back from it`
      : `Deepest dip was ${pct(a.deepestDip)} and it hasn't recovered`);

  if (a.dumps) r.lines.push(`${a.dumps} sharp dump candle${a.dumps === 1 ? "" : "s"}, ${a.cycles} after a smooth scripted climb`);
  let risk = 0;
  if (a.cycles >= 2) {
    risk = 1;
    r.banner(CRITICAL, "Repeating pump and dump",
      `The price is pushed up smoothly and then dumped hard, over and over (${a.cycles} times so far). ` +
      "That's a group farming buyers, not real demand.", "pump-dump-cycles");
  } else if (a.cycles === 1 && a.climbingAgain) {
    risk = Math.max(risk, 0.85);
    r.banner(HIGH, "Scripted climb after a dump",
      "The price was pushed up, dumped, and is now being pushed up the same way again. The next dump may be coming.",
      "pump-dump-cycles");
  }
  if (a.staircase) {
    risk = Math.max(risk, 0.85);
    r.banner(HIGH, "Straight-line pump",
      `The price went up ${times(a.runGain)} in ${a.runMinutes} minutes with almost no dips. ` +
      "Real buying is messier. This usually means one group is pushing the price up to sell into buyers.",
      "staircase");
  }
  if (a.dropFromPeak >= CHART_SETTINGS.crashDrop) {
    if (a.minutesSincePeak <= CHART_SETTINGS.crashRecentMin) {
      risk = Math.max(risk, 0.85);
      // whether this is a rug or just heavy selling is decided by the sell-off check
      r.banner(HIGH, "Crashed from its high",
        `The price fell ${pct(a.dropFromPeak)} from its high in the last ${a.minutesSincePeak} minutes.`, "crashed");
    } else {
      risk = Math.max(risk, 0.5);
      r.banner(WATCH, "Far below its high", `The price is ${pct(a.dropFromPeak)} below its all-time high.`, "crashed");
    }
  } else if (a.dropNow >= CHART_SETTINGS.dumpNow) {
    risk = Math.max(risk, a.dropNow >= CHART_SETTINGS.dumpNowCritical ? 0.8 : 0.6);
    r.banner(HIGH, "Falling right now",
      `The price fell ${pct(a.dropNow)} in the last ${a.dumpMinutes} minute${a.dumpMinutes === 1 ? "" : "s"}.`,
      "dumping");
  } else if (a.worstCandle >= CHART_SETTINGS.bigCandleDrop && !a.cycles) {
    risk = Math.max(risk, 0.7);
    r.banner(HIGH, "One huge dump candle",
      `The price dropped ${pct(a.worstCandle)} inside a single minute. Someone sold a very big bag at once.`, "dump-candle");
  }
  r.risk = risk;
  return r;
}
