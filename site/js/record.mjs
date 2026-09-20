const $ = (s, r = document) => r.querySelector(s);
const WORD = { avoid: "Avoid", risky: "Risky", clear: "No obvious red flags", organic: "Looks organic", unknown: "Not enough data" };
const OUTCOME = { rugged: "Rugged", gone: "Market gone", alive: "Still trading" };

const ago = (ts) => {
  const mins = Math.round((Date.now() / 1000 - ts) / 60);
  if (mins < 60) return `${mins} min ago`;
  if (mins < 60 * 48) return `${Math.round(mins / 60)} h ago`;
  return `${Math.round(mins / 1440)} days ago`;
};

function el(tag, attrs = {}, text) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (text != null) n.textContent = text;
  return n;
}

try {
  const res = await fetch("/api/record");
  if (!res.ok) throw new Error();
  const { stats, scans } = await res.json();
  const box = $("#stats");
  box.replaceChildren();

  if (!scans.length) {
    box.append(el("h3", {}, "Nothing here yet"),
      el("p", { class: "status" }, "The record fills up as coins get scanned. Come back after a few scans have had 24 hours to play out."));
  } else {
    box.append(el("h3", {}, "How Lynx has done so far"));
    const dl = el("dl", { class: "market" });
    const stat = (name, value) => { const d = el("div"); d.append(el("dt", {}, name), el("dd", {}, value)); dl.append(d); };
    stat("Coins scanned", stats.scans.toLocaleString("en-US"));
    stat("Checked a day later", stats.followedUp.toLocaleString("en-US"));
    stat("Warned, then rugged", stats.caught == null ? "—" : `${stats.caught}% of ${stats.warned}`);
    stat("Cleared, rugged anyway", stats.missed == null ? "—" : `${stats.missed}% of ${stats.cleared}`);
    box.append(dl);
    box.append(el("p", { class: "status" },
      "“Warned” means Avoid or Risky. “Cleared” means No obvious red flags or Looks organic. A coin counts as rugged if its pool emptied or its market cap fell 90% within a day."));

    const body = $("#table tbody");
    for (const s of scans) {
      const tr = el("tr");
      const coin = el("td");
      coin.append(el("a", { href: `/?ca=${s.mint}`, title: s.mint }, s.symbol ? `$${s.symbol}` : `${s.mint.slice(0, 4)}…${s.mint.slice(-4)}`));
      tr.append(coin);
      tr.append(el("td", { class: `v-${s.verdict}` }, WORD[s.verdict] || s.verdict));
      tr.append(el("td", {}, String(s.score)));
      tr.append(el("td", {}, ago(s.at)));
      const out = el("td", { class: s.outcome === "alive" ? "ok" : s.outcome ? "bad" : "" },
        s.outcome ? OUTCOME[s.outcome] || s.outcome : "Waiting");
      if (s.outcomeDetail) out.title = s.outcomeDetail;
      tr.append(out);
      body.append(tr);
    }
    $("#table-card").hidden = false;
  }
} catch {
  $("#stats").replaceChildren(el("p", { class: "status" },
    "The record isn't available on this copy of the site. It needs the scan functions deployed on Netlify."));
}
