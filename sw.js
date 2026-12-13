const CACHE = "ride-log-v16";
const ASSETS = ["./", "index.html", "style.css?v=16", "app-1.js?v=16", "app-2.js?v=16", "app-3.js?v=16", "app-4.js?v=16", "manifest.webmanifest", "icon.svg"];
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
/* 画面とプログラムは「ネット優先」: オンラインなら常に最新を取り、
   オフラインのときだけキャッシュで開く。これで古い版が残らない。
   アイコン等の変わらないものはキャッシュ優先のまま。 */
function isCode(url, request) {
  if (request.mode === "navigate") return true;
  return /\.(?:html|js|css)$/.test(url.pathname);
}
/* CDN（地図ライブラリ・SQLite変換）と地図タイルは、一度読んだら端末に残して
   オフラインでも使えるようにする（中身が変わらないものだけ） */
function isRuntimeCacheable(url) {
  return url.hostname === "unpkg.com" || url.hostname === "cdnjs.cloudflare.com" ||
    url.hostname === "tile.openstreetmap.org";
}
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) {
    if (e.request.method === "GET" && isRuntimeCacheable(url)) {
      e.respondWith(
        caches.open(CACHE).then((c) => c.match(e.request)).then((hit) => hit || fetch(e.request).then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
          return res;
        }))
      );
    }
    return;
  }
  if (e.request.method !== "GET") return;
  if (isCode(url, e.request)) {
    e.respondWith(
      fetch(e.request).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
        return res;
      }).catch(() => caches.match(e.request).then((hit) => hit || caches.match("index.html")))
    );
    return;
  }
  e.respondWith(
    caches.match(e.request).then((hit) => hit || fetch(e.request).then((res) => {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy));
      return res;
    }).catch(() => caches.match("index.html")))
  );
});
