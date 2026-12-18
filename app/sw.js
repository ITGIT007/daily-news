// Service worker: giao diện mở được cả khi mất mạng; dữ liệu tin luôn ưu tiên bản mới nhất từ mạng.
const CACHE = 'dn-__BUILD__';
const SHELL = ['./', 'index.html', 'runtime.js?v=__BUILD__', 'gas-worker.js?v=__BUILD__', 'gas-shim.js?v=__BUILD__', 'code.js?v=__BUILD__', 'manifest.webmanifest', 'icons/icon.svg'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin || e.request.method !== 'GET') return;
  const isData = u.pathname.includes('/data/');
  e.respondWith(
    fetch(e.request).then(r => {
      // Lưu bản sao để đọc offline: giao diện + dữ liệu sheet + nội dung bài đã mở
      if (r.ok) { const cp = r.clone(); caches.open(CACHE).then(c => c.put(isData ? u.pathname : e.request, cp)); }
      return r;
    }).catch(() => caches.match(isData ? u.pathname : e.request).then(r => r || (e.request.mode === 'navigate' ? caches.match('index.html') : Response.error())))
  );
});
