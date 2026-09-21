const inBrowser = typeof document !== "undefined";
const $ = (s) => (inBrowser ? document.querySelector(s) : null);

export function parseRows(text) {
  return String(text).split("\n").map((line) => line.trim()).filter(Boolean)
    .filter((line) => !line.startsWith("#"))
    .map((line) => {
      const [address = "", label = "", ...rest] = line.split(",").map((p) => p.trim());
      const clean = (label || "").toLowerCase();
      return {
        address,
        label: clean === "rug" || clean === "survivor" ? clean : "",
        note: rest.join(", "),
      };
    })
    .filter((r) => /^([1-9A-HJ-NP-Za-km-z]{32,44}|0x[a-fA-F0-9]{40})$/.test(r.address));
}

// Chunked scan: the server does a few seconds of work per call and saves its
// place, so a coin with a day of history can be read without any single call
// running long. Works on any plan.
export async function deepReplay(address, minutes, { fetcher = fetch, onWait = () => {}, maxSteps = 400 } = {}) {
  const post = (body) => fetcher("/api/replay", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });

  const startedRes = await post({ mint: address, minutes });
  const started = await startedRes.json();
  if (!started.id) return { error: started.error || "couldn't start the scan", unavailable: true };

  let failures = 0;
  for (let i = 0; i < maxSteps; i++) {
    let job;
    try {
      const res = await post({ id: started.id });
      const isJson = (res.headers?.get?.("content-type") || "application/json").includes("application/json");
      if (!isJson) throw new Error(`step returned ${res.status}`);
      job = await res.json();
      if (res.status >= 500 && !job.state) throw new Error(job.error || `step returned ${res.status}`);
    } catch (e) {
      // the progress is saved, so a crashed step can simply be tried again
      failures++;
      onWait(i, `a step didn't finish, retrying (${failures} of 4)`);
      if (failures >= 4) return { error: `the scan kept failing: ${String(e?.message || e).slice(0, 80)}` };
      await new Promise((r) => setTimeout(r, 1500 * failures));
      continue;
    }
    failures = 0;
    if (job.state === "done") return job.result;
    if (job.state === "failed") return { error: job.error || "the scan failed" };
    if (job.state === "unknown") return { error: "the job expired, try again" };
    onWait(i, job.progress || job.state);
  }
  return { error: "this coin has more history than the scan budget allows" };
}

// A replay that saw too little to judge is as bad as one that failed: read it
// properly in chunks instead of trusting a thin answer.
export function needsDeepScan(res, { isEvm, minutes, deep }) {
  if (!deep || isEvm || !(minutes > 0)) return false;
  if (res.error) return true;
  const checksWithData = (res.checks || []).filter((c) => c.risk != null).length;
  return (res.coverage ?? 1) < 0.6 || checksWithData < 8;
}

export function judge(row, res) {
  if (res.error) return "error";
  const warned = res.verdict === "avoid" || res.verdict === "risky";
  if (!row.label) return "unlabelled";
  if (row.label === "rug") return warned ? "caught" : "missed";
  return warned ? "false alarm" : "correct";
}

const SEED = `# address, rug|survivor, note
a3W4qutoEJA4232T2gwZUfgYJTetr96pU4SJMwppump, survivor, WhiteWhale: big holder sold, not a rug
Bo9jh3wsmcC2AjakLWzNmKJ3SgtZmXEcSaW7L2FAvUsU, rug, LIBRA
Ho5fkxk9uqUuVN5kt7TUFacduWCpKPAuYkM9HD3KAXA2, rug, NYC Token
5AKD6AqoaHxuePTZUfSkiHM6gpCT4tJ6UMrNwDZGpump, rug, CatFi (address unverified)
0xb095274743941e953c746f9c228da9c18bb6ec29, rug, LAPTOP on Base (scanned now, not replayed)`;

if (inBrowser) $("#input").value = SEED;

const el = (tag, attrs = {}, text) => {
  if (!inBrowser) return null;
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (text != null) n.textContent = text;
  return n;
};

let collected = [];

async function run() {
  const rows = parseRows($("#input").value);
  const minutes = Number($("#minutes").value);
  const deep = $("#deep").checked;
  if (!rows.length) { $("#status").textContent = "No valid addresses found."; return; }
  $("#run").disabled = true;
  collected = [];
  const body = $("#table tbody");
  body.replaceChildren();
  $("#out").hidden = false;

  for (const [i, row] of rows.entries()) {
    $("#status").textContent = `Scanning ${i + 1} of ${rows.length}…`;
    const isEvm = row.address.startsWith("0x");
    const url = `/api/scan?mint=${encodeURIComponent(row.address)}` +
      (isEvm || !minutes ? "&chain=auto" : `&minutes=${minutes}`);
    let res;
    try {
      const reply = await fetch(url);
      res = await reply.json();
    } catch {
      res = { error: "request failed" };
    }
    // coins with huge history can't be read inside the 10s function limit:
    // fall back to the background replay, which gets minutes instead of seconds
    if (needsDeepScan(res, { isEvm, minutes, deep })) {
      $("#status").textContent = `Coin ${i + 1} needs a chunked scan, this can take a few minutes…`;
      const deepResult = await deepReplay(row.address, minutes, {
        onWait: (n, progress) => { $("#status").textContent = `Deep scan of coin ${i + 1}: ${progress} (step ${n + 1})`; },
      });
      if (!deepResult.unavailable) res = deepResult;
      if (res.sampled) row.note = `${row.note ? row.note + "; " : ""}read first ${res.tradesRead} trades`;
    }
    const outcome = judge(row, res);
    collected.push({
      address: row.address, expected: row.label, note: row.note, outcome,
      symbol: res.symbol || "", chain: res.chain || "", verdict: res.verdict || "", score: res.score ?? null,
      error: res.error || null,
      replayed: res.minutesAfterLaunch ?? null,
      warnings: (res.banners || []).map((b) => b.key || b.title),
      organic: res.organic ? `${res.organic.passed}/${res.organic.known}` : "",
      checks: Object.fromEntries((res.checks || []).filter((c) => c.risk != null).map((c) => [c.name, c.risk])),
    });

    const tr = el("tr");
    tr.append(el("td", { title: row.address }, (res.symbol ? `$${res.symbol}` : row.address.slice(0, 8)) + (row.note ? ` (${row.note.slice(0, 24)})` : "")));
    tr.append(el("td", {}, row.label || "—"));
    tr.append(el("td", { class: `v-${res.verdict || "unknown"}` }, res.error ? "error" : res.verdict));
    tr.append(el("td", {}, res.score == null ? "—" : String(res.score)));
    tr.append(el("td", {}, res.error ? res.error.slice(0, 60) : (res.banners || []).slice(0, 3).map((b) => b.title).join(" · ")));
    tr.classList.add(outcome === "caught" || outcome === "correct" ? "ok-row" : outcome === "error" ? "" : "bad-row");
    body.append(tr);
  }

  const rugs = collected.filter((r) => r.expected === "rug" && !r.error);
  const alive = collected.filter((r) => r.expected === "survivor" && !r.error);
  const caught = rugs.filter((r) => r.outcome === "caught").length;
  const wrong = alive.filter((r) => r.outcome === "false alarm").length;
  $("#summary").textContent =
    `Caught ${caught} of ${rugs.length} rugs. False alarms on ${wrong} of ${alive.length} survivors.` +
    (collected.some((r) => r.error) ? ` ${collected.filter((r) => r.error).length} failed to scan.` : "");
  $("#status").textContent = "Done.";
  $("#run").disabled = false;
}

if (inBrowser) {
  $("#run").addEventListener("click", run);
  $("#copy").addEventListener("click", async () => {
  const text = JSON.stringify(collected, null, 1);
    try { await navigator.clipboard.writeText(text); $("#copy").textContent = "Copied"; }
    catch { $("#copy").textContent = "Copy failed"; }
    setTimeout(() => ($("#copy").textContent = "Copy results for tuning"), 2000);
  });
}
