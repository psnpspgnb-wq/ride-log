const CACHE = "ride-log-v30";
const TILE_CACHE = "ride-log-tiles";
const ASSETS = ["./", "index.html", "style.css?v=30", "app-1.js?v=30", "app-2.js?v=30", "app-3.js?v=30", "app-4.js?v=30", "app-5.js?v=30", "manifest.webmanifest", "icon.svg"];
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== TILE_CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
/* 画面とプログラムは「ネット優先」: オンラインなら常に最新を取り、
   オフラインのときだけキャッシュで開く。これで古い版が残らない。
   アイコン等の変わらないものはキャッシュ優先のまま。
   ただし、サイトが404等を返した場合は「成功」として扱わず、
   キャッシュで開く（リポジトリ非公開化でサイトが消えても、
   保存済みのアプリとGoogleログインの戻り先が生き続けるように）。 */
function isCode(url, request) {
  if (request.mode === "navigate") return true;
  return /\.(?:html|js|css)$/.test(url.pathname);
}
/* CDN（地図ライブラリ・SQLite変換）と地図タイルは、一度読んだら端末に残して
   オフラインでも使えるようにする（中身が変わらないものだけ） */
function isRuntimeCacheable(url) {
  return url.hostname === "unpkg.com" || url.hostname === "cdnjs.cloudflare.com" ||
    url.hostname === "fonts.googleapis.com" || url.hostname === "fonts.gstatic.com";
}
function isTile(url) { return url.hostname === "tile.openstreetmap.org"; }
function trimTiles() {
  /* タイルは版更新で消さず、増えすぎたら古いものから間引く */
  return caches.open(TILE_CACHE).then((c) => c.keys()).then((keys) => {
    if (keys.length <= 900) return;
    return caches.open(TILE_CACHE).then((c) =>
      Promise.all(keys.slice(0, keys.length - 800).map((k) => c.delete(k))));
  }).catch(() => {});
}
function cacheIfOk(request, res) {
  if (res && res.ok) {
    const copy = res.clone();
    caches.open(CACHE).then((c) => c.put(request, copy));
  }
  return res;
}
function fromCache(request) {
  return caches.match(request, { ignoreSearch: true }).then((hit) => hit || caches.match("index.html"));
}
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) {
    if (e.request.method === "GET" && isTile(url)) {
      e.respondWith(
        caches.open(TILE_CACHE).then((c) => c.match(e.request)).then((hit) => hit || fetch(e.request).then((res) => {
          if (res && res.ok) { const copy = res.clone(); caches.open(TILE_CACHE).then((c) => c.put(e.request, copy)).then(trimTiles); }
          return res;
        }))
      );
    } else if (e.request.method === "GET" && isRuntimeCacheable(url)) {
      e.respondWith(
        caches.open(CACHE).then((c) => c.match(e.request)).then((hit) => hit || fetch(e.request).then((res) => cacheIfOk(e.request, res)))
      );
    }
    return;
  }
  if (e.request.method !== "GET") return;
  if (isCode(url, e.request)) {
    e.respondWith(
      fetch(e.request).then((res) => {
        if (res.ok) return cacheIfOk(e.request, res);
        /* サイトが消えた（404等）場合はキャッシュで開く。
           Googleログインの戻り（#access_token付き）もここで受け止める */
        return fromCache(e.request).then((hit) => hit || res);
      }).catch(() => fromCache(e.request))
    );
    return;
  }
  e.respondWith(
    caches.match(e.request).then((hit) => hit || fetch(e.request).then((res) => cacheIfOk(e.request, res)).catch(() => caches.match("index.html")))
  );
});
