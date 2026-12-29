// OFFLINE: keeps a copy of the app's own files so it can open without internet.
// Shop data is never stored here.
const FILES = ["./", "styles.css?v=27", "config.js?v=27", "db.js?v=27", "app.js?v=27", "logo.png?v=27", "icon.png?v=27"];

self.addEventListener("install", event => {
  self.skipWaiting();
  event.waitUntil(caches.open("shop-sales").then(cache => cache.addAll(FILES)));
});

// remove copies of old versions
self.addEventListener("activate", event => {
  event.waitUntil(caches.open("shop-sales").then(async cache => {
    const wanted = FILES.map(file => new URL(file, location.href).href);
    for (const request of await cache.keys()) if (!wanted.includes(request.url)) await cache.delete(request);
  }));
});

self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open("shop-sales");
    const copy = await cache.match(request);
    const fresh = fetch(request).then(async response => {
      if (response.ok) await cache.put(request, response.clone());
      return response;
    });
    event.waitUntil(fresh.catch(() => {}));
    // Files with a version number: open the saved copy at once, and renew it behind the scenes.
    if (copy && url.search.startsWith("?v=")) return copy;
    // The page itself: internet first, so updates arrive, but a weak network gets 3 seconds only.
    try {
      if (!copy) return await fresh;
      return await Promise.race([fresh, new Promise((resolve, reject) => setTimeout(reject, 3000))]);
    } catch (error) {
      const saved = copy || await cache.match(request, { ignoreSearch: true });
      if (saved) return saved;
      throw error;
    }
  })());
});
