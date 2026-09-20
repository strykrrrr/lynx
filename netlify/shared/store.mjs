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
