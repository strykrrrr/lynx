// Tiny service worker: keeps the shell available offline so the app opens
// instantly, but never caches scan results, which must always be live.
const SHELL = "lynx-shell-v1";
const FILES = ["/", "/index.html", "/styles.css", "/js/app.mjs", "/js/engine.mjs",
  "/js/fakes.mjs", "/js/card.mjs", "/js/chart.mjs", "/js/organic.mjs", "/js/social.mjs",
  "/js/selloff.mjs", "/js/bubbles.mjs", "/js/copytrade.mjs", "/assets/logo.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== SHELL).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.pathname.startsWith("/api/")) return;   // always live
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok && url.origin === location.origin) {
          const copy = res.clone();
          caches.open(SHELL).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request).then((hit) => hit || caches.match("/index.html")))
  );
});
