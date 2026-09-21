// Right-click a contract address anywhere, or press Alt+L, and Lynx opens with it.
const SITE_KEY = "lynxSite";
const DEFAULT_SITE = "https://lynxscan.netlify.app";
const ADDRESS = /[1-9A-HJ-NP-Za-km-z]{32,44}|0x[a-fA-F0-9]{40}/;

async function site() {
  const stored = await chrome.storage.sync.get(SITE_KEY);
  return (stored[SITE_KEY] || DEFAULT_SITE).replace(/\/+$/, "");
}

async function openScan(address) {
  if (!address) return;
  const base = await site();
  chrome.windows.create({
    url: `${base}/?ca=${encodeURIComponent(address)}`,
    type: "popup", width: 460, height: 900,
  });
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: "lynx-scan",
    title: "Scan with Lynx",
    contexts: ["selection", "link", "page"],
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const fromSelection = info.selectionText?.match(ADDRESS)?.[0];
  const fromLink = info.linkUrl?.match(ADDRESS)?.[0];
  const fromPage = info.pageUrl?.match(ADDRESS)?.[0];
  let address = fromSelection || fromLink || fromPage;
  if (!address && tab?.id) {
    // last resort: look at the page itself
    const [{ result } = {}] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => document.body.innerText.match(/[1-9A-HJ-NP-Za-km-z]{32,44}|0x[a-fA-F0-9]{40}/)?.[0] || null,
    }).catch(() => []);
    address = result;
  }
  openScan(address);
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "scan-clipboard") return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = tab?.url || "";
  const fromUrl = url.match(ADDRESS)?.[0];
  if (fromUrl) { openScan(fromUrl); return; }
  if (tab?.id) {
    const [{ result } = {}] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async () => {
        try { return (await navigator.clipboard.readText()).match(/[1-9A-HJ-NP-Za-km-z]{32,44}|0x[a-fA-F0-9]{40}/)?.[0] || null; }
        catch { return null; }
      },
    }).catch(() => []);
    openScan(result);
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "lynx-scan") openScan(msg.address);
});
