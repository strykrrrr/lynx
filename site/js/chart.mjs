// Reads the price chart (1-minute candles) and looks for what real buying
// looks like versus a scripted pump.
//
// d.candles: [{ t, o, h, l, c, v }] oldest first, prices in USD

export const CHART_SETTINGS = {
  minCandles: 15,
  pumpGain: 5,             // run-up of 5x or more counts as a pump
  staircaseGreen: 0.8,     // share of green candles in a scripted run
  staircasePullback: 0.12, // biggest dip during a scripted run
  dipSize: 0.15,           // a "real" dip
  crashDrop: 0.8,          // down this much from the high = crashed
  crashRecentMin: 120,     // ...within this many minutes = just rugged
  bigCandleDrop: 0.5,      // one candle losing this much
  recentWindow: 15,        // minutes looked at for "dumping right now"
  dumpNow: 0.4,            // fall from the recent high that counts as dumping
  dumpNowCritical: 0.6,
};

const mean = (a) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
const pct = (x) => `${Math.round(x * 100)}%`;
const times = (x) => (x >= 100 ? `${Math.round(x).toLocaleString("en-US")}x` : `${x.toFixed(1)}x`);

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
    points, peakIndex: Math.floor(peakIdx / step),
  };
}

export function checkChart(d, newResult, { CRITICAL, HIGH, WATCH }) {
  const r = newResult("Chart");
  const a = analyzeCandles(d.candles);
  if (!a) {
    r.lines.push(d.candles ? "Not enough chart history yet" : "Chart data unavailable");
    return r;
  }
  r.metrics = a;
  r.lines.push(`Read ${a.candles} one-minute candles`);
  if (a.runGain >= 1.5)
    r.lines.push(`Biggest run: ${times(a.runGain)} in ${a.runMinutes} minutes, ${pct(a.green)} green candles, deepest dip ${pct(a.maxPullback)}`);
  r.lines.push(`${a.dipsRecovered} dip${a.dipsRecovered === 1 ? "" : "s"} of ${pct(CHART_SETTINGS.dipSize)} or more that recovered`);
  if (a.dropFromPeak > 0.05) r.lines.push(`Now ${pct(a.dropFromPeak)} below its high`);

  let risk = 0;
  if (a.staircase) {
    risk = Math.max(risk, 0.85);
    r.banner(HIGH, "Straight-line pump",
      `The price went up ${times(a.runGain)} in ${a.runMinutes} minutes with almost no dips. ` +
      "Real buying is messier. This usually means one group is pushing the price up to sell into buyers.",
      "staircase");
  }
  if (a.dropFromPeak >= CHART_SETTINGS.crashDrop) {
    if (a.minutesSincePeak <= CHART_SETTINGS.crashRecentMin) {
      risk = 1;
      r.banner(CRITICAL, "Already crashed",
        `The price fell ${pct(a.dropFromPeak)} from its high in the last ${a.minutesSincePeak} minutes.`, "crashed");
    } else {
      risk = Math.max(risk, 0.5);
      r.banner(WATCH, "Far below its high", `The price is ${pct(a.dropFromPeak)} below its all-time high.`, "crashed");
    }
  } else if (a.dropNow >= CHART_SETTINGS.dumpNow) {
    const severe = a.dropNow >= CHART_SETTINGS.dumpNowCritical;
    risk = Math.max(risk, severe ? 1 : 0.8);
    r.banner(severe ? CRITICAL : HIGH, "Dumping right now",
      `The price fell ${pct(a.dropNow)} in the last ${a.dumpMinutes} minute${a.dumpMinutes === 1 ? "" : "s"}. ` +
      "Someone is selling hard, and buying now means catching the fall.", "dumping");
  } else if (a.worstCandle >= CHART_SETTINGS.bigCandleDrop) {
    risk = Math.max(risk, 0.7);
    r.banner(HIGH, "One huge dump candle",
      `The price dropped ${pct(a.worstCandle)} inside a single minute. Someone sold a very big bag at once.`, "dump-candle");
  }
  r.risk = risk;
  return r;
}
