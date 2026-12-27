const CACHE_NAME = 'mm-mobile-v1';
const CORE = ['./', './index.html', './manifest.json', './icons/icon-192.png'];

self.addEventListener('install', (ev) => {
  ev.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(CORE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (ev) => {
  ev.waitUntil(
    caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (ev) => {
  if (ev.request.method !== 'GET') return;
  const u = new URL(ev.request.url);
  if (u.origin !== self.location.origin) return;
  ev.respondWith(
    caches.match(ev.request).then((cached) =>
      fetch(ev.request)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(ev.request, copy));
          }
          return res;
        })
        .catch(() => cached)
    )
  );
});
