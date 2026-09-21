const $ = (s, r = document) => r.querySelector(s);
const out = $("#out");
const input = $("#addr");
const button = $("#check");
const ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const el = (tag, attrs = {}, text) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (text != null) n.textContent = text;
  return n;
};
const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const duration = (sec) => {
  if (sec == null) return "still in";
  if (sec < 90) return `${sec}s`;
  if (sec < 5400) return `${Math.round(sec / 60)} min`;
  if (sec < 172_800) return `${Math.round(sec / 3600)} h`;
  return `${Math.round(sec / 86_400)} d`;
};

function show(node) { out.hidden = false; out.replaceChildren(node); }

function error(message) {
  const card = el("div", { class: "card error" });
  card.append(el("h3", {}, "Couldn't check that wallet"), el("p", {}, message));
  show(card);
}

function render(res) {
  const wrap = el("div", { class: `v-${res.verdict}` });
  wrap.append($("#tpl-wallet").content.cloneNode(true));
  $(".coin", wrap).textContent = short(res.address);
  $(".word", wrap).textContent = res.kind.label;
  $(".score", wrap).textContent = res.headline + (res.cached ? " (checked in the last few minutes)" : "");
  $(".advice", wrap).textContent = res.advice;

  const ring = $(".ring-fill", wrap);
  const fill = { avoid: 0.95, risky: 0.6, clear: 0.25, unknown: 0.08 }[res.verdict] ?? 0.5;
  requestAnimationFrame(() => requestAnimationFrame(() => { ring.style.strokeDashoffset = String(326.7 * (1 - fill)); }));

  const s = res.stats;
  const stats = $(".market", wrap);
  const stat = (name, value) => { const d = el("div"); d.append(el("dt", {}, name), el("dd", {}, value)); stats.append(d); };
  stat("Coins traded", String(s.tokens));
  if (s.medianHoldSec != null) stat("Typical hold", duration(s.medianHoldSec));
  if (s.winRate != null) stat("Positions in profit", `${Math.round(s.winRate * 100)}%`);
  if (s.deadRate != null) stat("Their coins now dead", `${Math.round(s.deadRate * 100)}%`);
  stat("First minute buys", `${s.snipes} of ${s.tokens}`);
  stat("Net, history read", `${s.netSol > 0 ? "+" : ""}${s.netSol} SOL`);

  const notes = $(".notes", wrap);
  for (const n of res.notes) {
    const li = el("li", { class: `note-${n.tone}` });
    li.append(el("span", { class: "dot" }), el("span", {}, n.text));
    notes.append(li);
  }

  const body = $(".positions tbody", wrap);
  for (const p of res.recent) {
    const tr = el("tr");
    const coin = el("td");
    coin.append(el("a", { href: `/?ca=${p.mint}`, title: p.mint }, p.symbol ? `$${p.symbol}` : short(p.mint)));
    tr.append(coin);
    tr.append(el("td", {}, `${p.spent} SOL`));
    tr.append(el("td", {}, p.received ? `${p.received} SOL` : "—"));
    tr.append(el("td", {}, duration(p.heldSec)));
    tr.append(el("td", {}, p.secondsAfterLaunch == null ? "—"
      : p.secondsAfterLaunch <= 60 ? "first minute" : duration(p.secondsAfterLaunch) + " in"));
    tr.append(el("td", { class: p.dead ? "bad" : p.dead === false ? "ok" : "" },
      p.dead == null ? "—" : p.dead ? "dead" : "alive"));
    body.append(tr);
  }
  if (!res.recent.length) $(".recent-card", wrap).remove();

  const btn = $(".copy-follow", wrap);
  btn.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(`/follow ${res.address}`); btn.textContent = "Copied, paste it to the Lynx bot"; }
    catch { btn.textContent = `/follow ${res.address}`; }
    setTimeout(() => (btn.textContent = "Copy the follow command"), 3000);
  });
  $(".links", wrap).append(el("a", { href: `https://solscan.io/account/${res.address}`, target: "_blank", rel: "noopener" }, "See the wallet"));
  $(".disclaimer", wrap).textContent = res.disclaimer;
  show(wrap);
}

async function check(address) {
  if (!ADDRESS_RE.test(address)) { error("That doesn't look like a Solana wallet address."); return; }
  button.disabled = true;
  const loading = el("div", { class: "card" });
  loading.append(el("h3", {}, "Reading their trades…"), el("p", { class: "status" }, "Pulling recent history and checking what happened to those coins."));
  show(loading);
  try {
    const res = await fetch(`/api/wallet?address=${encodeURIComponent(address)}`);
    const isJson = (res.headers.get("content-type") || "").includes("application/json");
    if (!isJson) { error("Wallet checks aren't available on this copy of the site."); return; }
    const body = await res.json();
    if (!res.ok) { error(body.error || "Try again in a minute."); return; }
    const u = new URL(location.href);
    u.search = `?w=${address}`;
    history.replaceState(null, "", u);
    render(body);
  } catch {
    error("Couldn't reach the checker. Try again.");
  } finally {
    button.disabled = false;
  }
}

$("#wallet-form").addEventListener("submit", (e) => { e.preventDefault(); check(input.value.trim()); });

const w = new URLSearchParams(location.search).get("w");
if (w) { input.value = w; check(w.trim()); }
