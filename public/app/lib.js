import { useEffect, useMemo, useState } from '/vendor/htm-preact.js';
import {
  affectedPathsForOp,
  applyPendingToPath,
  classifyHttpResponse,
  createIndexedDbStore,
  createMemoryCache,
  createMemoryStore,
  createStorageLock,
  createSyncEngine,
  isProjectedPath,
  loanAffectedPaths,
} from './sync.js';

// ---------- API ----------

const listeners = { invalidate: new Set(), patch: new Set(), route: new Set(), toast: new Set(), offline: new Set(), theme: new Set(), storageFallback: new Set() };
const emit = (name, value) => listeners[name].forEach((fn) => fn(value));
const subscribe = (name, fn) => { listeners[name].add(fn); return () => listeners[name].delete(fn); };

export let isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
function setOffline(value) {
  if (value !== isOffline) { isOffline = value; emit('offline', value); }
}

export let isMemoryFallback = false;
export const onStorageFallback = (fn) => subscribe('storageFallback', fn);
function markStorageFallback() {
  if (isMemoryFallback) return;
  isMemoryFallback = true;
  emit('storageFallback', true);
  toast('Armazenamento offline indisponível; alterações pendentes ficam só nesta aba até sincronizar.', 'err');
}

async function apiDetailed(path, { method = 'GET', body, raw, signal } = {}) {
  let res;
  const isSlowUpstream = /\/(series|refresh)(\?|$)|^\/comics\/(gcd|from-gcd|search|issue|from-issue|komga)(\/|\?|$)/.test(path);
  // Com o servidor fora do ar o Tailscale não recusa a conexão, ela só fica pendurada: precisa de prazo.
  const deadline = AbortSignal.timeout(raw ? 120_000 : isSlowUpstream ? 60_000 : 25_000);
  try {
    res = await fetch(`/api${path}`, {
      method,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: raw ? { 'Content-Type': 'application/octet-stream' } : body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    if (isSlowUpstream && err.name === 'TimeoutError') {
      throw new Error('A consulta externa demorou demais. Tente de novo em instantes.');
    }
    setOffline(true);
    throw new Error('Sem conexão com o servidor. Ele está ligado e o Tailscale conectado?');
  }
  const fromCache = res.headers.get('X-Orelha-Offline') === '1';
  setOffline(fromCache);
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || 'Algo deu errado.');
  if (method !== 'GET' && method !== 'HEAD') {
    invalidateDataCacheForMutation(path, body).catch(() => {});
  }
  return { data, fromCache };
}

export async function api(path, opts) {
  const { data } = await apiDetailed(path, opts);
  return data;
}

export const onOffline = (fn) => subscribe('offline', fn);
export const invalidate = () => emit('invalidate');

// Mostra a última resposta na hora e revalida ao montar ou após qualquer mudança.
const memory = createMemoryCache();

// ---------- Fila de sincronização offline ----------

const tabId = globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const LOCK_KEY = 'orelha.sync.lock';
const PING_KEY = 'orelha.sync.ping';
const BACKOFF_MS = [5_000, 10_000, 20_000, 30_000, 60_000];
let backoffStep = 0;
let retryTimer = null;
let otherTabTimer = null;
let syncChannel = null;
let syncInitialized = false;
const activeFetchCounts = new Map();

function createResilientStore() {
  let usingMemory = typeof indexedDB === 'undefined';
  let backend = usingMemory ? createMemoryStore() : createIndexedDbStore('orelha-offline');

  async function fallbackToMemory(seedItems = []) {
    if (!usingMemory) {
      usingMemory = true;
      backend = createMemoryStore(seedItems);
      markStorageFallback();
    }
    return backend;
  }

  async function run(op, seedFn) {
    try {
      return await op(backend);
    } catch (err) {
      if (usingMemory) throw err;
      const seed = seedFn ? seedFn() : [];
      const mem = await fallbackToMemory(seed);
      return op(mem);
    }
  }

  return {
    getAll: () => run((s) => s.getAll(), () => []),
    add: (item) => run((s) => s.add(item), () => sync?.getState?.().items || []),
    put: (item) => run((s) => s.put(item), () => sync?.getState?.().items || []),
    delete: (seq) => run((s) => s.delete(seq), () => sync?.getState?.().items || []),
    fallbackToMemory,
  };
}

const syncStore = createResilientStore();

async function browserTransport({ method, path, body }) {
  const res = await fetch(`/api${path}`, {
    method,
    signal: AbortSignal.timeout(8_000),
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return classifyHttpResponse(res, data);
}

// Outra aba está drenando: tenta de novo depois, senão a fila só andaria no próximo evento.
let storageLock = (fn) => fn();
try {
  // Ler `localStorage` já pode lançar em contextos com armazenamento bloqueado.
  if (typeof localStorage !== 'undefined') {
    storageLock = createStorageLock({ storage: localStorage, ownerId: tabId, key: LOCK_KEY, onBusy: () => setTimeout(() => scheduleRetry(), 0) });
  }
} catch { /* sem armazenamento: segue sem trava */ }

async function browserLock(fn) {
  if (navigator?.locks?.request) {
    return navigator.locks.request('orelha-sync', fn);
  }
  return storageLock(fn);
}

function broadcastSync() {
  if (syncChannel) {
    try { syncChannel.postMessage({ source: tabId, at: Date.now() }); } catch { /* canal fechado */ }
    return;
  }
  try { localStorage.setItem(PING_KEY, `${tabId}:${Date.now()}`); } catch { /* modo privado */ }
}

async function clearOfflineDataCache() {
  memory.clear();
  if (typeof caches === 'undefined') return;
  try {
    const dataKeys = (await caches.keys()).filter((k) => k.endsWith('-data'));
    await Promise.all(dataKeys.map((k) => caches.delete(k)));
  } catch { /* limpeza em segundo plano */ }
}

async function invalidateDataCacheForMutation(path, body) {
  if (!path) return;
  const pathname = path.split('?')[0];
  if (pathname === '/import' || pathname === '/demo/clear') {
    await clearOfflineDataCache();
    broadcastSync();
    return;
  }
  memory.demoteAll();
  const basePaths = ['/home', '/profile'];
  let includeShelf = false;
  let includeCollections = false;
  let includeLists = false;
  let includeBooks = false;
  let includeDiaryOrStats = false;
  let includeComics = false;

  const bookMatch = pathname.match(/^\/books\/([^/]+)(?:\/cover)?$/);
  if (bookMatch || pathname === '/books') {
    if (bookMatch) basePaths.push(`/books/${bookMatch[1]}`);
    includeShelf = true;
    includeCollections = true;
    includeLists = true;
    includeDiaryOrStats = true;
    includeComics = true;
  } else if (pathname.startsWith('/lists')) {
    basePaths.push('/lists');
    includeLists = true;
    includeBooks = true;
  } else if (pathname.startsWith('/collections')) {
    basePaths.push('/collections');
    includeCollections = true;
    includeShelf = true;
    includeBooks = true;
  } else if (pathname === '/settings' || pathname.startsWith('/favorites/')) {
    includeDiaryOrStats = true;
    // Estas opções mudam o que as telas de livros mostram.
    if (body?.reading_timer !== undefined || body?.apple_covers !== undefined || body?.comic_mode !== undefined) {
      includeBooks = true;
      includeShelf = true;
      includeCollections = true;
      includeLists = true;
      includeComics = true;
    }
  } else if (pathname.startsWith('/comics')) {
    basePaths.push('/comics/guides', '/comics/presets', '/comics/shelf?status=all', '/comics/stats?year=all', '/shelf?status=all', '/diary');
    const guideMatch = pathname.match(/^\/comics\/guides\/(\d+)/);
    if (guideMatch) basePaths.push(`/comics/guides/${guideMatch[1]}`);
    includeBooks = true;
    includeComics = true;
    includeShelf = true;
    includeDiaryOrStats = true;
  } else if (pathname.startsWith('/loans/')) {
    includeShelf = true;
    includeCollections = true;
    includeBooks = true;
    includeComics = true;
  } else {
    return;
  }

  await revalidateCachePaths(basePaths, {
    includeCollections,
    includeShelf,
    includeLists,
    includeBooks,
    includeDiaryOrStats,
    includeComics,
    skipActive: true,
  });
}

async function revalidateCachePaths(basePaths, {
  includeCollections = true,
  includeShelf = false,
  includeCalendar = false,
  includeDiaryOrStats = false,
  includeLists = false,
  includeBooks = false,
  includeComics = false,
  updateMemory = false,
  skipActive = false,
} = {}) {
  if (!basePaths?.length) return;
  const hasCacheStorage = typeof caches !== 'undefined';
  if (!hasCacheStorage && !updateMemory) return;
  try {
    let opened = [];
    if (hasCacheStorage) {
      try {
        const dataKeys = (await caches.keys()).filter((k) => k.endsWith('-data'));
        if (dataKeys.length) opened = await Promise.all(dataKeys.map((k) => caches.open(k)));
      } catch {
        opened = [];
      }
    }
    if (!opened.length && !updateMemory) return;
    const paths = new Set(basePaths);
    for (const cache of opened) {
      const keys = await cache.keys();
      for (const req of keys) {
        const url = new URL(req.url);
        const { pathname, search } = url;
        if (includeCollections && (pathname === '/api/collections' || /^\/api\/collections\/\d+$/.test(pathname))) {
          paths.add(`${pathname.slice(4)}${search}`);
        }
        if (includeShelf && pathname === '/api/shelf') paths.add(`${pathname.slice(4)}${search}`);
        if (includeCalendar && pathname === '/api/diary/calendar') paths.add(`${pathname.slice(4)}${search}`);
        if (includeLists && (pathname === '/api/lists' || /^\/api\/lists\/\d+$/.test(pathname))) {
          paths.add(`${pathname.slice(4)}${search}`);
        }
        if (includeBooks && /^\/api\/books\/[^/]+$/.test(pathname)) {
          paths.add(`${pathname.slice(4)}${search}`);
        }
        if (includeDiaryOrStats && (pathname === '/api/diary' || pathname === '/api/diary/calendar' || pathname === '/api/stats')) {
          paths.add(`${pathname.slice(4)}${search}`);
        }
        if (includeComics && pathname.startsWith('/api/comics/')) {
          paths.add(`${pathname.slice(4)}${search}`);
        }
      }
    }
    let patchedMemory = false;
    await Promise.all([...paths].map(async (path) => {
      if (skipActive && !updateMemory && (activeFetchCounts.get(path) || 0) > 0) return;
      const reqUrl = `/api${path}`;
      const matched = opened.length ? await Promise.all(opened.map((cache) => cache.match(reqUrl))) : [];
      const inMemory = updateMemory && memory.get(path) !== undefined;
      if (!matched.some(Boolean) && !inMemory) return;
      const res = await fetch(reqUrl, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
      if (res && (res.status === 404 || res.status === 410)) {
        if (opened.length) await Promise.all(opened.map((cache) => cache.delete(reqUrl).catch(() => {})));
        return;
      }
      if (inMemory && res?.ok && res.headers.get('X-Orelha-Offline') !== '1') {
        const json = await res.json().catch(() => null);
        if (json !== null) {
          memory.receive(path, json, { fromCache: false });
          patchedMemory = true;
        }
      }
    }));
    if (patchedMemory) emit('patch');
  } catch { /* revalidação em segundo plano */ }
}

async function revalidateAffectedCaches(confirmedOps) {
  if (!confirmedOps?.length) return;
  const affectsDiaryOrStats = confirmedOps.some((op) => (
    op.kind === 'log' || op.kind === 'update_log' || op.kind === 'delete_log' || op.kind === 'shelf' || op.kind === 'progress' || op.payload?.duration_seconds
  ));
  return revalidateCachePaths(confirmedOps.flatMap(affectedPathsForOp), {
    includeCollections: true,
    includeShelf: true,
    includeDiaryOrStats: affectsDiaryOrStats,
    includeComics: true,
    skipActive: true,
  });
}

export function refreshLoanCaches(bookId) {
  memory.demoteAll();
  broadcastSync();
  return revalidateCachePaths(loanAffectedPaths(bookId), {
    includeCollections: true,
    includeShelf: true,
    includeCalendar: true,
    includeComics: true,
    updateMemory: true,
  });
}

const sync = createSyncEngine({
  store: syncStore,
  transport: browserTransport,
  lock: browserLock,
  broadcast: broadcastSync,
  onStatusChange: ({ offline }) => {
    if (typeof offline === 'boolean') setOffline(offline);
  },
  onItemConfirmed: (item, serverResult) => {
    setOffline(false);
    memory.patchConfirmed(item, serverResult);
    emit('patch');
  },
  onDrained: (confirmedOps) => {
    invalidate();
    revalidateAffectedCaches(confirmedOps);
  },
});

function clearRetryTimer() {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function scheduleRetry(state = sync.getState()) {
  clearRetryTimer();
  if (!state.runnableCount || state.syncing) return;
  if (document.visibilityState !== 'visible' || navigator.onLine === false) return;
  const delay = BACKOFF_MS[Math.min(backoffStep, BACKOFF_MS.length - 1)];
  retryTimer = setTimeout(() => {
    retryTimer = null;
    const current = sync.getState();
    if (!current.runnableCount || document.visibilityState !== 'visible') return;
    backoffStep = Math.min(backoffStep + 1, BACKOFF_MS.length - 1);
    sync.flush().catch(() => {});
  }, delay);
}

// Outra aba mexeu na fila: rebaixa o cache em memória para não preferir cópia antiga
// sobre o cache atualizado do Service Worker se o servidor cair antes desta aba revalidar.
function refreshFromOtherTab() {
  if (otherTabTimer) clearTimeout(otherTabTimer);
  otherTabTimer = setTimeout(() => {
    otherTabTimer = null;
    memory.demoteAll();
    sync.reloadFromStore().catch(() => {}).finally(() => invalidate());
  }, 80);
}

export async function initSync() {
  if (syncInitialized) return sync.getState();
  syncInitialized = true;
  if (navigator.onLine === false) setOffline(true);

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      syncChannel = new BroadcastChannel('orelha-sync');
      syncChannel.addEventListener('message', (event) => {
        if (event.data?.source !== tabId) refreshFromOtherTab();
      });
    } catch { syncChannel = null; }
  }
  window.addEventListener('storage', (event) => {
    if (event.key === PING_KEY) refreshFromOtherTab();
  });

  sync.subscribe((state) => {
    if (!state.runnableCount) {
      backoffStep = 0;
      clearRetryTimer();
      return;
    }
    if (!state.syncing) scheduleRetry(state);
  });

  const resume = (reason) => {
    backoffStep = 0;
    clearRetryTimer();
    if (reason === 'online') clearFailedToneMemo();
    const state = sync.getState();
    if (state.runnableCount > 0) {
      sync.flush().catch(() => {});
    } else if (reason === 'online' || ((reason === 'focus' || reason === 'visible') && isOffline)) {
      invalidate();
    }
  };

  window.addEventListener('online', () => resume('online'));
  window.addEventListener('offline', () => {
    clearRetryTimer();
    setOffline(true);
  });
  window.addEventListener('focus', () => resume('focus'));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') resume('visible');
    else clearRetryTimer();
  });

  let state;
  try {
    state = await sync.init();
  } catch {
    await syncStore.fallbackToMemory([]);
    state = await sync.init().catch(() => sync.getState());
  }
  if (state.runnableCount > 0) {
    sync.flush().catch(() => {});
  }
  return state;
}

export function useSyncState() {
  const [state, setState] = useState(() => sync.getState());
  useEffect(() => {
    setState(sync.getState());
    return sync.subscribe(setState);
  }, []);
  return state;
}

const fastWait = () => (navigator.onLine === false || isOffline ? 0 : 1200);

async function safeEnqueue(opts) {
  backoffStep = 0;
  try {
    return await sync.enqueue({ waitMs: fastWait(), ...opts });
  } catch (err) {
    return {
      status: 'error',
      error: { message: err?.message || 'Não foi possível salvar na fila local.' },
    };
  }
}

export function queueProgress(book, { page, on_day, start_page, duration_seconds }) {
  return safeEnqueue({
    kind: 'progress',
    book,
    payload: { page, on_day, ...(duration_seconds ? { start_page, duration_seconds } : {}) },
    expected: { status: book.status ?? null, current_page: book.current_page ?? null },
  });
}

export function queueQuote(book, { text, page }) {
  return safeEnqueue({
    kind: 'quote',
    book,
    payload: { text, page },
    expected: null,
  });
}

export function queueUpdateQuote(book, quote, { text, page }) {
  return safeEnqueue({
    kind: 'update_quote',
    book,
    targetId: quote.id,
    payload: { text, page },
    expected: { text: quote.text, page: quote.page ?? null },
  });
}

export function queueShelfUpdate(book, { status, owned_formats } = {}) {
  const payload = { on_day: localDate() };
  const expected = {};
  if (status !== undefined) {
    payload.status = status;
    expected.status = book.status ?? null;
    expected.current_page = book.current_page ?? null;
  }
  if (owned_formats !== undefined) {
    payload.owned_formats = owned_formats;
    expected.owned_formats = Array.isArray(book.owned_formats) ? [...book.owned_formats] : [];
  }
  return safeEnqueue({
    kind: 'shelf',
    book,
    payload,
    expected: Object.keys(expected).length ? expected : null,
  });
}

export function queueCreateLog(book, payload, { hadLog = false } = {}) {
  return safeEnqueue({
    kind: 'log',
    book,
    payload,
    meta: { had_log: !!hadLog },
    expected: null,
  });
}

export function queueUpdateLog(book, log, payload, { isLatestRated, wasLatestRated, fallbackRating, otherLastFinished } = {}) {
  return safeEnqueue({
    kind: 'update_log',
    book,
    targetId: log.id,
    payload,
    expected: {
      finished_on: log.finished_on ?? null,
      started_on: log.started_on ?? null,
      rating: log.rating ?? null,
      review: log.review ?? null,
      spoilers: !!log.spoilers,
      reread: !!log.reread,
      format: log.format ?? null,
    },
    meta: {
      prev_finished_on: log.finished_on ?? null,
      prev_rating: log.rating ?? null,
      ...(typeof isLatestRated === 'boolean' ? { is_latest_rated: isLatestRated } : {}),
      ...(typeof wasLatestRated === 'boolean' ? { was_latest_rated: wasLatestRated } : {}),
      ...(fallbackRating !== undefined ? { fallback_rating: fallbackRating } : {}),
      ...(otherLastFinished !== undefined ? { other_last_finished: otherLastFinished } : {}),
    },
  });
}

export function queueDeleteLog(book, log, { remainingLogs = null, fallbackRating, otherLastFinished } = {}) {
  return safeEnqueue({
    kind: 'delete_log',
    book,
    targetId: log.id,
    meta: {
      finished_on: log.finished_on ?? null,
      rating: log.rating ?? null,
      remaining_logs: remainingLogs,
      ...(fallbackRating !== undefined ? { fallback_rating: fallbackRating } : {}),
      ...(otherLastFinished !== undefined ? { other_last_finished: otherLastFinished } : {}),
    },
    expected: null,
  });
}

export function queueDeleteQuote(book, quote) {
  return safeEnqueue({
    kind: 'delete_quote',
    book,
    targetId: quote.id,
    meta: {
      text: quote.text || '',
      page: quote.page ?? null,
    },
    expected: null,
  });
}

export function syncNow() {
  backoffStep = 0;
  clearRetryTimer();
  return sync.flush();
}

export function retrySyncItem(seq, opts) {
  backoffStep = 0;
  clearRetryTimer();
  return sync.retryItem(seq, opts);
}

export function discardSyncItem(seq) {
  backoffStep = 0;
  clearRetryTimer();
  return sync.discardItem(seq);
}

const EMPTY_ITEMS = Object.freeze([]);

function usePendingItems(enabled) {
  const [items, setItems] = useState(() => (enabled ? sync.getState().items : EMPTY_ITEMS));
  useEffect(() => {
    if (!enabled) {
      setItems(EMPTY_ITEMS);
      return undefined;
    }
    setItems(sync.getState().items);
    return sync.subscribe((state) => {
      setItems((prev) => (prev === state.items ? prev : state.items));
    });
  }, [enabled]);
  return items;
}

export function useFetch(path) {
  const projected = isProjectedPath(path);
  const pendingItems = usePendingItems(projected);
  const [state, setState] = useState(() => ({
    path,
    raw: path ? memory.get(path) : undefined,
    error: null,
    loading: !!path,
  }));
  const [version, setVersion] = useState(0);

  useEffect(() => subscribe('invalidate', () => setVersion((v) => v + 1)), []);
  useEffect(() => subscribe('patch', () => {
    if (!path) return;
    const nextRaw = memory.get(path);
    if (nextRaw !== undefined) {
      setState((s) => (s.path === path && s.raw === nextRaw ? s : { ...s, path, raw: nextRaw }));
    }
  }), [path]);

  useEffect(() => {
    if (!path) { setState({ path: null, raw: undefined, error: null, loading: false }); return undefined; }
    activeFetchCounts.set(path, (activeFetchCounts.get(path) || 0) + 1);
    const controller = new AbortController();
    const cached = memory.get(path);
    setState((s) => ({ path, raw: cached ?? (s.path === path ? s.raw : undefined), error: null, loading: true }));
    apiDetailed(path, { signal: controller.signal })
      .then(({ data, fromCache }) => {
        if (controller.signal.aborted) return;
        const saved = memory.receive(path, data, { fromCache });
        setState({ path, raw: saved, error: null, loading: false });
      })
      .catch((error) => {
        if (controller.signal.aborted || error.name === 'AbortError') return;
        setState((s) => ({ path, raw: s.path === path ? s.raw : undefined, error, loading: false }));
      });
    return () => {
      controller.abort();
      const left = (activeFetchCounts.get(path) || 1) - 1;
      if (left <= 0) activeFetchCounts.delete(path);
      else activeFetchCounts.set(path, left);
    };
  }, [path, version]);

  const currentRaw = state.path === path ? state.raw : (path ? memory.get(path) : undefined);
  const currentError = state.path === path ? state.error : null;
  const currentLoading = state.path === path ? state.loading : !!path;

  const data = useMemo(
    () => (projected && currentRaw && pendingItems.length ? applyPendingToPath(path, currentRaw, pendingItems) : currentRaw),
    [projected, path, currentRaw, pendingItems],
  );

  return { data, error: currentError, loading: currentLoading };
}

// ---------- Rotas ----------

const scrollByPath = new Map();

// Quantas telas do app existem antes desta no histórico. Fica no `history.state` para sobreviver
// a uma recarga; `history.length` não serve porque conta também páginas de fora do Orelha.
const historyDepth = () => history.state?.depth || 0;

// Quem abriu um link direto não tem para onde voltar dentro do app: vai para a tela de cima.
export function goBack(fallback = '/') {
  if (historyDepth() > 0) history.back();
  else navigate(fallback, { replace: true });
}

// Uma camada por cima da página (o livro aberto da estante) ganha uma entrada no histórico:
// o gesto de voltar fecha a camada em vez de sair da página.
let closeOverlay = null;
let pendingBack = false;
let deferredNav = null;
let deferredOverlay = null;

export function pushOverlay(onBack) {
  if (pendingBack) {
    deferredOverlay = onBack;
    return;
  }
  closeOverlay = onBack;
  history.pushState({ overlay: true, depth: historyDepth() + 1 }, '', location.href);
}

// Fechou pela interface: tira a entrada que a camada pôs no histórico.
export function popOverlay() {
  if (deferredOverlay) {
    deferredOverlay = null;
    return;
  }
  if (!closeOverlay) return;
  closeOverlay = null;
  if (history.state?.overlay) {
    pendingBack = true;
    history.back();
  }
}

export function navigate(path, { replace = false } = {}) {
  if (pendingBack) {
    deferredOverlay = null;
    deferredNav = { path, replace };
    return;
  }
  // Saindo da camada para outra página: a nova página toma o lugar da entrada da camada.
  if (closeOverlay) { closeOverlay = null; replace = true; }
  scrollByPath.set(location.pathname + location.search, window.scrollY);
  history[replace ? 'replaceState' : 'pushState']({ depth: historyDepth() + (replace ? 0 : 1) }, '', path);
  emit('route');
  window.scrollTo(0, 0);
}

export function initRouter() {
  history.scrollRestoration = 'manual';
  window.addEventListener('popstate', () => {
    if (pendingBack) {
      pendingBack = false;
      if (deferredNav) {
        const nav = deferredNav;
        deferredNav = null;
        navigate(nav.path, { replace: nav.replace });
      } else if (deferredOverlay) {
        const onBack = deferredOverlay;
        deferredOverlay = null;
        pushOverlay(onBack);
      }
      return;
    }
    if (closeOverlay) { const close = closeOverlay; closeOverlay = null; close(); return; }
    emit('route');
    const y = scrollByPath.get(location.pathname + location.search) || 0;
    // Espera a tela voltar a ser desenhada antes de restaurar a posição.
    requestAnimationFrame(() => requestAnimationFrame(() => window.scrollTo(0, y)));
  });
  document.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest('a[href]');
    if (!link || link.target || link.hasAttribute('download')) return;
    const href = link.getAttribute('href');
    if (!href.startsWith('/') || href.startsWith('/api/')) return;
    event.preventDefault();
    navigate(href);
  });
}

export function useRoute() {
  const read = () => ({ path: location.pathname, search: new URLSearchParams(location.search) });
  const [route, setRoute] = useState(read);
  useEffect(() => subscribe('route', () => setRoute(read())), []);
  return route;
}

export function setPageTitle(title) {
  document.title = title ? `${title} · Orelha` : 'Orelha';
}

// Telas cujo título só é conhecido depois de carregar (livro, lista, coleção).
export function usePageTitle(title) {
  useEffect(() => { if (title) setPageTitle(title); }, [title]);
}

// ---------- Texto ----------

// Compara sem acento nem maiúsculas.
export const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

export function filterQuotes(quotes, query) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return quotes;
  return quotes.filter((q) => {
    const haystack = fold([q.text, q.book.title, ...(q.book.authors || [])].join(' '));
    return words.every((word) => haystack.includes(word));
  });
}

// ---------- Toast ----------

export const onToast = (fn) => subscribe('toast', fn);
export const toast = (message, kind = 'ok') => emit('toast', { message, kind, id: Date.now() });

// Envolve uma mutação: revalida as telas ou mostra o erro ao usuário.
export async function act(fn, success) {
  try {
    const result = await fn();
    invalidate();
    if (success) toast(success);
    return result ?? true;
  } catch (err) {
    toast(err.message, 'err');
    return null;
  }
}

export async function moveOrderItem(items, index, delta, path, reordering, setReordering) {
  if (reordering) return;
  const order = items.map((b) => b.id);
  const target = index + delta;
  if (target < 0 || target >= order.length) return;
  [order[index], order[target]] = [order[target], order[index]];
  setReordering(true);
  try {
    await act(() => api(path, { method: 'PATCH', body: { order } }));
  } finally {
    setReordering(false);
  }
}

// ---------- Formatação ----------

const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
export const MONTHS_SHORT = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const WEEKDAYS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];

export const monthName = (i) => MONTHS[i];
export const num = (n) => Number(n || 0).toLocaleString('pt-BR');
export const plural = (n, one, many) => `${num(n)} ${n === 1 ? one : many}`;

// Calcula preenchimento e rótulo de barra de progresso sem zerar avanços pequenos (< 0,5%)
// nem arredondar para 100% antes da última página/edição.
export function progressMetrics(current, total) {
  const max = Number(total);
  if (!Number.isFinite(max) || max <= 0) {
    return { known: false, rawPct: 0, pct: 0, ariaValue: 0, hasFill: false, width: '0%', label: '' };
  }
  const done = Number(current);
  if (!Number.isFinite(done) || done <= 0) {
    return { known: true, rawPct: 0, pct: 0, ariaValue: 0, hasFill: false, width: '0%', label: '0%' };
  }
  if (done >= max) {
    return { known: true, rawPct: 100, pct: 100, ariaValue: 100, hasFill: true, width: '100%', label: '100%' };
  }
  const rawPct = (done / max) * 100;
  const width = `${Math.max(0.01, Math.round(rawPct * 100) / 100)}%`;
  if (rawPct < 1) {
    const ariaValue = Math.min(0.9, Math.max(0.1, Math.round(rawPct * 10) / 10));
    return { known: true, rawPct, pct: 0, ariaValue, hasFill: true, width, label: '<1%' };
  }
  const pct = Math.min(99, Math.round(rawPct));
  return { known: true, rawPct, pct, ariaValue: pct, hasFill: true, width, label: `${pct}%` };
}

export function localDate(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Datas são strings AAAA-MM-DD; nada de new Date(str), que deslocaria um dia no fuso do Brasil.
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/;

export function parseDate(iso) {
  if (typeof iso !== 'string') return null;
  const match = iso.trim().match(ISO_DATE_RE);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
  return { y, m: m - 1, d, weekday: WEEKDAYS[dt.getDay()] };
}

export function formatDate(iso) {
  const parsed = parseDate(iso);
  if (!parsed) return 'sem data';
  const { y, m, d } = parsed;
  return `${d} de ${MONTHS_SHORT[m]}. de ${y}`;
}

export const authorLine = (book) => (book.authors || []).join(', ') || 'Autoria desconhecida';
export const coverUrl = (book, size = 'M') => (book.cover ? `${book.cover}${size === 'L' && !book.cover.startsWith('/covers/file') ? '?s=L' : ''}` : null);
export const ratingText = (r) => (r ? String(Math.round((r / 2) * 10) / 10).replace('.', ',') : '');

export const STATUS = {
  want: 'Quero ler',
  reading: 'Lendo',
  read: 'Lido',
  dropped: 'Abandonei',
};

export const OWNED_FORMATS = [
  ['physical', 'Físico'],
  ['ebook', 'E-book'],
  ['pdf', 'PDF'],
  ['audio', 'Áudio'],
];

export const COMIC_OWNED_FORMATS = [
  ['physical', 'Físico'],
  ['ebook', 'E-book'],
  ['pdf', 'PDF'],
  ['cbz', 'CBZ/CBR'],
  ['subscription', 'Assinatura'],
];

export const COMIC_FORMATS = [
  ['issue', 'Edição avulsa'],
  ['tpb', 'Encadernado'],
  ['hardcover', 'Capa dura'],
  ['omnibus', 'Omnibus'],
  ['graphic_novel', 'Graphic novel'],
  ['manga', 'Mangá'],
  ['series', 'Série'],
];

export const COMIC_FORMAT_LABEL = Object.fromEntries(COMIC_FORMATS);

export const OWNED_LABEL = Object.fromEntries([...OWNED_FORMATS, ...COMIC_OWNED_FORMATS]);

export function ownedSummary(formats) {
  if (!formats?.length) return 'Ainda não tenho';
  return formats.map((f) => OWNED_LABEL[f] || f).join(' · ');
}

// ---------- Cor ----------

export function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

const FALLBACK_TONES = ['#28433b', '#4a2f3d', '#2d3c5b', '#5b4a22', '#5a2f26', '#254a55', '#3f3a5f', '#44512a'];
export const fallbackTone = (book) => FALLBACK_TONES[hash(book.id || book.title) % FALLBACK_TONES.length];

function luminance(hex) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
export const onColor = (hex) => (luminance(hex) > 0.28 ? '#16120c' : '#f6f1e3');

export function hexToHsl(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  const l = (max + min) / 2;
  if (!d) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: h * 60, s, l };
}

const toHex = (r, g, b) => `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;

// Cor dominante da capa: agrupa pixels e favorece os saturados, ignorando quase-branco e quase-preto.
function dominantColor(img) {
  const canvas = document.createElement('canvas');
  canvas.width = 24;
  canvas.height = 36;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, 24, 36);
  const { data } = ctx.getImageData(0, 0, 24, 36);
  const buckets = new Map();
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const sat = max ? (max - min) / max : 0;
    if (max > 240 && sat < 0.12) continue;
    if (max < 24) continue;
    const key = `${r >> 4},${g >> 4},${b >> 4}`;
    const bucket = buckets.get(key) || { r: 0, g: 0, b: 0, n: 0, w: 0 };
    bucket.r += r; bucket.g += g; bucket.b += b; bucket.n += 1; bucket.w += 1 + sat * 3;
    buckets.set(key, bucket);
  }
  let best = null;
  for (const bucket of buckets.values()) if (!best || bucket.w > best.w) best = bucket;
  return best ? toHex(best.r / best.n, best.g / best.n, best.b / best.n) : null;
}

const colorMemo = new Map();
const colorSubs = new Set();
const queue = [];
const queuedKeys = new Set();
let running = 0;
const coverKey = (book) => `${book.id}:${book.cover || ''}`;

function clearFailedToneMemo() {
  for (const [k, v] of colorMemo.entries()) {
    if (v === null) colorMemo.delete(k);
  }
}

function pump() {
  while (running < 3 && queue.length) {
    const entry = queue.shift();
    const { book, key } = entry;
    queuedKeys.delete(key);
    if (colorMemo.has(key)) continue;
    running++;
    const img = new Image();
    const done = () => { running--; pump(); };
    img.onload = () => {
      try {
        const color = dominantColor(img);
        colorMemo.set(key, color || null);
        if (color) {
          colorSubs.forEach((fn) => fn(key));
          if (!book.guide_id && !isOffline && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
            fetch(`/api/books/${encodeURIComponent(book.id)}`, {
              method: 'PATCH',
              signal: AbortSignal.timeout(8_000),
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ color }),
            }).catch(() => {});
          }
        }
      } catch {
        colorMemo.set(key, null);
      }
      done();
    };
    img.onerror = () => {
      colorMemo.set(key, null);
      done();
    };
    img.src = book.cover;
  }
}

// Cor de um livro: a salva, a recém-extraída ou uma reserva estável enquanto a capa carrega.
export function useBookTone(book) {
  const [, tick] = useState(0);
  const key = coverKey(book);
  const memoHas = colorMemo.has(key);
  const memoColor = memoHas ? colorMemo.get(key) : null;
  const known = book.color || memoColor;
  useEffect(() => {
    if (book.color || memoHas || !book.cover) return undefined;
    const sub = (k) => { if (k === key) tick((n) => n + 1); };
    colorSubs.add(sub);
    if (!queuedKeys.has(key)) {
      queuedKeys.add(key);
      queue.push({ book, key });
      pump();
    }
    return () => colorSubs.delete(sub);
  }, [key, book.color, memoHas, book.cover]);
  return known || fallbackTone(book);
}

export const toneOf = (book) => book.color || colorMemo.get(coverKey(book)) || fallbackTone(book);

// ---------- Capas antecipadas ----------

// Baixa a capa grande antes de o livro ser aberto. O servidor guarda em disco; o navegador e o
// service worker guardam para sempre (a URL nunca muda de conteúdo).
const prefetched = new Set();
export function prefetchCover(book) {
  const url = coverUrl(book, 'L');
  if (!url || prefetched.has(url)) return Promise.resolve();
  prefetched.add(url);
  return new Promise((resolve) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = img.onerror = () => resolve();
    img.src = url;
  });
}

// Em fila, duas por vez, só quando o navegador estiver à toa. Devolve como cancelar.
export function prefetchCovers(books, { limit = 80 } = {}) {
  const queue = books.filter((b) => b.cover).slice(0, limit);
  let stopped = false;
  const idle = (fn) => (window.requestIdleCallback ? requestIdleCallback(fn, { timeout: 1500 }) : setTimeout(fn, 200));
  const worker = () => {
    if (stopped || !queue.length) return;
    idle(() => { if (!stopped && queue.length) prefetchCover(queue.shift()).then(worker); });
  };
  worker(); worker();
  return () => { stopped = true; };
}

// ---------- Tema ----------

// 'light', 'dark' ou null (segue o sistema). O index.html aplica a escolha antes de desenhar.
const THEME_COLORS = { light: '#f2efe3', dark: '#0e1714' };
export const savedTheme = () => document.documentElement.dataset.theme || null;
export const effectiveTheme = () => savedTheme() || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
export const onTheme = (fn) => subscribe('theme', fn);

export function setTheme(theme) {
  const root = document.documentElement;
  if (theme) root.dataset.theme = theme; else delete root.dataset.theme;
  try { if (theme) localStorage.setItem('orelha.theme', theme); else localStorage.removeItem('orelha.theme'); } catch { /* modo privado */ }
  // A barra do navegador e a do iPhone acompanham.
  document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => {
    const media = meta.dataset.media || meta.getAttribute('media');
    meta.dataset.media = media;
    if (theme) { meta.removeAttribute('media'); meta.content = THEME_COLORS[theme]; }
    else { meta.setAttribute('media', media); meta.content = THEME_COLORS[media.includes('light') ? 'light' : 'dark']; }
  });
  emit('theme', theme);
}
