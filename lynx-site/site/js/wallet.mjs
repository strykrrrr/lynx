// The wallet check page: verdict, record, PnL, and every position.
const $ = (s, r = document) => r.querySelector(s);
const out = $("#out");
const input = $("#addr");
const button = $("#check");
const chainPicker = $("#wchain");
const ADDRESS_RE = /^([1-9A-HJ-NP-Za-km-z]{32,44}|0x[a-fA-F0-9]{40})$/;
const STATUS = { open: "Holding", partial: "Partly sold", closed: "Closed" };
const EXPLORER = {
  solana: (a) => `https://solscan.io/account/${a}`,
  ethereum: (a) => `https://etherscan.io/address/${a}`,
  base: (a) => `https://basescan.org/address/${a}`,
  bsc: (a) => `https://bscscan.com/address/${a}`,
  robinhood: (a) => `https://explorer.chain.robinhood.com/address/${a}`,
};
const view = { filter: "all", sort: "newest" };

const el = (tag, attrs = {}, text) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (text != null) n.textContent = text;
  return n;
};
const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const amount = (x) => (Math.abs(x) >= 100 ? Math.round(x).toLocaleString("en-US") : String(Math.round(x * 100) / 100));
const signed = (x, unit) => (x == null ? "—" : `${x > 0 ? "+" : x < 0 ? "−" : ""}${amount(Math.abs(x))} ${unit}`);
const duration = (sec) => {
  if (sec == null) return "—";
  if (sec < 90) return `${sec}s`;
  if (sec < 5400) return `${Math.round(sec / 60)} min`;
  if (sec < 172_800) return `${Math.round(sec / 3600)} h`;
  return `${Math.round(sec / 86_400)} d`;
};
const coinName = (p) => (p.symbol ? `$${p.symbol}` : short(p.mint));

function show(node) { out.hidden = false; out.replaceChildren(node); }

function error(message) {
  const card = el("div", { class: "card error" });
  card.append(el("h3", {}, "Couldn't check that wallet"), el("p", {}, message));
  show(card);
}

function renderPositions(wrap, res) {
  const unit = res.unit || "SOL";
  const all = res.positions || res.recent || [];
  const byFilter = {
    all: () => true,
    holding: (p) => p.status !== "closed",
    closed: (p) => p.status === "closed",
  }[view.filter];
  const bySort = {
    newest: (a, b) => (b.lastTs || 0) - (a.lastTs || 0),
    best: (a, b) => (b.pnl ?? -1e12) - (a.pnl ?? -1e12),
    worst: (a, b) => (a.pnl ?? 1e12) - (b.pnl ?? 1e12),
    biggest: (a, b) => b.spent - a.spent,
  }[view.sort];
  const list = all.filter(byFilter).sort(bySort);

  const body = $(".positions tbody", wrap);
  body.replaceChildren();
  for (const p of list) {
    const tr = el("tr");
    const coin = el("td");
    const scanUrl = `/?ca=${p.mint}${res.chain && res.chain !== "solana" ? `&chain=${res.chain}` : ""}`;
    coin.append(el("a", { href: scanUrl, title: p.mint }, coinName(p)));
    tr.append(coin);

    const status = el("td", { class: `status-${p.status}` }, STATUS[p.status] || "—");
    if (p.status === "partial" && p.soldShare != null) status.title = `Sold ${Math.round(p.soldShare * 100)}% of the bag`;
    tr.append(status);
    tr.append(el("td", {}, `${amount(p.spent)} ${unit}`));
    tr.append(el("td", {}, p.received ? `${amount(p.received)} ${unit}` : "—"));

    const pnl = el("td", { class: p.pnl > 0 ? "ok" : p.pnl < 0 ? "bad" : "" });
    pnl.textContent = p.pnl == null ? "—"
      : `${signed(p.pnl, unit)}${p.pnlPct != null ? ` (${p.pnlPct > 0 ? "+" : ""}${p.pnlPct}%)` : ""}`;
    if (p.status !== "closed")
      pnl.title = p.unrealized == null
        ? `Banked ${signed(p.realized, unit)}; no current price for the rest`
        : `Banked ${signed(p.realized, unit)}, still riding ${signed(p.unrealized, unit)}`;
    tr.append(pnl);

    tr.append(el("td", {}, p.status === "closed" ? duration(p.heldSec) : "still in"));
    tr.append(el("td", {}, p.secondsAfterLaunch == null ? "—"
      : p.secondsAfterLaunch <= 60 ? "first minute" : `${duration(p.secondsAfterLaunch)} in`));
    tr.append(el("td", { class: p.dead ? "bad" : p.dead === false ? "ok" : "" },
      p.dead == null ? "—" : p.dead ? "dead" : "alive"));
    body.append(tr);
  }
  if (!list.length) {
    const tr = el("tr");
    tr.append(el("td", { colspan: "8", class: "status" }, "Nothing in this view."));
    body.append(tr);
  }

  const txs = (res.readTransactions || 0).toLocaleString("en-US");
  $(".history-note", wrap).textContent = res.full
    ? `${all.length} coins across ${txs} transactions${res.complete ? ", the wallet's whole history." : ", as far back as Lynx could read."}`
    : `${all.length} coins from the most recent ${txs} transactions. Load the full history for older positions.`;
}

async function loadFullHistory(address, chain, wrap) {
  const btn = $(".load-full", wrap);
  const status = $(".full-status", wrap);
  btn.disabled = true;
  try {
    if (chain !== "solana") {
      status.textContent = "Reading the full history…";
      const res = await fetch(`/api/wallet?address=${encodeURIComponent(address)}&chain=${chain}&full=1`);
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || "failed");
      render(body);
      return;
    }
    // Solana wallets can have years of history: read it a few seconds at a time
    const post = (b) => fetch("/api/wallet", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b),
    });
    const started = await (await post({ address })).json();
    if (!started.id) throw new Error(started.error || "couldn't start");
    let failures = 0;
    for (let i = 0; i < 300; i++) {
      let job;
      try {
        const res = await post({ id: started.id });
        if (!(res.headers.get("content-type") || "").includes("application/json")) throw new Error("a step didn't finish");
        job = await res.json();
      } catch (e) {
        if (++failures >= 4) throw e;
        status.textContent = "A step didn't finish, retrying…";
        await new Promise((r) => setTimeout(r, 1500 * failures));
        continue;
      }
      failures = 0;
      if (job.state === "done") { render(job.result); return; }
      if (job.state === "failed") throw new Error(job.error || "failed");
      status.textContent = `Reading the full history: ${job.progress}`;
    }
    throw new Error("this wallet has more history than Lynx reads in one go");
  } catch (e) {
    status.textContent = `Couldn't load the full history: ${e.message}`;
    btn.disabled = false;
  }
}

function render(res) {
  const wrap = el("div", { class: `v-${res.verdict}` });
  wrap.append($("#tpl-wallet").content.cloneNode(true));
  const unit = res.unit || "SOL";
  const chain = res.chain || "solana";

  $(".coin", wrap).textContent = `${short(res.address)}${chain !== "solana" ? ` on ${chainPicker.selectedOptions[0]?.textContent || chain}` : ""}`;
  $(".word", wrap).textContent = res.kind.label;
  $(".score", wrap).textContent = res.headline + (res.cached ? " (checked in the last few minutes)" : "");
  $(".advice", wrap).textContent = res.advice;

  const ring = $(".ring-fill", wrap);
  const fill = { avoid: 0.95, risky: 0.6, clear: 0.25, unknown: 0.08 }[res.verdict] ?? 0.5;
  requestAnimationFrame(() => requestAnimationFrame(() => { ring.style.strokeDashoffset = String(326.7 * (1 - fill)); }));

  // the record
  const s = res.stats;
  const stats = $(".verdict-card .market", wrap);
  const stat = (box, name, value, cls = "") => {
    const d = el("div");
    d.append(el("dt", {}, name), el("dd", { class: cls }, value));
    box.append(d);
  };
  stat(stats, "Coins traded", String(s.tokens));
  if (s.medianHoldSec != null) stat(stats, "Typical hold", duration(s.medianHoldSec));
  if (s.winRate != null) stat(stats, "Positions in profit", `${Math.round(s.winRate * 100)}%`);
  if (s.deadRate != null) stat(stats, "Their coins now dead", `${Math.round(s.deadRate * 100)}%`);
  stat(stats, "First minute buys", `${s.snipes} of ${s.tokens}`);

  for (const n of res.notes) {
    const li = el("li", { class: `note-${n.tone}` });
    li.append(el("span", { class: "dot" }), el("span", {}, n.text));
    $(".notes", wrap).append(li);
  }

  // profit and loss
  const pnl = $(".pnl-stats", wrap);
  const tone = (x) => (x == null ? "" : x >= 0 ? "ok" : "bad");
  stat(pnl, "Realized", signed(s.realizedPnl, unit), tone(s.realizedPnl));
  stat(pnl, "On open positions", s.unrealizedPnl == null ? "no price" : signed(s.unrealizedPnl, unit), tone(s.unrealizedPnl));
  stat(pnl, "Still holding", `${(s.openPositions || 0) + (s.partialPositions || 0)} coins`);
  stat(pnl, "Closed", `${s.closedPositions || 0} coins`);
  if (s.bestTrade) stat(pnl, "Best trade", `${coinName(s.bestTrade)} ${signed(s.bestTrade.total, unit)}`, "ok");
  if (s.worstTrade && s.worstTrade.total < 0) stat(pnl, "Worst trade", `${coinName(s.worstTrade)} ${signed(s.worstTrade.total, unit)}`, "bad");

  // positions
  renderPositions(wrap, res);
  wrap.querySelectorAll(".seg button").forEach((b) => b.addEventListener("click", () => {
    wrap.querySelectorAll(".seg button").forEach((x) => x.classList.toggle("on", x === b));
    view.filter = b.dataset.filter;
    renderPositions(wrap, res);
  }));
  wrap.querySelectorAll(".seg button").forEach((b) => b.classList.toggle("on", b.dataset.filter === view.filter));
  const sort = $(".sort", wrap);
  sort.value = view.sort;
  sort.addEventListener("change", (e) => { view.sort = e.target.value; renderPositions(wrap, res); });

  const loadFull = $(".load-full", wrap);
  if (res.full) loadFull.remove();
  else loadFull.addEventListener("click", () => loadFullHistory(res.address, chain, wrap));

  const follow = $(".copy-follow", wrap);
  if (chain !== "solana") follow.remove();       // the bot follows Solana wallets
  else follow.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(`/follow ${res.address}`); follow.textContent = "Copied, paste it to the Lynx bot"; }
    catch { follow.textContent = `/follow ${res.address}`; }
    setTimeout(() => (follow.textContent = "Copy the follow command"), 3000);
  });
  $(".links", wrap).append(el("a", { href: (EXPLORER[chain] || EXPLORER.solana)(res.address), target: "_blank", rel: "noopener" }, "See the wallet"));
  $(".disclaimer", wrap).textContent = res.disclaimer;
  show(wrap);
}

async function check(address) {
  if (!ADDRESS_RE.test(address)) { error("That doesn't look like a wallet address."); return; }
  const chain = address.startsWith("0x")
    ? (chainPicker.value === "solana" ? "ethereum" : chainPicker.value) : "solana";
  chainPicker.value = chain;
  button.disabled = true;
  const loading = el("div", { class: "card" });
  loading.append(el("h3", {}, "Reading their trades…"),
    el("p", { class: "status" }, "Pulling recent history, working out PnL, and checking what happened to those coins."));
  show(loading);
  try {
    const res = await fetch(`/api/wallet?address=${encodeURIComponent(address)}&chain=${chain}`);
    if (!(res.headers.get("content-type") || "").includes("application/json")) {
      error("Wallet checks aren't available on this copy of the site."); return;
    }
    const body = await res.json();
    if (!res.ok) { error(body.error || "Try again in a minute."); return; }
    const u = new URL(location.href);
    u.search = chain === "solana" ? `?w=${address}` : `?w=${address}&chain=${chain}`;
    history.replaceState(null, "", u);
    render(body);
  } catch {
    error("Couldn't reach the checker. Try again.");
  } finally {
    button.disabled = false;
  }
}

$("#wallet-form").addEventListener("submit", (e) => { e.preventDefault(); check(input.value.trim()); });
input.addEventListener("input", () => {
  // pasting an 0x address switches off Solana automatically
  const v = input.value.trim();
  if (v.startsWith("0x") && chainPicker.value === "solana") chainPicker.value = "ethereum";
  if (!v.startsWith("0x") && v.length > 30) chainPicker.value = "solana";
});

const params = new URLSearchParams(location.search);
if (params.get("chain")) chainPicker.value = params.get("chain");
const w = params.get("w");
if (w) { input.value = w; check(w.trim()); }
