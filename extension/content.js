// On trading sites, drop a small Lynx button next to the address in the URL.
const ADDRESS = /[1-9A-HJ-NP-Za-km-z]{32,44}|0x[a-fA-F0-9]{40}/;

function addressForPage() {
  return location.href.match(ADDRESS)?.[0]
    || document.querySelector("[data-address], [data-mint]")?.getAttribute("data-address")
    || null;
}

function mount() {
  if (document.getElementById("lynx-fab")) return;
  const address = addressForPage();
  if (!address) return;
  const b = document.createElement("button");
  b.id = "lynx-fab";
  b.type = "button";
  b.textContent = "Scan with Lynx";
  b.title = address;
  b.addEventListener("click", () => chrome.runtime.sendMessage({ type: "lynx-scan", address }));
  document.body.appendChild(b);
}

let lastUrl = location.href;
setInterval(() => {
  if (location.href !== lastUrl) {           // these sites swap pages without reloading
    lastUrl = location.href;
    document.getElementById("lynx-fab")?.remove();
  }
  mount();
}, 1200);
mount();
