// Mantém o app abrindo e mostrando a última cópia dos dados quando o servidor está fora do ar.
const VERSION = 'orelha-v21';
const SHELL = `${VERSION}-shell`;
// O shell novo continua lendo os dados guardados antes da atualização.
const DATA = 'orelha-v9-data';
const COVERS = 'orelha-covers-v1';

const MAX_DATA_ENTRIES = 120;
const MAX_COVER_ENTRIES = 200;
const COVER_TIMEOUT_MS = 8000;

const SHELL_FILES = [
  '/', '/styles.css', '/manifest.webmanifest', '/vendor/htm-preact.js',
  '/app/main.js', '/app/lib.js', '/app/sync.js', '/app/forecast.js', '/app/ui.js', '/app/sheets.js', '/app/peek.js', '/app/spine.js', '/app/shortcuts.js', '/app/timer.js',
  '/app/views/home.js', '/app/views/search.js', '/app/views/book.js', '/app/views/shelf.js',
  '/app/views/diary.js', '/app/views/discover.js', '/app/views/you.js', '/app/views/stats.js', '/app/views/lists.js',
  '/app/views/collections.js', '/app/views/comics.js', '/app/views/settings.js',
  '/fonts/young-serif.woff2', '/fonts/literata.woff2', '/fonts/literata-italic.woff2', '/fonts/instrument-sans.woff2',
  '/fonts/bebas-neue.woff2', '/fonts/syncopate-bold.woff2', '/fonts/cinzel.woff', '/fonts/abril-fatface.woff2', '/fonts/playfair-italic.woff',
  '/icons/icon.svg', '/icons/apple-touch-icon.png', '/icons/icon-192.png', '/icons/icon-512.png',
];

const SHELL_PATHS = new Set(SHELL_FILES);

function fetchWithTimeout(request, timeoutMs) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return fetch(request, { signal: AbortSignal.timeout(timeoutMs) });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(request, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

async function trimCache(cache, maxEntries) {
  if (!maxEntries || maxEntries <= 0) return;
  const keys = await cache.keys();
  if (keys.length <= maxEntries) return;
  const excess = keys.slice(0, keys.length - maxEntries);
  await Promise.all(excess.map((k) => cache.delete(k)));
}

async function putWithLimit(cache, key, response, maxEntries) {
  // Remove e reinsere para mover a chave ao fim da ordem de inserção (eviction LRU).
  await cache.delete(key).catch(() => {});
  await cache.put(key, response);
  await trimCache(cache, maxEntries);
}

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = new Set([SHELL, DATA, COVERS]);
    await Promise.all((await caches.keys()).filter((k) => !keep.has(k)).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

// Shell versionado: cache-first atômico por VERSION evita mistura de módulos ES de versões diferentes.
async function cacheFirstShell(request, cacheKey, event) {
  const cache = await caches.open(SHELL);
  const hit = await cache.match(cacheKey, { ignoreSearch: true });
  if (hit) return hit;
  const res = await fetchWithTimeout(request, 2500);
  if (res.ok) event.waitUntil(cache.put(cacheKey, res.clone()).catch(() => {}));
  return res;
}

// Rede primeiro, com prazo: sem o servidor, o Tailscale deixa a requisição pendurada em vez de falhar.
async function networkFirst(request, cacheName, timeoutMs, cacheKey, event, maxEntries = 0) {
  const cache = await caches.open(cacheName);
  const network = fetch(request).then((res) => {
    if (res.ok) {
      const copy = res.clone();
      const save = maxEntries > 0
        ? putWithLimit(cache, cacheKey, copy, maxEntries)
        : cache.put(cacheKey, copy);
      event.waitUntil(save.catch(() => {}));
    }
    return res;
  });
  event.waitUntil(network.catch(() => {}));

  const cached = await cache.match(cacheKey);
  if (!cached) return network;

  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
  // Servidor fora do ar responde 502 pelo Tailscale: isso também conta como "sem servidor".
  const usable = network
    .then((res) => (res.status >= 500 ? null : res))
    .catch(() => null)
    .finally(() => clearTimeout(timer));
  const winner = await Promise.race([usable, timeout]);
  if (winner) return winner;
  const headers = new Headers(cached.headers);
  headers.set('X-Orelha-Offline', '1');
  return new Response(cached.body, { status: cached.status, headers });
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin) return;

  if (url.pathname.startsWith('/covers/')) {
    event.respondWith(caches.open(COVERS).then(async (cache) => {
      const hit = await cache.match(request);
      if (hit) return hit;
      const res = await fetchWithTimeout(request, COVER_TIMEOUT_MS);
      if (res.ok) event.waitUntil(putWithLimit(cache, request, res.clone(), MAX_COVER_ENTRIES).catch(() => {}));
      return res;
    }));
    return;
  }
  if (url.pathname.startsWith('/api/')) {
    if (url.pathname.startsWith('/api/export') || url.pathname === '/api/search'
      || url.pathname === '/api/comics/search' || url.pathname.startsWith('/api/comics/gcd/')
      || /^\/api\/books\/[^/]+\/series$/.test(url.pathname)) return;
    event.respondWith(networkFirst(request, DATA, 3500, request, event, MAX_DATA_ENTRIES));
    return;
  }
  // Qualquer rota do app abre o mesmo index.html; arquivos do shell vêm atomicamente do cache da versão.
  const isPage = request.mode === 'navigate';
  if (isPage || SHELL_PATHS.has(url.pathname)) {
    event.respondWith(cacheFirstShell(request, isPage ? '/' : url.pathname, event));
    return;
  }
  event.respondWith(networkFirst(request, SHELL, 2500, request, event));
});
