// Uygulama kabuğunu önbelleğe alır (çevrimdışı açılış). Kitaplar IndexedDB'de, API çağrıları hiç önbelleğe alınmaz.
const VERSION = 'v1.12.1';
// Aynı alan adında başka uygulamalar da var (ör. nieuws-b1): yalnızca kendi eski önbelleklerimizi sil.
const OURS = /^v\d+\.\d+\.\d+$/;
const SHELL = ['./', 'index.html', 'css/app.css', 'js/app.js', 'js/db.js', 'js/zip.js', 'js/text.js',
  'js/importers.js', 'js/engines.js', 'js/player.js', 'js/dict.js', 'js/stats.js', 'js/clean.js', 'js/studio.js', 'js/kaggle.js', 'js/narrators.js', 'js/reel.js', 'kaggle/studio.py', 'kaggle/links.py', 'js/extras.js', 'js/discover.js', 'js/vikikaynak.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/apple-touch-icon.png'];
const CDN = ['cdn.jsdelivr.net'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => OURS.test(k) && k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (url.origin === location.origin) {
    // önce ağ (güncellemeler hemen gelsin), ağ yoksa önbellek
    e.respondWith(fetch(e.request).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); }
      return res;
    }).catch(() => caches.open(VERSION).then((c) => c.match(e.request, { ignoreSearch: true }))));
  } else if (CDN.includes(url.hostname)) {
    e.respondWith(caches.open('cdn').then(async (c) => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok) c.put(e.request, res.clone());
      return res;
    }));
  }
});
