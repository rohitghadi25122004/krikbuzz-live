// Offline support and push alerts. Plain script: it is served as it is, not bundled.
const SHELL = 'kb-shell-1';
const ASSETS = 'kb-assets-1';
const DATA = 'kb-data-1';
const SHELL_FILES = ['/', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/badge-96.png'];
const MAX_ASSETS = 30;
const MAX_DATA = 20;
const NAVIGATION_WAIT_MS = 4000;
/** Public score data only. Nothing personal (auth, predictions, chat) is ever stored. */
const SCORE_DATA = /^\/api\/matches(\/[^/]+(\/(balls|summaries))?)?$/;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const shell = await caches.open(SHELL);
    await shell.addAll(SHELL_FILES.map((url) => new Request(url, { cache: 'reload' })));
    // The page that installs us loaded its script and styles before we existed, so store them now.
    const html = await (await shell.match('/')).text();
    const files = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
    await (await caches.open(ASSETS)).addAll(files);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith('kb-') && ![SHELL, ASSETS, DATA].includes(name)) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') event.respondWith(page(event));
  else if (url.pathname.startsWith('/assets/')) event.respondWith(asset(event));
  else if (SCORE_DATA.test(url.pathname)) event.respondWith(scoreData(event, url));
  else if (SHELL_FILES.includes(url.pathname)) event.respondWith(shellFile(event));
});

async function put(cacheName, key, response, max) {
  const cache = await caches.open(cacheName);
  await cache.put(key, response);
  if (!max) return;
  const keys = await cache.keys();
  await Promise.all(keys.slice(0, Math.max(0, keys.length - max)).map((k) => cache.delete(k)));
}

/** Network first; the stored app when there is no network, or it is too slow to wait for. */
async function page(event) {
  const network = fetch(event.request).then((response) => {
    if (response.ok && (response.headers.get('Content-Type') || '').includes('text/html')) event.waitUntil(put(SHELL, '/', response.clone()));
    return response;
  });
  event.waitUntil(network.catch(() => {}));
  const stored = await (await caches.open(SHELL)).match('/');
  if (!stored) return network;
  const slow = new Promise((resolve) => { setTimeout(resolve, NAVIGATION_WAIT_MS, stored); });
  try {
    const response = await Promise.race([network, slow]);
    return response.status >= 500 ? stored : response;
  } catch { return stored; }
}

/** File names carry a content hash, so a stored copy is always right. */
async function asset(event) {
  const cache = await caches.open(ASSETS);
  const stored = await cache.match(event.request);
  if (stored) return stored;
  const response = await fetch(event.request);
  if (response.ok) event.waitUntil(put(ASSETS, event.request, response.clone(), MAX_ASSETS));
  return response;
}

async function shellFile(event) {
  try { return await fetch(event.request); }
  catch (err) {
    const stored = await (await caches.open(SHELL)).match(event.request);
    if (stored) return stored;
    throw err;
  }
}

async function scoreData(event, url) {
  try {
    const response = await fetch(event.request);
    // One copy per address without its query. `patch` answers are fragments, not the whole list.
    if (response.ok && !url.searchParams.has('patch')) event.waitUntil(put(DATA, url.pathname, response.clone(), MAX_DATA));
    return response;
  } catch (err) {
    const stored = await (await caches.open(DATA)).match(url.pathname);
    if (!stored) throw err;
    const headers = new Headers(stored.headers);
    headers.set('X-From-Cache', '1');
    return new Response(stored.body, { status: 200, headers });
  }
}

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data?.json() ?? {}; } catch { /* show the plain alert below */ }
  event.waitUntil(self.registration.showNotification(data.title || 'Krikbuzz Live', {
    body: data.body || 'Something happened in the match.',
    tag: data.tag || 'krikbuzz',
    renotify: true,
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-96.png',
    data: { url: data.url || '/' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || '/', self.location.origin);
  const target = url.origin === self.location.origin ? url.href : self.location.origin;
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const same = pages.find((p) => p.url === target);
    if (same) { await same.focus(); return; }
    const any = pages[0];
    if (any) {
      try { await any.navigate(target); await any.focus(); return; } catch { /* a page we do not control: open a new one */ }
    }
    await self.clients.openWindow(target);
  })());
});
