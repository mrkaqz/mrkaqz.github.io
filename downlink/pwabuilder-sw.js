const CACHE = "downlink-v4.13";

const APP_ASSETS = [
  "./",
  "./index.html",
  "./config.html",
  "./DLTime.js",
  "./config.js",
  "./PowerDrive.xml",
  "./PD-Map.webp",
  "./manifest.json",
  "./icon-72.png",
  "./icon-96.png",
  "./icon-128.png",
  "./icon-256.png",
  "./icon-512.png",
  "./offline.html"
];

// How long to wait for the network before falling back to the cached copy.
const NETWORK_TIMEOUT_MS = 4000;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) =>
      // cache: "reload" skips the browser's HTTP cache, so a new version
      // never gets filled with files left over from the previous one.
      cache.addAll(APP_ASSETS.map((url) => new Request(url, { cache: "reload" })))
    )
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// Network first: when online the app always gets the latest files (and the
// cache is refreshed with them); when offline or the network is too slow,
// the cached copy is used.
self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const sameOrigin = new URL(req.url).origin === self.location.origin;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    // Same-origin files are re-checked with the server instead of the HTTP cache.
    const network = (sameOrigin ? fetch(req.url, { cache: "no-cache" }) : fetch(req)).then((res) => {
      if (sameOrigin && res.ok) cache.put(req, res.clone());
      return res;
    });
    network.catch(() => {});
    const timeout = new Promise((resolve) => setTimeout(resolve, NETWORK_TIMEOUT_MS));
    try {
      const res = await Promise.race([network, timeout]);
      if (res) return res;
    } catch (e) {
      // offline: fall through to the cache
    }
    const cached = await cache.match(req, { ignoreSearch: req.mode === "navigate" });
    if (cached) return cached;
    try {
      return await network;
    } catch (e) {
      if (req.mode === "navigate") return (await cache.match("./offline.html")) || Response.error();
      return Response.error();
    }
  })());
});
