const ADDRESS = /[1-9A-HJ-NP-Za-km-z]{32,44}|0x[a-fA-F0-9]{40}/;
const $ = (id) => document.getElementById(id);

chrome.storage.sync.get("lynxSite").then(({ lynxSite }) => {
  if (lynxSite) $("site").value = lynxSite;
});
$("site").addEventListener("change", () =>
  chrome.storage.sync.set({ lynxSite: $("site").value.trim().replace(/\/+$/, "") }));

function scan(text) {
  const address = (text || "").match(ADDRESS)?.[0];
  if (!address) { $("ca").focus(); return; }
  chrome.runtime.sendMessage({ type: "lynx-scan", address });
  window.close();
}

$("scan").addEventListener("click", () => scan($("ca").value));
$("ca").addEventListener("keydown", (e) => { if (e.key === "Enter") scan($("ca").value); });
$("paste").addEventListener("click", async () => {
  try { scan(await navigator.clipboard.readText()); } catch { $("ca").focus(); }
});

// prefill from the current tab
chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
  const found = tab?.url?.match(ADDRESS)?.[0];
  if (found) $("ca").value = found;
});
