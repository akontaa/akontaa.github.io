// OFFLINE: keeps a copy of the app's own files so it can open without internet.
// Shop data is never stored here.
const FILES = ["./", "styles.css?v=23", "config.js?v=23", "db.js?v=23", "app.js?v=23", "logo.png?v=23", "icon.png?v=23"];

self.addEventListener("install", event => {
  self.skipWaiting();
  event.waitUntil(caches.open("shop-sales").then(cache => cache.addAll(FILES)));
});

// Use the internet first, so updates arrive. Use the copy only when that fails.
self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET" || new URL(request.url).origin !== location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open("shop-sales");
    try {
      const response = await fetch(request);
      if (response.ok) await cache.put(request, response.clone());
      return response;
    } catch (error) {
      const copy = await cache.match(request) || await cache.match(request, { ignoreSearch: true });
      if (copy) return copy;
      throw error;
    }
  })());
});
