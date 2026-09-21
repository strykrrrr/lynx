import { scan, usd, VERDICTS } from "./engine.mjs";
import { PRACTICE } from "./fakes.mjs";
import { downloadCard } from "./card.mjs";

const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EVM_RE = /^0x[a-fA-F0-9]{40}$/;
const CHAIN_NAMES = { solana: "Solana", bsc: "BNB Chain", base: "Base", robinhood: "Robinhood Chain" };
const SEVERITY_LABEL = { critical: "Critical", high: "High risk", watch: "Watch out" };
const RECENT_KEY = "lynx-recent";
const WATCH_KEY = "lynx-watch";
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

const $ = (sel, root = document) => root.querySelector(sel);
const form = $("#scan-form");
const input = $("#ca");
const button = $("#scan-btn");
const chainPicker = $("#chain");
const out = $("#result");
let lastMint = null;

function el(tag, attrs = {}, text) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text != null) node.textContent = text;
  return node;
}

const ICONS = {
  yes: '<svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M6 10.5l2.6 2.5L14 7.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  no: '<svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M7 7l6 6M13 7l-6 6" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
  unk: '<svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="9" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="3 3"/></svg>',
};

function show(nodes) {
  out.hidden = false;
  out.replaceChildren(...[].concat(nodes));
}

function scrollToResult() {
  out.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
}

function error(message) {
  const card = el("div", { class: "card error" });
  card.append(el("h3", {}, "The scan didn't finish"));
  for (const part of String(message).split("\n\n")) card.append(el("p", {}, part));
  show(card);
}

function setUrl(params) {
  const u = new URL(location.href);
  u.search = new URLSearchParams(params).toString();
  u.hash = "";
  history.replaceState(null, "", u);
}

const short = (a) => (a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);

// ---- recent scans (this browser only) ------------------------------------------
function readRecent() {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); } catch { return []; }
}
function saveRecent(res) {
  try {
    const list = readRecent().filter((x) => x.mint !== res.mint);
    list.unshift({ mint: res.mint, chain: res.chain, label: res.symbol ? `$${res.symbol}` : short(res.mint), verdict: res.verdict });
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 6)));
  } catch { /* storage unavailable */ }
  renderRecent();
}
function readWatched() {
  try { return JSON.parse(localStorage.getItem(WATCH_KEY) || "[]"); } catch { return []; }
}
function toggleWatch(res) {
  const list = readWatched();
  const i = list.findIndex((x) => x.mint === res.mint);
  if (i >= 0) list.splice(i, 1);
  else list.push({ mint: res.mint, chain: res.chain, label: res.symbol ? `$${res.symbol}` : short(res.mint), verdict: res.verdict, score: res.score });
  try { localStorage.setItem(WATCH_KEY, JSON.stringify(list.slice(0, 20))); } catch { /* storage off */ }
  renderRecent();
  return i < 0;
}

function renderRecent() {
  const watched = readWatched();
  const recent = readRecent().filter((r) => !watched.some((w) => w.mint === r.mint));
  const list = [...watched.map((w) => ({ ...w, watched: true })), ...recent];
  const box = $("#recent");
  const holder = $("#recent-list");
  holder.replaceChildren();
  box.hidden = !list.length;
  for (const item of list) {
    const b = el("button", { type: "button", title: item.mint });
    b.append(el("span", { class: `v-dot ${item.verdict}` }), (item.watched ? "\u2605 " : "") + item.label);
    b.addEventListener("click", () => { input.value = item.mint; liveScan(item.mint, { chain: item.chain }); });
    holder.append(b);
  }
}

// ---- small animations ------------------------------------------------------------
function countUp(node, target, format) {
  if (reduceMotion || !Number.isFinite(target)) { node.textContent = format(target); return; }
  const start = performance.now(), dur = 900;
  const tick = (now) => {
    const t = Math.min(1, (now - start) / dur);
    const eased = 1 - Math.pow(1 - t, 3);
    node.textContent = format(target * eased);
    if (t < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function setRing(wrap, res) {
  const ring = $(".ring-fill", wrap);
  const circumference = 326.7;
  const shown = res.verdict === "unknown" ? 0.08 : Math.max(0.04, res.score / 100);
  requestAnimationFrame(() => requestAnimationFrame(() => {
    ring.style.strokeDashoffset = String(circumference * (1 - shown));
  }));
}

// ---- render ----------------------------------------------------------------------
function render(res, { practice = false } = {}) {
  const wrap = el("div", { class: `v-${res.verdict}` });
  wrap.append($("#tpl-result").content.cloneNode(true));

  const label = res.symbol ? `$${res.symbol}` : short(res.mint);
  const chainLabel = ` on ${res.chainName || CHAIN_NAMES[res.chain] || res.chain}`;
  $(".coin", wrap).textContent = (res.name ? `${label}, ${res.name}` : label) + chainLabel;
  $(".word", wrap).textContent = VERDICTS[res.verdict];
  const org = res.organic;
  const scoreEl = $(".score", wrap);
  if (res.verdict === "unknown") {
    scoreEl.textContent = res.tooEarly
      ? "Too new to judge. Lynx waits until a coin is 30 minutes old or has a readable chart before giving a green result."
      : "Too early or too little data to clear this coin.";
  } else {
    const n = el("span");
    scoreEl.append("Risk score ", n, " out of 100" +
      (org && org.known ? `, ${org.passed} of ${org.known} organic signs` : "") +
      (res.cached ? " (scanned in the last few minutes)" : ""));
    countUp(n, res.score, (x) => String(Math.round(x)));
  }
  setRing(wrap, res);
  const ADVICE = {
    avoid: "Don't buy this. If you're already in, read the warnings and decide fast.",
    risky: "Only with money you're fine losing, and read the warnings first.",
    clear: "Nothing bad showed up, but that isn't proof it's fine. Size small.",
    organic: "The activity looks real so far. It can still rug, so size sensibly.",
    unknown: "There isn't enough to judge yet. Waiting costs you nothing.",
  };
  $(".advice", wrap).textContent = ADVICE[res.verdict] || "";
  $(".practice-note", wrap).hidden = !practice;
  if (res.partialHistory) {
    const note = $(".practice-note", wrap);
    note.hidden = false;
    note.textContent = "Partial history: Lynx could only read recent blocks on this chain, so launch-time checks may be incomplete.";
  }

  // market numbers
  const m = res.market;
  const market = $(".market", wrap);
  const stat = (name, value, fmt) => {
    const d = el("div");
    const dd = el("dd");
    d.append(el("dt", {}, name), dd);
    market.append(d);
    if (fmt) countUp(dd, value, fmt); else dd.textContent = value;
  };
  if (m && m.listed !== false) {
    if (m.liquidityUsd != null) stat("Liquidity", m.liquidityUsd, usd);
    if (m.marketCapUsd != null) stat("Market cap", m.marketCapUsd, usd);
    if (m.txnsH1 != null) stat("Trades, last hour", m.txnsH1, (x) => Math.round(x).toLocaleString("en-US"));
    if (m.volumeH24Usd != null) stat("Volume, 24h", m.volumeH24Usd, usd);
  }
  if (res.launch?.stage) stat("Stage", res.launch.stage === "curve" ? "Launch curve" : "Normal pool");
  if (!market.children.length) market.remove();

  // chart
  if (res.chart && res.chart.points.length > 1) {
    const fig = $(".spark", wrap);
    fig.hidden = false;
    const pts = res.chart.points.map((p) => Math.log(p));
    const lo = Math.min(...pts), hi = Math.max(...pts), span = hi - lo || 1;
    const W = 600, H = 120, pad = 10;
    const xy = pts.map((p, i) => [(i / (pts.length - 1)) * W, H - pad - ((p - lo) / span) * (H - pad * 2)]);
    const d = xy.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
    const svg = $("svg", fig);
    svg.setAttribute("aria-label", `Price over the last ${res.chart.minutes} minutes`);
    svg.innerHTML = `<path class="area" d="${d} L${W},${H} L0,${H} Z"/><path class="line" pathLength="1" d="${d}"/>`;
    $("figcaption", fig).textContent = `Price, last ${res.chart.minutes} minutes (log scale)` +
      (res.chartFromTrades ? ", built from recent trades" : "");
  }

  // story
  const nar = res.narrative;
  if (nar && (nar.tags.length || nar.summary || nar.hint)) {
    const box = $(".narrative", wrap);
    box.hidden = false;
    const quote = nar.sources?.find((x) => x.source === "X post");
    $(".nar-summary", wrap).textContent = nar.byAi || !quote
      ? (nar.summary || "No clear story found.")
      : "Here's the post this coin is built around.";
    const tags = $(".nar-tags", wrap);
    tags.append(el("strong", {}, "Themes: "), nar.tags.length ? nar.tags.join(", ") : "no clear theme");
    if (nar.hint) {
      const h = $(".nar-hint", wrap);
      h.hidden = false;
      h.append(el("strong", {}, "Worth knowing: "), `${nar.hint}.`);
    }
    if (quote) {
      const q = $(".nar-quote", wrap);
      q.hidden = false;
      $("p", q).textContent = quote.text;
      $("cite", q).textContent = quote.author ? `${quote.author} on X` : "Linked X post";
    }
  }

  // warnings
  const list = $(".warnings", wrap);
  if (res.banners.length) {
    res.banners.forEach((b, i) => {
      const li = el("li", { class: b.severity });
      li.style.animationDelay = `${0.25 + i * 0.06}s`;
      li.append(el("span", { class: "sev" }, SEVERITY_LABEL[b.severity]));
      li.append(el("strong", {}, b.title));
      li.append(el("p", {}, b.meaning));
      list.append(li);
    });
  } else {
    list.replaceWith(el("p", { class: "none" }, "No warnings triggered."));
  }

  // who the crowd is following
  if (res.copyTrade) {
    const c = res.copyTrade;
    const box = $(".crowd", wrap);
    box.hidden = false;
    const holds = Math.round((c.holds || 0) * 100);
    const role = c.insider ? "is tied to the launch" : c.sniped ? "bought in the launch block"
      : `bought in with ${c.spentSol} SOL of its own`;
    $(".crowd-line", box).textContent =
      `${c.followers} wallets buy seconds after ${short(c.wallet)}, which ${role} and holds ${holds}%` +
      (c.selling ? ", and has started selling." : ", and hasn't sold yet.") +
      " If that wallet leaves, the wallets copying it leave too.";
    $(".check-wallet", box).setAttribute("href", `wallet.html?w=${c.wallet}`);
    const links = $(".crowd-links", box);
    links.append(el("a", { href: `https://solscan.io/account/${c.wallet}`, target: "_blank", rel: "noopener" }, "See the wallet"));
    const btn = $(".copy-follow", box);
    btn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(`/follow ${c.wallet}`);
        btn.textContent = "Copied, paste it to the Lynx bot";
      } catch { btn.textContent = `/follow ${c.wallet}`; }
      setTimeout(() => (btn.textContent = "Copy the follow command"), 3000);
    });
  }

  // bubble map
  if (res.bubbles?.clusters?.length) {
    const box = $(".bubbles", wrap);
    box.hidden = false;
    const { clusters, clusteredSupply } = res.bubbles;
    $(".bubble-lede", box).textContent =
      `${Math.round(clusteredSupply * 100)}% of the supply sits in ${clusters.length === 1 ? "one group" : `${clusters.length} groups`} of wallets linked by funding or transfers.`;

    const W = 600;
    const cols = Math.min(clusters.length, 4);
    const rows = Math.ceil(clusters.length / cols);
    const rowH = 124;
    const H = rows * rowH + 8;
    const svg = $("svg", box);
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    const biggest = Math.max(...clusters.map((c) => c.held + c.sold), 0.01);
    const rMax = rows > 1 ? 38 : 54;
    const parts = clusters.map((c, i) => {
      const share = c.held + c.sold;
      const r = Math.max(14, Math.sqrt(share / biggest) * rMax);
      const col = i % cols, row = Math.floor(i / cols);
      return {
        c, r,
        cx: (W / (cols + 1)) * (col + 1),
        cy: row * rowH + rowH / 2 - 8,
        held: c.held / (share || 1),
      };
    });
    svg.innerHTML = parts.map(({ c, r, cx, cy, held }, i) => `
      <g class="bub b${i % 6}">
        <circle cx="${cx}" cy="${cy}" r="${r}" class="bub-sold"/>
        <circle cx="${cx}" cy="${cy}" r="${(r * Math.sqrt(held)).toFixed(1)}" class="bub-held"/>
        <text x="${cx}" y="${cy + 4}" text-anchor="middle" class="bub-label">${Math.round((c.held + c.sold) * 100)}%</text>
        <text x="${cx}" y="${cy + r + 16}" text-anchor="middle" class="bub-sub">${c.size} wallets${c.hasDev ? " · dev" : ""}</text>
      </g>`).join("");

    const legend = $(".bubble-legend", box);
    clusters.slice(0, 4).forEach((c, i) => {
      const li = el("li", { class: `b${i % 6}` });
      li.append(el("span", { class: "dot" }));
      li.append(el("span", {}, `${c.size} wallets: holding ${Math.round(c.held * 100)}%` +
        (c.sold > 0.005 ? `, sold ${Math.round(c.sold * 100)}%` : "") + (c.hasDev ? ", dev inside" : "")));
      legend.append(li);
    });
  }

  // what pushed the score
  if (res.drivers?.length && res.verdict !== "unknown") {
    const box = $(".drivers", wrap);
    box.hidden = false;
    const ul = $("ul", box);
    const top = res.drivers[0].weight || 1;
    for (const d of res.drivers) {
      const li = el("li");
      const bar = el("span", { class: "driver-bar" });
      bar.style.setProperty("--w", `${Math.max(6, Math.round((d.weight / top) * 100))}%`);
      const text = el("span", { class: "driver-text" });
      text.append(el("strong", {}, d.label));
      if (d.detail) text.append(el("small", {}, d.detail));
      li.append(bar, text, el("span", { class: "driver-points" }, `+${d.weight}`));
      ul.append(li);
    }
    $(".coverage", box).textContent =
      `Lynx had data for ${Math.round((res.coverage || 0) * 100)}% of the checks it runs` +
      (res.partialHistory ? ", and only part of this coin's history." : ".");
  }

  // organic signs
  if (org && org.known) {
    const box = $(".organic", wrap);
    box.hidden = false;
    const ul = $("ul", box);
    for (const sig of org.signals) {
      const cls = sig.ok === null ? "unk" : sig.ok ? "yes" : "no";
      const li = el("li", { class: cls });
      li.insertAdjacentHTML("afterbegin", ICONS[cls]);
      const text = el("span", {}, sig.label);
      text.append(el("small", {}, sig.ok === null ? "No data yet" : sig.detail || (sig.ok ? "Looks right" : "Doesn't look right")));
      li.append(text);
      ul.append(li);
    }
  }

  // every check
  const checks = $(".checks", wrap);
  for (const c of res.checks) {
    if (!c.lines.length && c.risk === null) continue;
    const box = el("div", { class: "check" });
    const h = el("h4", {}, c.name);
    h.append(el("span", {}, c.risk === null ? "no data" : `risk ${Math.round(c.risk * 100)}%`));
    box.append(h);
    if (c.lines.length) {
      const ul = el("ul");
      c.lines.forEach((line) => ul.append(el("li", {}, line)));
      box.append(ul);
    }
    checks.append(box);
  }

  // links and actions
  const soc = $(".socials", wrap);
  const socialLinks = [["X", res.links?.twitter], ["Telegram", res.links?.telegram], ["Website", res.links?.website]]
    .filter(([, href]) => href && /^https?:\/\//i.test(href));
  if (socialLinks.length && !practice) {
    soc.hidden = false;
    soc.append("Project:");
    socialLinks.forEach(([text, href]) => soc.append(el("a", { href, target: "_blank", rel: "noopener nofollow ugc" }, text)));
  }
  const links = $(".links", wrap);
  if (!practice) {
    links.append("Explore:");
    for (const [text, href] of [
      ["DEX Screener", `https://dexscreener.com/${res.chain}/${res.mint}`],
      ...(res.chain === "solana" ? [
        ["Solscan", `https://solscan.io/token/${res.mint}`],
        ["Bubblemaps", `https://app.bubblemaps.io/sol/token/${res.mint}`],
      ] : []),
    ]) links.append(el("a", { href, target: "_blank", rel: "noopener" }, text));
    const again = $(".rescan", wrap);
    again.hidden = false;
    again.addEventListener("click", () => liveScan(res.mint, { fresh: true, chain: res.chain }));
  }
  const watchBtn = $(".watch", wrap);
  if (!practice) {
    watchBtn.hidden = false;
    const isWatched = () => readWatched().some((w) => w.mint === res.mint);
    const paint = () => { watchBtn.textContent = isWatched() ? "★ Watching" : "Watch this coin"; };
    paint();
    watchBtn.addEventListener("click", () => { toggleWatch(res); paint(); });
  }
  const cardBtn = $(".card-btn", wrap);
  cardBtn.addEventListener("click", async () => {
    cardBtn.textContent = "Drawing…";
    try { await downloadCard(res); cardBtn.textContent = "Saved to downloads"; }
    catch { cardBtn.textContent = "Couldn't draw the card"; }
    setTimeout(() => (cardBtn.textContent = "Save share card"), 2500);
  });

  $(".share", wrap).addEventListener("click", () => {
    const text = `Lynx says ${label} is: ${VERDICTS[res.verdict]}` + (res.banners[0] ? `\n${res.banners[0].title}` : "");
    const share = practice ? location.href : `${location.origin}/s/${res.mint}`;
    window.open(`https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(share)}`, "_blank", "noopener");
  });
  const copy = $(".copy", wrap);
  copy.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(location.href); copy.textContent = "Link copied"; }
    catch { copy.textContent = "Copy failed, use the address bar"; }
    setTimeout(() => (copy.textContent = "Copy link"), 2000);
  });
  $(".disclaimer", wrap).textContent = res.disclaimer;

  show(wrap);
  scrollToResult();
}

// ---- actions -----------------------------------------------------------------------
function openPractice(id) {
  const p = PRACTICE.find((x) => x.id === id);
  if (!p) return;
  setUrl({ practice: id });
  render(scan(p.make()), { practice: true });
}

function showLoading(mint) {
  const card = $("#tpl-loading").content.cloneNode(true);
  $(".coin", card).textContent = short(mint);
  show([...card.children]);
  scrollToResult();
  const steps = [...out.querySelectorAll(".steps li")];
  let i = 0;
  steps[0].classList.add("now");
  const timer = setInterval(() => {
    if (i >= steps.length - 1) return;
    steps[i].classList.replace("now", "done");
    i++;
    steps[i].classList.add("now");
  }, 3500);
  return () => clearInterval(timer);
}

async function liveScan(mint, { fresh = false, chain } = {}) {
  const useChain = chain || chainPicker?.value || "auto";
  if (!MINT_RE.test(mint) && !EVM_RE.test(mint)) {
    error("That doesn't look like a contract address. Paste the full address from the token page.");
    return;
  }
  if (button.disabled && mint === lastMint) return;
  lastMint = mint;
  setUrl(useChain === "auto" ? { ca: mint } : { ca: mint, chain: useChain });
  button.disabled = true;
  const stop = showLoading(mint);
  try {
    const res = await fetch(`/api/scan?mint=${encodeURIComponent(mint)}&chain=${useChain}${fresh ? "&fresh=1" : ""}`);
    const isJson = (res.headers.get("content-type") || "").includes("application/json");
    if (!isJson) {
      const body = (await res.text()).slice(0, 160).replace(/\s+/g, " ").trim();
      error(res.status === 404
        ? "The scan function isn't deployed on this site. Check the latest Netlify deploy log, and open /api/health to see what's running."
        : `The scan function returned an error (${res.status}). Open /api/health to see what's running.` +
          (body ? ` The server said: ${body}` : ""));
      return;
    }
    const body = await res.json();
    if (!res.ok) {
      error((body.error || "Try again in a minute.") + (body.detail ? `\n\nDetail: ${body.detail}` : ""));
      return;
    }
    if (chainPicker && body.chain) chainPicker.value = body.chain;
    render(body);
    saveRecent(body);
  } catch {
    error("Couldn't reach the scanner. Check your connection and try again.");
  } finally {
    stop();
    button.disabled = false;
  }
}

form.addEventListener("submit", (e) => {
  e.preventDefault();
  liveScan(input.value.trim());
});

// paste button where the browser allows reading the clipboard
const pasteBtn = $("#paste-btn");
if (navigator.clipboard?.readText) {
  pasteBtn.hidden = false;
  pasteBtn.addEventListener("click", async () => {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      const found = text.match(/[1-9A-HJ-NP-Za-km-z]{32,44}|0x[a-fA-F0-9]{40}/)?.[0];
      if (found) { input.value = found; liveScan(found); }
      else { input.value = text; input.focus(); }
    } catch { input.focus(); }
  });
}

// "/" jumps to the input
document.addEventListener("keydown", (e) => {
  if (e.key === "/" && document.activeElement !== input && !/INPUT|TEXTAREA/.test(document.activeElement?.tagName)) {
    e.preventDefault();
    input.focus();
  }
});

// header shadow once scrolled
const top = $("#top");
addEventListener("scroll", () => top.classList.toggle("scrolled", scrollY > 8), { passive: true });

// reveal cards as they scroll in
if ("IntersectionObserver" in window && !reduceMotion) {
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); }
  }, { threshold: 0.15 });
  document.querySelectorAll(".reveal").forEach((n, i) => { n.style.transitionDelay = `${i * 60}ms`; io.observe(n); });
} else {
  document.querySelectorAll(".reveal").forEach((n) => n.classList.add("in"));
}

const chips = $("#practice-list");
for (const p of PRACTICE) {
  const b = el("button", { type: "button" }, p.label);
  b.addEventListener("click", () => openPractice(p.id));
  chips.append(b);
}
renderRecent();

// Installed app: keep the shell cached so it opens instantly.
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});

// Shared from another app (share target), or opened by the "paste and scan" shortcut.
function addressIn(text) {
  return (text || "").match(/[1-9A-HJ-NP-Za-km-z]{32,44}|0x[a-fA-F0-9]{40}/)?.[0] || null;
}

async function pasteAndScan() {
  try {
    const found = addressIn(await navigator.clipboard.readText());
    if (found) { input.value = found; liveScan(found); return true; }
  } catch { /* clipboard blocked until the user taps */ }
  input.focus();
  return false;
}

// open shared links: ?ca=... or ?practice=...
const params = new URLSearchParams(location.search);
const shared = addressIn(params.get("ca") || params.get("shared") || params.get("title") || "");
if (shared && !MINT_RE.test(params.get("ca") || "") && !EVM_RE.test(params.get("ca") || "")) {
  input.value = shared;
  liveScan(shared);
} else if (params.get("paste") === "1") {
  pasteAndScan();
}
if (params.get("ca")) {
  input.value = params.get("ca");
  const chain = params.get("chain");
  if (chain && chainPicker) chainPicker.value = chain;
  liveScan(params.get("ca").trim(), chain ? { chain } : {});
} else if (params.get("practice")) {
  openPractice(params.get("practice"));
}
