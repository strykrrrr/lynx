// Storage for the public record and Telegram watchlists, on Netlify Blobs.
// Everything fails soft: if storage isn't available, scans still work.
// Loaded lazily: if the package isn't installed, scanning still works and the
// record just stays empty.
let getStore = null;
let loaded = false;
async function loadBlobs() {
  if (loaded) return getStore;
  loaded = true;
  try { ({ getStore } = await import("@netlify/blobs")); }
  catch { getStore = null; }
  return getStore;
}

const INDEX_KEY = "index/recent.json";
const MAX_INDEX = 800;
const RUG_DROP = 0.9;          // price down this much = rugged
const DEAD_LIQUIDITY = 500;    // or the pool is basically empty
const FOLLOWUP_AFTER_MS = 24 * 60 * 60 * 1000;

let store;
async function blobs() {
  if (store !== undefined) return store;
  const open = await loadBlobs();
  if (!open) { store = null; return null; }
  try { store = open({ name: "lynx", consistency: "strong" }); }
  catch { store = null; }
  return store;
}

export async function storageWorks() {
  return !!(await blobs());
}

async function readJson(key, fallback) {
  const s = await blobs();
  if (!s) return fallback;
  try { return (await s.get(key, { type: "json" })) ?? fallback; }
  catch { return fallback; }
}

async function writeJson(key, value) {
  const s = await blobs();
  if (!s) return false;
  try { await s.setJSON(key, value); return true; }
  catch { return false; }
}

// ---- the record --------------------------------------------------------------
export function entryFromScan(res) {
  const m = res.market || {};
  return {
    mint: res.mint,
    chain: res.chain,
    symbol: res.symbol || "",
    name: res.name || "",
    verdict: res.verdict,
    score: res.score,
    at: res.scannedAt || Math.floor(Date.now() / 1000),
    liquidity: m.liquidityUsd ?? null,
    marketCap: m.marketCapUsd ?? null,
    warnings: (res.banners || []).filter((b) => b.severity !== "watch").map((b) => b.key || b.title),
    outcome: null,      // filled in 24 hours later
    outcomeAt: null,
    outcomeDetail: "",
  };
}

export async function recordScan(res) {
  if (!res || res.cached) return false;
  const list = await readJson(INDEX_KEY, []);
  const day = 24 * 3600;
  // one entry per coin per day, so repeat scans don't flood the record
  const existing = list.find((e) => e.mint === res.mint && (res.scannedAt || 0) - e.at < day);
  if (existing) return false;
  list.unshift(entryFromScan(res));
  return writeJson(INDEX_KEY, list.slice(0, MAX_INDEX));
}

export async function readRecord() {
  return readJson(INDEX_KEY, []);
}

export async function saveRecord(list) {
  return writeJson(INDEX_KEY, list.slice(0, MAX_INDEX));
}

// What actually happened to a coin, judged from its market now.
export function judgeOutcome(entry, pair) {
  if (!pair) return { outcome: "gone", detail: "No market found anymore" };
  const liq = pair.liquidity?.usd ?? null;
  const mcap = pair.marketCap ?? pair.fdv ?? null;
  if (liq != null && liq < DEAD_LIQUIDITY) return { outcome: "rugged", detail: "Liquidity is gone" };
  if (entry.marketCap && mcap != null && mcap <= entry.marketCap * (1 - RUG_DROP))
    return { outcome: "rugged", detail: `Market cap fell ${Math.round((1 - mcap / entry.marketCap) * 100)}%` };
  return { outcome: "alive", detail: mcap ? `Still trading at ${Math.round(mcap).toLocaleString("en-US")} market cap` : "Still trading" };
}

export function dueForFollowup(list, now = Date.now()) {
  return list.filter((e) => !e.outcome && now - e.at * 1000 >= FOLLOWUP_AFTER_MS);
}

// Hit rate: of the coins Lynx warned about, how many actually died,
// and of the ones it cleared, how many died anyway.
export function stats(list) {
  const done = list.filter((e) => e.outcome && e.outcome !== "alive-pending");
  const warned = done.filter((e) => e.verdict === "avoid" || e.verdict === "risky");
  const cleared = done.filter((e) => e.verdict === "clear" || e.verdict === "organic");
  const rugged = (xs) => xs.filter((e) => e.outcome === "rugged" || e.outcome === "gone").length;
  return {
    scans: list.length,
    followedUp: done.length,
    warned: warned.length,
    warnedRugged: rugged(warned),
    cleared: cleared.length,
    clearedRugged: rugged(cleared),
    caught: warned.length ? Math.round((rugged(warned) / warned.length) * 100) : null,
    missed: cleared.length ? Math.round((rugged(cleared) / cleared.length) * 100) : null,
  };
}

// ---- insiders: wallets that keep appearing in launch blocks ---------------------
const INSIDER_KEY = "index/insiders.json";
const MAX_INSIDERS = 400;
const COINS_KEPT = 12;

export async function recordInsiders(res) {
  if (!res || res.cached || !Array.isArray(res.earlyWallets) || !res.earlyWallets.length) return false;
  const all = await readJson(INSIDER_KEY, {});
  const now = Math.floor(Date.now() / 1000);
  for (const w of res.earlyWallets) {
    // keep anyone who caught a runner cheaply, plus meaningful launch positions
    if (!w.caughtRunner && w.share < 0.005) continue;
    const entry = all[w.wallet] || { wallet: w.wallet, root: w.root || w.wallet, coins: [], firstSeen: now };
    if (w.root) entry.root = w.root;
    if (entry.coins.some((c) => c.mint === res.mint)) continue;
    entry.coins.unshift({
      mint: res.mint, symbol: res.symbol || "", at: now,
      share: Math.round(w.share * 1000) / 1000,
      soldShare: Math.round(w.soldShare * 1000) / 1000,
      stillHolds: Math.round(w.stillHolds * 1000) / 1000,
      verdict: res.verdict, isDev: w.isDev,
      profitSol: w.profitSol ?? 0,
      collapsed: !!w.collapsed,
      exitedBeforeCrash: !!w.exitedBeforeCrash,
      minutesBeforeTurn: w.minutesBeforeTurn ?? null,
      shareOfCrash: w.shareOfCrash ?? 0,
      entryMcap: w.entryMcapUsd ?? null,
      peakMcap: w.peakMcapUsd ?? null,
      multiple: w.multiple ?? null,
      caught: !!w.caughtRunner,
      launchBlock: !!w.inLaunchBlock,
      secondsAfterLaunch: w.secondsAfterLaunch ?? null,
    });
    entry.coins = entry.coins.slice(0, COINS_KEPT);
    entry.lastSeen = now;
    all[w.wallet] = entry;
  }
  // keep the most active wallets only, so the file stays small
  const trimmed = Object.values(all)
    .sort((a, b) => b.coins.length - a.coins.length || b.lastSeen - a.lastSeen)
    .slice(0, MAX_INSIDERS);
  return writeJson(INSIDER_KEY, Object.fromEntries(trimmed.map((e) => [e.wallet, e])));
}

export async function readInsiders() {
  return readJson(INSIDER_KEY, {});
}

// How useful is this wallet to watch, and how dangerous is it to copy?
//
// One person often runs many wallets, so wallets are grouped two ways before
// ranking: by who funded them, and by turning up in the same launches together.
export function rankInsiders(all, outcomes = new Map()) {
  const entries = Object.values(all || {}).filter((e) => (e.coins || []).length);
  if (!entries.length) return [];

  const parent = new Map();
  const find = (x) => {
    parent.set(x, parent.get(x) ?? x);
    while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); }
    return x;
  };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };

  for (const e of entries) {
    find(e.wallet);
    if (e.root && e.root !== e.wallet) union(e.wallet, `root:${e.root}`);
  }
  // wallets that keep appearing in the same launches are one crew
  const byCoin = new Map();
  for (const e of entries)
    for (const c of e.coins) {
      if (!byCoin.has(c.mint)) byCoin.set(c.mint, []);
      byCoin.get(c.mint).push(e.wallet);
    }
  const pairs = new Map();
  for (const wallets of byCoin.values()) {
    if (wallets.length > 40) continue;                 // a crowded launch proves nothing
    const sorted = [...new Set(wallets)].sort();
    for (let i = 0; i < sorted.length; i++)
      for (let j = i + 1; j < sorted.length; j++) {
        const key = `${sorted[i]}|${sorted[j]}`;
        pairs.set(key, (pairs.get(key) || 0) + 1);
      }
  }
  for (const [key, times] of pairs)
    if (times >= 3) { const [a, b] = key.split("|"); union(a, b); }

  const groups = new Map();
  for (const e of entries) {
    const key = find(e.wallet);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }

  return [...groups.values()]
    .map((members) => {
      const byMint = new Map();
      for (const m of members)
        for (const c of m.coins) {
          const prev = byMint.get(c.mint);
          if (!prev) { byMint.set(c.mint, { ...c }); continue; }
          // one operator, several wallets: add up what they did to that coin
          prev.share += c.share || 0;
          prev.soldShare += c.soldShare || 0;
          prev.stillHolds += c.stillHolds || 0;
          prev.profitSol = (prev.profitSol || 0) + (c.profitSol || 0);
          prev.shareOfCrash = (prev.shareOfCrash || 0) + (c.shareOfCrash || 0);
          prev.exitedBeforeCrash = prev.exitedBeforeCrash || c.exitedBeforeCrash;
          prev.caught = prev.caught || c.caught;
          prev.launchBlock = prev.launchBlock || c.launchBlock;
          prev.isDev = prev.isDev || c.isDev;
          if (c.minutesBeforeTurn != null)
            prev.minutesBeforeTurn = prev.minutesBeforeTurn == null
              ? c.minutesBeforeTurn : Math.min(prev.minutesBeforeTurn, c.minutesBeforeTurn);
          if (c.entryMcap && (!prev.entryMcap || c.entryMcap < prev.entryMcap)) prev.entryMcap = c.entryMcap;
        }
      const coins = [...byMint.values()];
      const rugged = coins.filter((c) => {
        const outcome = outcomes.get(c.mint);
        return outcome === "rugged" || outcome === "gone" || c.verdict === "avoid";
      }).length;
      const exited = coins.filter((c) => c.soldShare >= c.share * 0.8).length;
      const holding = coins.filter((c) => c.stillHolds >= c.share * 0.5).length;
      const profit = coins.reduce((s, c) => s + (c.profitSol || 0), 0);
      const wins = coins.filter((c) => (c.profitSol || 0) > 0).length;
      const runners = coins.filter((c) => c.caught);
      // caught someone else's runner cheaply, rather than being the launch itself
      const informed = runners.filter((c) => !c.launchBlock && !c.isDev);
      const entries = coins.map((c) => c.entryMcap).filter((x) => x > 0).sort((a, b) => a - b);
      const collapses = coins.filter((c) => c.collapsed);
      const timedExits = collapses.filter((c) => c.exitedBeforeCrash);
      const ledDumps = collapses.filter((c) => (c.shareOfCrash || 0) >= 0.4);
      const multiples = coins.map((c) => c.multiple).filter((x) => x > 0);
      return {
        wallet: members[0].wallet,
        wallets: members.length,
        walletList: members.slice(0, 6).map((m) => m.wallet),
        coins: coins.length,
        lastSeen: Math.max(...members.map((m) => m.lastSeen || 0)),
        avgShare: coins.length ? coins.reduce((s, c) => s + c.share, 0) / coins.length : 0,
        ruggedShare: coins.length ? rugged / coins.length : 0,
        exitRate: coins.length ? exited / coins.length : 0,
        holdRate: coins.length ? holding / coins.length : 0,
        profitSol: Math.round(profit * 100) / 100,
        winRate: coins.length ? wins / coins.length : 0,
        devCount: coins.filter((c) => c.isDev).length,
        runners: runners.length,
        collapses: collapses.length,
        timedExits: timedExits.length,
        ledDumps: ledDumps.length,
        soonestExitMinutes: (() => {
          const mins = timedExits.map((c) => c.minutesBeforeTurn).filter((x) => x != null);
          return mins.length ? Math.min(...mins) : null;
        })(),
        informedRunners: informed.length,
        launchBlockCount: coins.filter((c) => c.launchBlock).length,
        medianEntryMcap: entries.length ? entries[Math.floor(entries.length / 2)] : null,
        bestMultiple: multiples.length ? Math.max(...multiples) : null,
        medianSecondsIn: (() => {
          const secs = coins.map((c) => c.secondsAfterLaunch).filter((x) => x != null).sort((a, b) => a - b);
          return secs.length ? secs[Math.floor(secs.length / 2)] : null;
        })(),
        recent: coins.slice(0, 5),
      };
    })
    .map((g) => ({ ...g, kind: describeInsider(g) }))
    .filter((x) => x.coins >= 2)
    // the wallets worth knowing: repeatedly early on coins that actually ran
    .sort((a, b) => b.informedRunners - a.informedRunners || b.runners - a.runners ||
      b.profitSol - a.profitSol || b.coins - a.coins);
}

// What kind of wallet is this, in one word?
export function describeInsider(g) {
  if (g.ledDumps >= 2) return "Pulls the plug";
  if (g.timedExits >= 2) return "Out before the rug";
  if (g.devCount >= 2) return "Launches their own";
  if (g.informedRunners >= 2)
    return g.exitRate >= 0.7 ? "Early and gone" : "Early caller";
  if (g.launchBlockCount >= 3 && g.exitRate >= 0.7) return "Sniper";
  if (g.runners >= 2) return "Catches runners";
  if (g.holdRate >= 0.5) return "Holds what it buys";
  return "Regular early buyer";
}

// ---- background jobs (deep replays) --------------------------------------------
export const jobKey = (id) => `job/${id}.json`;

export async function saveJob(id, job) {
  return writeJson(jobKey(id), job);
}

export async function readJob(id) {
  return readJson(jobKey(id), null);
}

// ---- followed wallets: know when the wallet that led a pump starts selling ----
export const walletKey = (chatId) => `wallets/${chatId}.json`;

export async function getFollowed(chatId) {
  return readJson(walletKey(chatId), []);
}

export async function setFollowed(chatId, list) {
  return writeJson(walletKey(chatId), list.slice(0, 15));
}

export async function allFollowed() {
  const s = await blobs();
  if (!s) return [];
  try {
    const { blobs: found } = await s.list({ prefix: "wallets/" });
    const out = [];
    for (const b of found || []) {
      const chatId = b.key.replace("wallets/", "").replace(".json", "");
      const list = await readJson(b.key, []);
      if (list.length) out.push({ chatId, list });
    }
    return out;
  } catch {
    return [];
  }
}

// ---- watchlists (Telegram) -----------------------------------------------------
export const watchKey = (chatId) => `watch/${chatId}.json`;

export async function getWatchlist(chatId) {
  return readJson(watchKey(chatId), []);
}

export async function setWatchlist(chatId, list) {
  return writeJson(watchKey(chatId), list.slice(0, 20));
}

export async function allWatchlists() {
  const s = await blobs();
  if (!s) return [];
  try {
    const { blobs: found } = await s.list({ prefix: "watch/" });
    const out = [];
    for (const b of found || []) {
      const chatId = b.key.replace("watch/", "").replace(".json", "");
      const list = await readJson(b.key, []);
      if (list.length) out.push({ chatId, list });
    }
    return out;
  } catch {
    return [];
  }
}
