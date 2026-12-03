// Network first (so updates show up right away), cached copy when offline / flaky.
const CACHE = 'music-guesser-v12';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  const mine = url.origin === location.origin || url.hostname === 'unpkg.com';
  if (e.request.method !== 'GET' || !mine) return; // music APIs and audio go straight to the network
  e.respondWith(
    // 'no-cache' = always check for a newer version (navigation requests can't take options, so refetch by URL)
    fetch(e.request.mode === 'navigate' ? url.href : e.request, { cache: 'no-cache' })
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true })),
  );
});
