const inBrowser = typeof document !== "undefined";
const $ = (s, r = inBrowser ? document : null) => (r ? r.querySelector(s) : null);
const pct = (x) => `${Math.round((x || 0) * 100)}%`;
const money = (x) => {
  if (!x) return "—";
  if (x >= 1e6) return `$${(x / 1e6).toFixed(1)}M`;
  if (x >= 1e3) return `$${Math.round(x / 1e3)}K`;
  return `$${Math.round(x)}`;
};
const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;

const el = (tag, attrs = {}, text) => {
  const n = document.createElement(tag);   // browser only
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (text != null) n.textContent = text;
  return n;
};

// A wallet that exits everything it touches is the one to be careful of.
export function riskClass(w) {
  if (w.kind === "Pulls the plug" || w.kind === "Out before the rug") return "bad";
  if (w.kind === "Launches their own" || w.kind === "Sniper") return "bad";
  if (w.exitRate >= 0.7 || w.ruggedShare >= 0.6) return "bad";
  if ((w.informedRunners || 0) >= 2 && w.exitRate < 0.7) return "ok";
  if (w.holdRate >= 0.5 && w.ruggedShare <= 0.3) return "ok";
  return "";
}

if (inBrowser) try {
  const res = await fetch("/api/insiders");
  if (!res.ok) throw new Error();
  const { wallets, scanned, note } = await res.json();
  if (!wallets.length) {
    $("#status").textContent = scanned
      ? "No wallet has shown up early on more than one coin yet. Scan a few more."
      : "Nothing scanned on this site yet, so there's no list to build.";
  } else {
    $("#status").hidden = true;
    $("#table").hidden = false;
    const body = $("#table tbody");
    for (const w of wallets) {
      const tr = el("tr", { class: riskClass(w) });
      const cell = el("td");
      cell.append(el("a", { href: `https://solscan.io/account/${w.wallet}`, target: "_blank", rel: "noopener", title: (w.walletList || []).join("\n") }, short(w.wallet)));
      if (w.wallets > 1) cell.append(el("span", { class: "tag soft" }, `+${w.wallets - 1} wallets`));
      if (w.devCount) cell.append(el("span", { class: "tag" }, `dev on ${w.devCount}`));
      tr.append(cell);
      tr.append(el("td", { class: w.kind === "Early caller" ? "ok" : w.kind === "Sniper" || w.kind === "Launches their own" ? "bad" : "" }, w.kind || ""));
      tr.append(el("td", { class: w.informedRunners >= 2 ? "ok" : "" },
        w.informedRunners ? `${w.informedRunners} of ${w.coins}` : "—"));
      tr.append(el("td", { class: w.timedExits ? "bad" : "" },
        w.timedExits ? `${w.timedExits} of ${w.collapses}` + (w.soonestExitMinutes != null ? ` (${w.soonestExitMinutes}m before)` : "") : "—"));
      tr.append(el("td", { class: w.ledDumps ? "bad" : "" }, w.ledDumps ? `${w.ledDumps} of ${w.collapses}` : "—"));
      tr.append(el("td", {}, money(w.medianEntryMcap)));
      tr.append(el("td", {}, w.bestMultiple ? `${Math.round(w.bestMultiple)}x` : "—"));
      tr.append(el("td", { class: w.profitSol > 0 ? "ok" : w.profitSol < 0 ? "bad" : "" },
        `${w.profitSol > 0 ? "+" : ""}${w.profitSol} SOL`));

      const action = el("td");
      action.append(el("a", { href: `wallet.html?w=${w.wallet}` }, "Check"));
      tr.append(action);
      body.append(tr);
    }
    $("#note").textContent = note;
  }
} catch {
  $("#status").textContent = "This list needs the scan functions deployed on Netlify.";
}
