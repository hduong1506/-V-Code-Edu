/* V-Code Edu — Service Worker (offline support, fast & version-consistent).
   Strategies:
   - Core app shell (~22 files): precached in small batches at install so updates never flood the server.
   - Same-origin JS/CSS: network-first (short timeout fallback to cache) so ES modules never mix old & new versions.
   - Same-origin JSON/images/assets: stale-while-revalidate.
   - Code runtimes & CDN libraries (Pyodide, KaTeX, Firebase SDK, fonts, WebLLM loader): cache-first in long-lived cache.
   - API calls (/api/*), Firestore/Auth channels, non-GET: network only (never cached).
   - Navigations: network-first, falling back to the cached app shell when offline. */

const VERSION = 'v3.1.5';
const SHELL_CACHE = `vcode-shell-${VERSION}`;
const ASSET_CACHE = `vcode-assets-${VERSION}`;
const RUNTIME_CACHE = 'vcode-runtime-v1';

const CORE_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './assets/icons/mark-96.png',
  './css/tokens.css',
  './css/base.css',
  './css/components.css',
  './css/shell.css',
  './css/vbot.css',
  './js/main.js',
  './js/config.js',
  './js/core/dom.js',
  './js/core/idb.js',
  './js/core/net.js',
  './js/core/router.js',
  './js/core/store.js',
  './js/core/theme.js',
  './js/core/ui.js',
  './js/components/icons.js',
  './js/services/auth.js',
  './js/services/firebase.js',
  './js/services/progress.js',
  './js/services/conversations.js',
  './js/services/local-ai.js',
  './js/services/local-ai-worker.js',
];

const RUNTIME_HOSTS = ['cdn.jsdelivr.net', 'cdnjs.cloudflare.com', 'fonts.googleapis.com', 'fonts.gstatic.com', 'www.gstatic.com', 'esm.run'];

async function cacheInBatches(cache, urls, batchSize = 6) {
  for (let i = 0; i < urls.length; i += batchSize) {
    const slice = urls.slice(i, i + batchSize);
    await Promise.all(
      slice.map((url) => cache.add(new Request(url, { cache: 'reload' })).catch((err) => console.warn('[sw] precache skip', url, err?.message))),
    );
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    await cacheInBatches(cache, CORE_SHELL, 6);
  })());
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = new Set([SHELL_CACHE, ASSET_CACHE, RUNTIME_CACHE]);
    for (const key of await caches.keys()) if (!keep.has(key) && key.startsWith('vcode-')) await caches.delete(key);
    await self.clients.claim();
  })());
});

async function networkFirstCode(request, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const res = await fetch(request);
    if (res && res.ok && res.type !== 'opaque') cache.put(request, res.clone()).catch(() => {});
    return res;
  } catch {
    const cached = (await cache.match(request, { ignoreVary: true })) || (await caches.match(request, { ignoreSearch: true, ignoreVary: true }));
    return cached || new Response('Offline', { status: 503, statusText: 'Offline' });
  }
}

async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request, { ignoreVary: true });
  const network = fetch(request).then((res) => {
    if (res && res.ok && res.type !== 'opaque') cache.put(request, res.clone()).catch(() => {});
    return res;
  }).catch(() => null);
  if (cached) { network.catch(() => {}); return cached; }
  const res = await network;
  if (res) return res;
  const shell = await caches.match(request, { ignoreSearch: true, ignoreVary: true });
  return shell || new Response('Offline', { status: 503, statusText: 'Offline' });
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request, { ignoreVary: true });
  if (cached) return cached;
  const res = await fetch(request);
  const cacheable = res && ((res.ok && (res.type === 'basic' || res.type === 'cors')) || (res.type === 'opaque' && request.destination === 'script'));
  if (cacheable) cache.put(request, res.clone()).catch(() => {});
  return res;
}

async function networkFirstNavigation(request) {
  try {
    const res = await fetch(request);
    if (res && res.ok) {
      const cache = await caches.open(SHELL_CACHE);
      cache.put('./index.html', res.clone()).catch(() => {});
    }
    return res;
  } catch {
    return (await caches.match('./index.html', { ignoreVary: true })) || (await caches.match('./', { ignoreVary: true })) || new Response('<h1>Đang ngoại tuyến</h1>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  // Never cache API calls, auth/firestore channels or browser extensions.
  if (url.pathname.startsWith('/api/')) return;
  if (/googleapis\.com$/.test(url.hostname) && url.hostname !== 'fonts.googleapis.com') return;
  if (url.hostname.endsWith('firebaseio.com') || url.hostname.includes('identitytoolkit') || url.hostname.includes('securetoken')) return;
  if (!url.protocol.startsWith('http')) return;

  if (request.mode === 'navigate') { event.respondWith(networkFirstNavigation(request)); return; }

  if (url.origin === self.location.origin) {
    if (/\.(js|mjs|css)$/i.test(url.pathname)) {
      event.respondWith(networkFirstCode(request, SHELL_CACHE));
    } else {
      event.respondWith(staleWhileRevalidate(request, ASSET_CACHE));
    }
    return;
  }

  if (RUNTIME_HOSTS.includes(url.hostname)) {
    if (url.hostname === 'www.gstatic.com' && !url.pathname.startsWith('/firebasejs/')) return;
    event.respondWith(cacheFirst(request, RUNTIME_CACHE).catch(() => caches.match(request, { ignoreVary: true }).then((r) => r || Response.error())));
  }
});

self.addEventListener('message', (event) => {
  if (event.data === 'skip-waiting') self.skipWaiting();
});
