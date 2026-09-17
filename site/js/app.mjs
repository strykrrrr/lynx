import { scan, usd, VERDICTS } from "./engine.mjs";
import { PRACTICE } from "./fakes.mjs";

const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SEVERITY_LABEL = { critical: "Critical", high: "High risk", watch: "Watch out" };

const $ = (sel, root = document) => root.querySelector(sel);
const form = $("#scan-form");
const input = $("#ca");
const button = $("#scan-btn");
const out = $("#result");

function el(tag, attrs = {}, text) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text != null) node.textContent = text;
  return node;
}

function show(nodes) {
  out.hidden = false;
  out.replaceChildren(...[].concat(nodes));
}

function status(message) {
  const p = el("p", { class: "status" });
  p.append(el("strong", {}, "Scanning. "), message);
  show(p);
}

function error(message) {
  show(el("p", { class: "error" }, message));
}

function setUrl(params) {
  const u = new URL(location.href);
  u.search = new URLSearchParams(params).toString();
  history.replaceState(null, "", u);
}

function short(addr) {
  return addr.length > 12 ? `${addr.slice(0, 4)}…${addr.slice(-4)}` : addr;
}

// ---- render ------------------------------------------------------------------
function render(res, { practice = false } = {}) {
  const frag = $("#tpl-result").content.cloneNode(true);
  const wrap = el("div", { class: `v-${res.verdict}` });
  wrap.append(frag);

  const label = res.symbol ? `$${res.symbol}` : short(res.mint);
  $(".coin", wrap).textContent = res.name ? `${label}, ${res.name}` : label;
  $(".word", wrap).textContent = VERDICTS[res.verdict];
  const org = res.organic;
  $(".score", wrap).textContent = res.verdict === "unknown"
    ? (res.tooEarly
      ? "Too new to judge. Lynx waits until a coin is 30 minutes old or has a readable chart before giving a green result."
      : "Too early or too little data to clear this coin.")
    : `Risk score ${res.score} out of 100` +
      (org && org.known ? `, ${org.passed} of ${org.known} organic signs` : "") +
      (res.cached ? " (scanned in the last few minutes)" : "");
  $(".practice-note", wrap).hidden = !practice;

  const nar = res.narrative;
  if (nar && (nar.tags.length || nar.summary)) {
    const p = $(".narrative", wrap);
    p.hidden = false;
    p.append(el("strong", {}, "Narrative: "),
      nar.tags.length ? nar.tags.join(", ") : "no clear theme",
      nar.summary ? `. “${nar.summary.slice(0, 140)}”` : "");
  }

  // mini price chart
  if (res.chart && res.chart.points.length > 1) {
    const fig = $(".spark", wrap);
    fig.hidden = false;
    const pts = res.chart.points.map((p) => Math.log(p));
    const lo = Math.min(...pts), hi = Math.max(...pts), span = hi - lo || 1;
    const W = 600, H = 120, pad = 8;
    const xy = pts.map((p, i) => [
      (i / (pts.length - 1)) * W,
      H - pad - ((p - lo) / span) * (H - pad * 2),
    ]);
    const line = xy.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
    const svg = $("svg", fig);
    svg.setAttribute("aria-label", `Price over the last ${res.chart.minutes} minutes`);
    svg.innerHTML = `<path class="area" d="${line} L${W},${H} L0,${H} Z"/><path d="${line}"/>`;
    $("figcaption", fig).textContent = `Price, last ${res.chart.minutes} minutes (log scale)`;
  }

  // organic signs
  if (org && org.known) {
    const box = $(".organic", wrap);
    box.hidden = false;
    const ul = $("ul", box);
    for (const sig of org.signals) {
      const cls = sig.ok === null ? "unk" : sig.ok ? "yes" : "no";
      const li = el("li", { class: cls });
      li.append(el("span", { class: "mark" }, sig.ok === null ? "No data" : sig.ok ? "Yes" : "No"));
      const text = el("span", {}, sig.label);
      if (sig.detail) { text.append(" "); text.append(el("small", {}, `(${sig.detail})`)); }
      li.append(text);
      ul.append(li);
    }
  }

  const soc = $(".socials", wrap);
  const socialLinks = [
    ["X", res.links?.twitter], ["Telegram", res.links?.telegram], ["Website", res.links?.website],
  ].filter(([, href]) => href && /^https?:\/\//i.test(href));
  if (socialLinks.length && !practice) {
    soc.hidden = false;
    soc.append(el("strong", {}, "Project links: "));
    socialLinks.forEach(([text, href], i) => {
      if (i) soc.append(", ");
      soc.append(el("a", { href, target: "_blank", rel: "noopener nofollow ugc" }, text));
    });
  }

  const list = $(".warnings", wrap);
  if (res.banners.length) {
    for (const b of res.banners) {
      const li = el("li", { class: b.severity });
      li.append(el("span", { class: "sev" }, SEVERITY_LABEL[b.severity]));
      li.append(el("strong", {}, b.title));
      li.append(el("p", {}, b.meaning));
      list.append(li);
    }
  } else {
    list.replaceWith(el("p", { class: "none" }, "No warnings triggered."));
  }

  const m = res.market;
  const market = $(".market", wrap);
  const stat = (name, value) => {
    const d = el("div");
    d.append(el("dt", {}, name), el("dd", {}, value));
    market.append(d);
  };
  if (m && m.listed !== false) {
    if (m.liquidityUsd != null) stat("Liquidity", usd(m.liquidityUsd));
    if (m.marketCapUsd != null) stat("Market cap", usd(m.marketCapUsd));
    if (m.txnsH1 != null) stat("Trades, last hour", m.txnsH1.toLocaleString());
    if (m.volumeH24Usd != null) stat("Volume, 24h", usd(m.volumeH24Usd));
  }
  if (res.launch?.stage)
    stat("Stage", res.launch.stage === "curve" ? "Launch curve" : "Normal pool");
  if (!market.children.length) market.remove();

  const rc = res.rugcheck;
  if (rc && rc.score != null) {
    const box = $(".second", wrap);
    box.hidden = false;
    const sc = $(".second-score", wrap);
    sc.append("RugCheck scores it ", el("strong", {}, `${rc.score} out of 100`), " (higher is riskier).");
    const ul = $("ul", box);
    (rc.risks || []).slice(0, 5).forEach((k) => ul.append(el("li", {}, k.name)));
    if (!ul.children.length) ul.remove();
    const notes = [];
    if (rc.incomplete) notes.push("RugCheck's data for this coin looks incomplete (it shows no holders or no real creator), so its score may be off.");
    if (res.launch?.stage === "curve" && (rc.risks || []).some((k) => /lp/i.test(k.name)))
      notes.push("Its liquidity warnings matter less while the coin is still on its launch curve, where the launchpad holds the liquidity.");
    if (notes.length) {
      const n = $(".second-note", wrap);
      n.hidden = false;
      n.textContent = notes.join(" ");
    }
  }

  const checks = $(".checks", wrap);
  for (const c of res.checks) {
    if (!c.lines.length && c.risk === null) continue;
    const box = el("div", { class: "check" });
    const h = el("h3", {}, c.name);
    h.append(el("span", {}, c.risk === null ? "no data" : `risk ${Math.round(c.risk * 100)}%`));
    box.append(h);
    if (c.lines.length) {
      const ul = el("ul");
      c.lines.forEach((line) => ul.append(el("li", {}, line)));
      box.append(ul);
    }
    checks.append(box);
  }

  const links = $(".links", wrap);
  if (!practice) {
    for (const [text, href] of [
      ["DEX Screener", `https://dexscreener.com/solana/${res.mint}`],
      ["Solscan", `https://solscan.io/token/${res.mint}`],
      ["Bubblemaps", `https://app.bubblemaps.io/sol/token/${res.mint}`],
    ]) links.append(el("a", { href, target: "_blank", rel: "noopener" }, text));
  }

  $(".share", wrap).addEventListener("click", () => {
    const text = `Lynx says ${label} is: ${VERDICTS[res.verdict]}` +
      (res.banners[0] ? `\n${res.banners[0].title}` : "");
    const url = `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(location.href)}`;
    window.open(url, "_blank", "noopener");
  });
  const copy = $(".copy", wrap);
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      copy.textContent = "Link copied";
    } catch {
      copy.textContent = "Copy failed, use the address bar";
    }
    setTimeout(() => (copy.textContent = "Copy link"), 2000);
  });

  $(".disclaimer", wrap).textContent = res.disclaimer;
  show(wrap);
  out.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
}

// ---- actions -----------------------------------------------------------------
function openPractice(id) {
  const p = PRACTICE.find((x) => x.id === id);
  if (!p) return;
  setUrl({ practice: id });
  render(scan(p.make()), { practice: true });
}

const STEPS = [
  "Reading the launch and the dev wallet.",
  "Tracing where the top holders got their SOL.",
  "Looking for wallets that sell together.",
  "Checking the pool and trading activity.",
];

async function liveScan(mint) {
  if (!MINT_RE.test(mint)) {
    error("That doesn't look like a Solana contract address. It should be 32 to 44 letters and numbers.");
    return;
  }
  setUrl({ ca: mint });
  button.disabled = true;
  let step = 0;
  status(STEPS[0]);
  const timer = setInterval(() => status(STEPS[++step % STEPS.length]), 4000);
  try {
    const res = await fetch(`/api/scan?mint=${encodeURIComponent(mint)}`);
    const isJson = (res.headers.get("content-type") || "").includes("application/json");
    if (!isJson) {
      error("Live scans aren't available on this copy of the site. Deploy it with its scan function (see the README), or open a practice coin instead.");
      return;
    }
    const body = await res.json();
    if (!res.ok) { error(body.error || "The scan didn't finish. Try again."); return; }
    render(body);
  } catch {
    error("Couldn't reach the scanner. Check your connection and try again.");
  } finally {
    clearInterval(timer);
    button.disabled = false;
  }
}

form.addEventListener("submit", (e) => {
  e.preventDefault();
  liveScan(input.value.trim());
});

const chips = $("#practice-list");
for (const p of PRACTICE) {
  const b = el("button", { type: "button" }, p.label);
  b.addEventListener("click", () => openPractice(p.id));
  chips.append(b);
}

// open shared links: ?ca=... or ?practice=...
const params = new URLSearchParams(location.search);
if (params.get("ca")) {
  input.value = params.get("ca");
  liveScan(params.get("ca").trim());
} else if (params.get("practice")) {
  openPractice(params.get("practice"));
}
