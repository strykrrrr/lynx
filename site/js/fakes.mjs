// Practice coins: made-up data that shows what each kind of rug looks like.
import { currentBalances } from "./engine.mjs";

const SUPPLY = 1_000_000_000;
const PRICE = 3e-7;          // SOL per token, flat for simplicity
const T0 = 1_760_000_000;    // launch time
const DAY = 86_400;

// small seeded random generator so practice coins look the same every time
function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    random: next,
    uniform: (lo, hi) => lo + (hi - lo) * next(),
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    choice: (arr) => arr[Math.floor(next() * arr.length)],
    sample: (arr, k) => {
      const a = [...arr];
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
      }
      return a.slice(0, k);
    },
  };
}

class FakeCoin {
  constructor(mint, dev, symbol, name, ageSec = DAY) {
    this.d = {
      mint, chain: "solana", name, symbol, totalSupply: SUPPLY, devWallet: dev,
      launchSlot: 100, launchTs: T0, nowTs: T0 + ageSec,
      mintAuthority: null, freezeAuthority: null,
      trades: [], transfers: [], holders: [], funders: {},
      pastLaunches: null, exclude: [], market: null,
    };
    this.n = 0;
  }
  slot(ts) { return 100 + (ts - T0) * 2; }
  trade(wallet, side, tokens, ts, sol = null, fee = 0.0005) {
    this.d.trades.push({
      sig: `sig${++this.n}`, wallet, ts, slot: this.slot(ts), side,
      tokenAmount: tokens, solAmount: sol ?? tokens * PRICE, feeSol: fee,
    });
  }
  transfer(src, dst, amount, ts) {
    this.d.transfers.push({ sig: `sig${++this.n}`, ts, slot: this.slot(ts), src, dst, amount });
  }
  finish(market = null) {
    const { bal } = currentBalances(this.d);
    let held = 0;
    for (const v of bal.values()) held += v;
    bal.set("POOL", SUPPLY - held);        // unbought tokens sit in the pool
    this.d.exclude.push("POOL");
    this.d.holders = [...bal.entries()]
      .filter(([, a]) => a > 0)
      .map(([wallet, amount]) => ({ wallet, amount }))
      .sort((a, b) => b.amount - a.amount);
    this.d.market = market;
    return this.d;
  }
}

function organic(coin, r, start, n = 40, window = 3000) {
  for (let i = 0; i < n; i++) {
    const w = `human${i}`;
    const t = start + r.int(0, window);
    const amt = (r.choice([0.1, 0.2, 0.5, 1, 2]) * r.uniform(0.8, 1.3)) / PRICE;
    coin.trade(w, "buy", amt, t, null, r.uniform(0.0005, 0.01));
    if (r.random() < 0.4)
      coin.trade(w, "sell", amt * r.uniform(0.3, 1), t + r.int(600, 4000), null, r.uniform(0.0005, 0.01));
  }
}

// ---- fake social data --------------------------------------------------------
const NOW = T0 + DAY;
function post(id, text, ts, author) {
  return { id: String(id), text, createdTs: ts, author };
}
function person(id, ageDays, followers, following, description = "trader") {
  return { id: `u${id}`, username: `user${id}`, createdTs: NOW - ageDays * DAY, followers, following, description };
}
function raidPosts(r, n, start) {
  const lines = [
    "this is the next 100x gem dont miss it send it now before it moons",
    "this is the next 100x gem dont miss it send it now before it moons 🚀",
    "next 100x gem right here dont miss it send it now before it moons",
  ];
  return Array.from({ length: n }, (_, i) =>
    post(`raid${i}`, `${r.choice(lines)} $SLOWRUG`, start + r.int(0, 400),
      person(`raid${i}`, r.int(1, 20), r.int(0, 30), r.int(800, 3000), "")));
}
function organicPosts(r, n, start, extra = []) {
  const texts = [
    "picked up a small bag, chart looks decent so far",
    "anyone know who is behind this one",
    "community seems active, watching this closely",
    "volume is ok but I want to see a few more days",
    "bought some after work, lets see how it holds up",
    "the art on this is actually pretty good",
    "holding through the dip, not selling yet",
    "saw this on my timeline, doing some research first",
    "liquidity looks fine for the size of it",
    "their telegram mods answered my question quickly",
    "took profits on half, riding the rest",
    "funny concept, might grab a little",
  ];
  const posts = texts.slice(0, n).map((text, i) =>
    post(`org${i}`, text, start + r.int(0, 20_000),
      person(`org${i}`, r.int(200, 2500), r.int(300, 20_000), r.int(100, 900))));
  return posts.concat(extra);
}

// ---- fake candles ------------------------------------------------------------
// staircase: every minute a little higher, no dips, tiny wicks
function stairCandles(end, minutes, from, to) {
  const out = [];
  const step = Math.pow(to / from, 1 / minutes);
  let p = from;
  for (let i = 0; i < minutes; i++) {
    const o = p, c = p * step;
    out.push({ t: end - (minutes - i) * 60, o, h: c * 1.003, l: o * 0.998, c, v: 1500 });
    p = c;
  }
  return out;
}
// organic: drift up with real dips and wicks
function waveCandles(r, end, minutes, from, to) {
  const out = [];
  let p = from;
  const drift = Math.log(to / from) / minutes;
  for (let i = 0; i < minutes; i++) {
    const wave = 0.03 * Math.sin(i / 7);
    const o = p;
    const c = Math.max(from * 0.2, o * Math.exp(drift + wave + (r.random() - 0.5) * 0.08));
    const h = Math.max(o, c) * (1 + r.uniform(0.005, 0.05));
    const l = Math.min(o, c) * (1 - r.uniform(0.01, 0.08));
    out.push({ t: end - (minutes - i) * 60, o, h, l, c, v: r.uniform(200, 5000) });
    p = c;
  }
  return out;
}
// crash: normal chart, then the floor falls out
function crashCandles(r, end) {
  const before = waveCandles(r, end - 15 * 60, 200, 0.00001, 0.0001);
  let p = before[before.length - 1].c;
  const after = [];
  for (let i = 0; i < 15; i++) {
    const o = p, c = i === 0 ? p * 0.08 : p * r.uniform(0.95, 1.02);
    after.push({ t: end - (15 - i) * 60, o, h: o * 1.001, l: Math.min(o, c) * 0.99, c, v: 800 });
    p = c;
  }
  return before.concat(after);
}

const market = (over = {}) => ({
  listed: true, liquidityUsd: 85_000, marketCapUsd: 900_000, volumeH1Usd: 40_000, buysH1: 100, sellsH1: 80,
  volumeH24Usd: 600_000, txnsH1: 180, txnsH24: 4000, pairCreatedTs: T0, dex: "pumpswap",
  ...over,
});

export function slowRug() {
  const r = rng(7);
  const c = new FakeCoin("PRACTICE-slow-rug", "DEVwallet", "SLOWRUG", "Slow Rug");
  c.d.pastLaunches = Array.from({ length: 14 }, (_, i) => ({ mint: `old${i}`, dead: i !== 0 }));
  c.trade("DEVwallet", "buy", 0.05 * SUPPLY, T0);
  for (let i = 0; i < 6; i++) {
    const w = `bundle${i}`;
    c.d.funders[w] = i === 0 ? "DEVwallet" : "FunderA";
    c.trade(w, "buy", 0.03 * SUPPLY, T0);
  }
  const bots = Array.from({ length: 12 }, (_, i) => `bot${i}`);
  const held = {};
  bots.forEach((b, i) => {
    c.d.funders[b] = "FunderB";
    c.trade(b, "buy", 0.02 * SUPPLY, T0 + 20 + i);
    held[b] = 0.02 * SUPPLY;
  });
  for (let rnd = 0; rnd < 8; rnd++) {
    const ts = T0 + 600 + rnd * 120;
    for (const b of r.sample(bots, 9)) {
      const amt = held[b] * r.uniform(0.075, 0.085);
      held[b] -= amt;
      c.trade(b, "sell", amt, ts + r.int(0, 6), null, 0.000005);
    }
  }
  for (let i = 0; i < 5; i++)
    for (let k = 0; k < 15; k++) {
      const ts = T0 + 300 + k * 90 + i;
      c.trade(`wash${i}`, "buy", 0.487 / PRICE, ts, 0.487, 0.000005);
      c.trade(`wash${i}`, "sell", 0.487 / PRICE, ts + 40, 0.487, 0.000005);
    }
  organic(c, r, T0 + 60);
  c.trade("DEVwallet", "sell", 0.025 * SUPPLY, T0 + 2000);
  c.transfer("DEVwallet", "fresh1", 0.008 * SUPPLY, T0 + 2100);
  c.transfer("DEVwallet", "fresh2", 0.007 * SUPPLY, T0 + 2110);
  c.d.social = {
    links: { twitter: "https://x.com/slowrugcoin", telegram: "https://t.me/slowrugcoin", website: null },
    description: "the next big dog coin on solana",
    xAccount: { username: "slowrugcoin", createdTs: NOW - 4 * DAY, followers: 900, following: 12 },
    telegram: { name: "slowrugcoin", kind: "group", members: 1400 },
    posts: raidPosts(r, 22, NOW - 3000).concat([
      post("w1", "dev bundle still holds 18% of supply, 12 wallets funded from one wallet. check bubblemaps.io before you ape", NOW - 800, person("w1", 900, 5000, 400)),
      post("w2", "avoid, dev sent 30% to fresh wallets. solscan.io shows it clearly", NOW - 700, person("w2", 1200, 8000, 300)),
      post("w3", "slow rug in progress, same wallets selling every 2 min", NOW - 600, person("w3", 700, 2000, 500)),
    ]),
  };
  return c.finish(market({ liquidityUsd: 21_000, marketCapUsd: 1_100_000 }));
}

export function obviousScam() {
  const r = rng(11);
  const c = new FakeCoin("PRACTICE-freeze", "Sketchy", "FREEZE", "Freeze Trap");
  c.d.freezeAuthority = "Sketchy";
  c.d.mintAuthority = "Sketchy";
  c.d.pastLaunches = [];
  organic(c, r, T0 + 30, 60);
  return c.finish(market());
}

export function pulledLiquidity() {
  const r = rng(5);
  const c = new FakeCoin("PRACTICE-pulled", "Puller", "GONE", "Pulled Pool");
  c.d.pastLaunches = [{ mint: "x1", dead: true }, { mint: "x2", dead: true }];
  c.trade("Puller", "buy", 0.03 * SUPPLY, T0);
  organic(c, r, T0 + 30, 50);
  c.d.candles = crashCandles(r, c.d.nowTs);
  return c.finish(market({ liquidityUsd: 12, marketCapUsd: 900, volumeH1Usd: 0, txnsH1: 0 }));
}

export function brandNew() {
  const r = rng(9);
  const c = new FakeCoin("PRACTICE-new", "NewDev", "BABY", "Baby Coin", 720);
  c.d.pastLaunches = [];
  c.trade("NewDev", "buy", 0.01 * SUPPLY, T0);
  organic(c, r, T0 + 10, 6, 500);
  return c.finish(market({ liquidityUsd: 6000, marketCapUsd: 9000, txnsH1: 14, volumeH1Usd: 1500 }));
}

// Dev sold everything and the launch bundle already exited. Normal on
// pump.fun, and not a rug by itself.
export function devExited() {
  const r = rng(21);
  const c = new FakeCoin("PRACTICE-dev-exited", "ExitDev", "EXITED", "Dev Exited");
  c.d.pastLaunches = [{ mint: "e1", dead: false }];
  c.trade("ExitDev", "buy", 0.04 * SUPPLY, T0);
  const early = ["early0", "early1", "early2", "early3"];
  early.forEach((w) => c.trade(w, "buy", 0.075 * SUPPLY, T0));
  organic(c, r, T0 + 30, 120);
  early.forEach((w, i) => c.trade(w, "sell", 0.075 * SUPPLY, T0 + 400 + i * r.int(200, 900)));
  c.trade("ExitDev", "sell", 0.04 * SUPPLY, T0 + 1500);
  c.d.social = {
    links: { twitter: "https://x.com/someartist/status/1900000000000000000", telegram: null, website: null },
    description: "a cat from a viral post",
  };
  return c.finish(market({ liquidityUsd: 24_000, marketCapUsd: 94_000 }));
}

export function clean() {
  const r = rng(3);
  const c = new FakeCoin("PRACTICE-clean", "GoodDev", "CLEAN", "Clean Coin");
  c.d.pastLaunches = [{ mint: "p1", dead: false }, { mint: "p2", dead: false }];
  c.trade("GoodDev", "buy", 0.02 * SUPPLY, T0);
  organic(c, r, T0 + 30, 120);
  c.d.candles = waveCandles(rng(4), c.d.nowTs, 300, 0.00003, 0.0009);
  c.d.social = {
    links: { twitter: "https://x.com/cleancoin", telegram: "https://t.me/cleancoin", website: "https://cleancoin.xyz" },
    description: "an ai agent that reviews memes",
    website: { domain: "cleancoin.xyz", freeHost: false, registeredTs: NOW - 60 * DAY, reachable: true,
      title: "Clean Coin", mentionsMint: true, otherMints: [] },
    xAccount: { username: "cleancoin", createdTs: NOW - 90 * DAY, followers: 12_000, following: 140 },
    telegram: { name: "cleancoin", kind: "group", members: 5200 },
    posts: organicPosts(r, 10, NOW - 30_000, [
      post("f1", "this is a scam, stay away clowns", NOW - 900, person("f1", 400, 800, 400)),
      post("f2", "total rug incoming, dead coin", NOW - 800, person("f2", 300, 500, 300)),
      post("f3", "garbage coin, ngmi if you hold this trash", NOW - 700, person("f3", 500, 900, 200)),
      post("f4", "dev is going to dump on you", NOW - 600, person("f4", 600, 1000, 400)),
      post("f5", "rug. stay away", NOW - 500, person("f5", 800, 1200, 300)),
    ]),
  };
  return c.finish(market());
}

// Brand copy pumped by bots: launch bundle split into many wallets,
// thousands of tiny min-fee trades, big market cap on little money.
export function fakePump() {
  const r = rng(33);
  const c = new FakeCoin("PRACTICE-fake-pump", "BrandDev", "Amazon", "Amazon", 36 * 60);
  c.d.pastLaunches = [];
  const launch = Array.from({ length: 10 }, (_, i) => `launch${i}`);
  launch.forEach((w) => c.trade(w, "buy", 0.08 * SUPPLY, T0, null, 0.000005));
  // each launch wallet splits its bag across 20 fresh wallets
  launch.forEach((w, i) => {
    for (let k = 0; k < 20; k++) c.transfer(w, `split${i}_${k}`, 0.004 * SUPPLY, T0 + 30 + i * 10 + k);
  });
  // bots: many fresh wallets, one tiny trade each, minimum fee
  for (let i = 0; i < 400; i++) {
    const side = r.random() < 0.55 ? "buy" : "sell";
    const sol = r.uniform(0.004, 0.018);
    const w = side === "buy" ? `mbot${i}` : `split${i % 10}_${i % 20}`;
    c.trade(w, side, sol / PRICE, T0 + 60 + i * 5, sol, 0.000005);
  }
  c.d.social = { links: {}, description: "Where customer obsession meets invention." };
  c.d.candles = stairCandles(c.d.nowTs, 34, 0.00001, 0.00249);
  return c.finish(market({
    liquidityUsd: 127_800, marketCapUsd: 2_400_000, volumeH1Usd: 64_700,
    volumeH24Usd: 64_700, txnsH1: 19_099, txnsH24: 19_099, buysH1: 10_328, sellsH1: 8_771,
  }));
}

// Real-looking coin, but its website promotes a different contract.
export function copycat() {
  const coin = clean();
  coin.mint = "PRACTICE-copycatpump";
  coin.symbol = "CLEAN";
  coin.name = "Clean Coin (copy)";
  coin.social = {
    ...coin.social,
    website: { ...coin.social.website, mentionsMint: false,
      otherMints: ["9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFinpump"] },
    xAccount: null,
    posts: null,
  };
  return coin;
}

// Healthy-looking coin whose price is falling off a cliff right now,
// with a reward-token pitch in the post it links to.
export function dumpingNow() {
  const r = rng(61);
  const c = new FakeCoin("PRACTICE-dumping", "XDev", "XBT", "XBT");
  c.d.pastLaunches = [{ mint: "d1", dead: false }];
  c.trade("XDev", "buy", 0.02 * SUPPLY, T0);
  organic(c, r, T0 + 30, 120);
  // the drop itself: lots of different people taking profit, no launch wallets
  const dropStart = c.d.nowTs - 6 * 60;
  for (let i = 0; i < 28; i++)
    c.trade(`seller${i}`, "sell", r.uniform(0.001, 0.004) * SUPPLY, dropStart + i * 12, r.uniform(0.3, 1.2));
  for (let i = 0; i < 8; i++)
    c.trade(`dipbuyer${i}`, "buy", r.uniform(0.001, 0.003) * SUPPLY, dropStart + 60 + i * 30, r.uniform(0.2, 0.9));

  const candles = waveCandles(rng(62), c.d.nowTs - 6 * 60, 150, 0.0002, 0.0003);
  let p = candles[candles.length - 1].c;
  for (let i = 0; i < 6; i++) {
    const o = p, cl = p * 0.8;
    candles.push({ t: c.d.nowTs - (6 - i) * 60, o, h: o * 1.01, l: cl * 0.98, c: cl, v: 4000 });
    p = cl;
  }
  c.d.candles = candles;
  c.d.social = {
    links: { twitter: "https://x.com/xbtcult/status/1", telegram: null, website: null },
    description: "Launched on a Discord server",
    xPost: { author: "XBT CULT", text: "$20 wasn't enough for a whole $BTC, so $XBT exists instead. Hold it, and $BTC gets paid out to you. Instant passive income, without lifting a finger." },
  };
  return c.finish(market());
}

// Same 60% drop as a normal sell-off, but the launch wallets are the ones selling.
export function softRug() {
  const r = rng(83);
  const c = new FakeCoin("PRACTICE-soft-rug", "SoftDev", "SOFT", "Soft Rug");
  c.d.pastLaunches = [{ mint: "s1", dead: true }, { mint: "s2", dead: true }];
  const launch = Array.from({ length: 6 }, (_, i) => `insider${i}`);
  c.trade("SoftDev", "buy", 0.03 * SUPPLY, T0, 9);
  launch.forEach((w, i) => {
    c.d.funders[w] = "InsiderFunder";
    c.trade(w, "buy", 0.04 * SUPPLY, T0, 12);
  });
  organic(c, r, T0 + 60, 120);
  // the drop: insiders unload, a few humans follow
  const dropStart = c.d.nowTs - 12 * 60;
  launch.forEach((w, i) => c.trade(w, "sell", 0.035 * SUPPLY, dropStart + i * 40, 11));
  c.trade("SoftDev", "sell", 0.02 * SUPPLY, dropStart + 200, 6);
  for (let i = 0; i < 5; i++) c.trade(`human${i}`, "sell", 0.002 * SUPPLY, dropStart + 300 + i * 30, 0.6);

  const candles = waveCandles(rng(84), c.d.nowTs - 12 * 60, 160, 0.0002, 0.0004);
  let p = candles[candles.length - 1].c;
  for (let i = 0; i < 12; i++) {
    const o = p, cl = p * 0.9;
    candles.push({ t: c.d.nowTs - (12 - i) * 60, o, h: o * 1.005, l: cl * 0.99, c: cl, v: 3000 });
    p = cl;
  }
  c.d.candles = candles;
  c.d.social = { links: { twitter: "https://x.com/softrugcoin" }, description: "a friendly dog coin" };
  return c.finish(market({ liquidityUsd: 30_000, marketCapUsd: 300_000 }));
}

// 9 minutes old, healthy so far, still on its launch curve. RugCheck's data is thin.
export function tooNew() {
  const r = rng(51);
  const c = new FakeCoin("PRACTICE-too-new", "NewDev2", "STONK", "Stonk Index", 9 * 60);
  c.d.pastLaunches = [];
  c.trade("NewDev2", "buy", 0.01 * SUPPLY, T0);
  organic(c, r, T0 + 20, 80, 500);
  c.d.social = { links: { twitter: "https://x.com/someone/status/1", website: "https://stonk.example" },
    description: "an index of stonks" };
  c.d.launch = { stage: "curve", venue: "raydium launchlab", lpLockedPct: null };
  c.d.rugcheck = { score: 61, rugged: false, holders: 0, incomplete: true,
    risks: [{ name: "Large Amount of LP Unlocked", level: "danger" },
      { name: "High market cap per holder", level: "warn" },
      { name: "Low amount of LP Providers", level: "warn" }] };
  return c.finish(market({ liquidityUsd: 12_400, marketCapUsd: 21_200, volumeH1Usd: 38_400,
    volumeH24Usd: 38_400, txnsH1: 811, buysH1: 503, sellsH1: 308, pairCreatedTs: T0 }));
}

// Bots grind the price up, then someone dumps hard. Over and over.
// 13 minutes old, so Lynx builds its own candles from the trades.
export function pumpDumpCycles() {
  const r = rng(77);
  const c = new FakeCoin("PRACTICE-cycles", "CycleDev", "XMONKEY", "xmonkey", 13 * 60);
  c.d.pastLaunches = [];
  const launch = Array.from({ length: 8 }, (_, i) => `boost${i}`);
  launch.forEach((w) => c.trade(w, "buy", 0.1 * SUPPLY, T0, 8, 0.000005));
  launch.forEach((w, i) => c.trade(w, "sell", 0.1 * SUPPLY, T0 + 120 + i, 8, 0.000005));

  // price walk: smooth bot climbs broken by hard dumps
  let price = 2e-7, ts = T0 + 20;
  const step = (side, mult, wallet, sol) => {
    price *= mult;
    c.trade(wallet, side, sol / price, ts, sol, 0.000005);
    ts += 5;
  };
  const climb = (n, wallets) => {
    for (let i = 0; i < n; i++) step("buy", 1.012, `bot${(wallets + i) % 300}`, r.uniform(0.02, 0.06));
  };
  const dump = (f) => { step("sell", 1 - f, `whale${Math.floor(r.random() * 3)}`, 6); };
  climb(45, 0); dump(0.3); climb(60, 100); dump(0.45); climb(90, 200);

  c.d.social = { links: {}, description: "Fees to a creator via a fee-sharing app" };
  c.d.launch = { stage: "pool", venue: "pumpswap", lpLockedPct: 100 };
  return c.finish(market({
    liquidityUsd: 52_300, marketCapUsd: 417_500, volumeH1Usd: 48_400, volumeH24Usd: 48_400,
    txnsH1: 6_272, buysH1: 3_940, sellsH1: 2_332, pairCreatedTs: T0,
  }));
}

export const PRACTICE = [
  { id: "slow-rug", label: "Slow rug", make: slowRug },
  { id: "freeze", label: "Freeze trap", make: obviousScam },
  { id: "pulled", label: "Pulled liquidity", make: pulledLiquidity },
  { id: "new", label: "Brand new", make: brandNew },
  { id: "dev-exited", label: "Dev already sold", make: devExited },
  { id: "copycat", label: "Copycat", make: copycat },
  { id: "fake-pump", label: "Bot-pumped brand copy", make: fakePump },
  { id: "too-new", label: "Too new to judge", make: tooNew },
  { id: "dumping", label: "Sell-off, not a rug", make: dumpingNow },
  { id: "soft-rug", label: "Soft rug", make: softRug },
  { id: "cycles", label: "Pump and dump cycles", make: pumpDumpCycles },
  { id: "clean", label: "Clean coin", make: clean },
];
