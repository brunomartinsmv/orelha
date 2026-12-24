import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

import {
  applyPendingToPath,
  createIndexedDbStore,
  createMemoryCache,
  createMemoryStore,
  createStorageLock,
  createSyncEngine,
  isProjectedPath,
} from '../public/app/sync.js';
import {
  computeForecast,
  formatCalendarSpan,
} from '../public/app/forecast.js';

const ROOT = join(import.meta.dirname, '..');
const PUBLIC_DIR = join(ROOT, 'public');

// ---- 1. Isolamento de fila por entidade, coalescing de broadcast e memoização ----

test('conflito ou erro em um livro não trava a sincronização de outros livros e coalesce broadcast por lote', async () => {
  const bookA = { id: 'book-a', title: 'Livro A', status: 'reading', current_page: 20 };
  const bookB = { id: 'book-b', title: 'Livro B', status: 'reading', current_page: 10 };
  const bookC = { id: 'book-c', title: 'Livro C', status: 'want', current_page: null };

  const store = createMemoryStore();
  const broadcasts = [];
  const sent = [];

  const engine = createSyncEngine({
    store,
    broadcast: (msg) => broadcasts.push(msg),
    transport: async ({ path, body, item }) => {
      sent.push({ path, kind: item.kind, bookId: item.book_id });
      if (item.book_id === 'book-a' && item.kind === 'progress') {
        return {
          ok: false,
          kind: 'conflict',
          status: 409,
          code: 'conflict',
          message: 'Alterado em outro aparelho.',
          current: { status: 'reading', current_page: 50 },
        };
      }
      return { ok: true, data: { id: item.book_id, status: 'reading', current_page: body?.page ?? 10 } };
    },
  });
  await engine.init();

  // Enfileira 4 itens sem esperar drenagem automática individual.
  await engine.enqueue({ kind: 'progress', book: bookA, payload: { page: 30, on_day: '2026-12-01' }, expected: { status: 'reading', current_page: 20 }, waitMs: 0 });
  await engine.enqueue({ kind: 'quote', book: bookA, payload: { text: 'Deve aguardar conflito do Livro A', page: 30 }, waitMs: 0 });
  await engine.enqueue({ kind: 'progress', book: bookB, payload: { page: 25, on_day: '2026-12-01' }, expected: { status: 'reading', current_page: 10 }, waitMs: 0 });
  await engine.enqueue({ kind: 'shelf', book: bookC, payload: { status: 'reading', on_day: '2026-12-01' }, expected: { status: 'want', current_page: null }, waitMs: 0 });

  broadcasts.length = 0;
  const finalState = await engine.flush({ reason: 'manual' });

  // Livro B e Livro C foram drenados mesmo com Livro A bloqueado; trecho de A permaneceu atrás do conflito.
  assert.equal(finalState.pendingCount, 2);
  assert.equal(finalState.runnableCount, 0);
  assert.equal(finalState.blockedItem?.book_id, 'book-a');
  assert.deepEqual(finalState.items.map((i) => `${i.book_id}:${i.kind}:${i.state}`), [
    'book-a:progress:conflict',
    'book-a:quote:pending',
  ]);
  assert.ok(sent.some((s) => s.bookId === 'book-b'));
  assert.ok(sent.some((s) => s.bookId === 'book-c'));
  assert.equal(sent.some((s) => s.bookId === 'book-a' && s.kind === 'quote'), false);

  // Coalescing: todos os itens alterados no lote geraram no máximo 1 broadcast ao fim do flush.
  const drainedBroadcasts = broadcasts.filter((b) => b.type === 'drained');
  assert.ok(drainedBroadcasts.length <= 1);
});

test('getState memoiza a referência de items quando somente syncing alterna', async () => {
  const book = { id: 'book-memo', title: 'Livro Memo', status: null, current_page: null };
  const store = createMemoryStore();
  let allow = false;

  const engine = createSyncEngine({
    store,
    transport: async () => {
      if (!allow) return { ok: false, kind: 'transient', status: 503, message: 'offline' };
      return { ok: true, data: { id: book.id, status: 'want' } };
    },
  });
  await engine.init();

  await engine.enqueue({ kind: 'shelf', book, payload: { status: 'want' }, waitMs: 0 });
  await engine.flush({ reason: 'offline' });

  const beforeRef = engine.getState().items;
  const observedRefs = [];
  const unsub = engine.subscribe((state) => {
    observedRefs.push({ syncing: state.syncing, sameRef: state.items === beforeRef });
  });

  await engine.flush({ reason: 'retry-offline' });
  unsub();

  assert.ok(observedRefs.length >= 2);
  assert.ok(observedRefs.every((entry) => entry.sameRef), 'items não deve trocar de referência quando a fila não mudou');
  assert.equal(engine.getState().items, beforeRef);

  allow = true;
  await engine.flush({ reason: 'online' });
  assert.notEqual(engine.getState().items, beforeRef);
  assert.equal(engine.getState().pendingCount, 0);
});

// ---- 2. Recalibração de expected em discardItem e retryItem(force) ----

test('descartar item em conflito recalibra expected do dependente e evita 409 em cascata', async () => {
  const book = { id: 'book-chain', title: 'Livro Encadeado', status: 'reading', current_page: 20 };
  const store = createMemoryStore();
  let serverPage = 30; // outro aparelho já mudou para 30
  let offline = true;

  const engine = createSyncEngine({
    store,
    transport: async ({ body }) => {
      if (offline) throw new Error('offline');
      if (body.expected && body.expected.current_page !== serverPage) {
        return {
          ok: false,
          kind: 'conflict',
          status: 409,
          code: 'conflict',
          message: 'Conflito',
          current: { status: 'reading', current_page: serverPage },
        };
      }
      serverPage = body.page;
      return { ok: true, data: { id: book.id, status: 'reading', current_page: serverPage } };
    },
  });
  await engine.init();

  await engine.enqueue({
    kind: 'progress',
    book,
    payload: { page: 40, on_day: '2026-12-01' },
    expected: { status: 'reading', current_page: 20 },
    waitMs: 0,
  });
  await engine.enqueue({
    kind: 'progress',
    book: { ...book, current_page: 40 },
    payload: { page: 80, on_day: '2026-12-02' },
    expected: { status: 'reading', current_page: 40 },
    waitMs: 0,
  });

  offline = false;
  await engine.flush({ reason: 'online' });
  const stateConflict = engine.getState();
  assert.equal(stateConflict.pendingCount, 2);
  assert.equal(stateConflict.blockedItem?.payload.page, 40);

  // Ao descartar o item 40, o item 80 recalibra expected.current_page para 30 e drena sem novo 409.
  await engine.discardItem(stateConflict.blockedItem.seq);
  assert.equal(engine.getState().pendingCount, 0);
  assert.equal(serverPage, 80);
});

test('retryItem com force recalibra dependente com o estado devolvido pelo servidor', async () => {
  const book = { id: 'book-force', title: 'Livro Force', status: 'want', current_page: null };
  const store = createMemoryStore();
  let serverState = { status: 'reading', current_page: 50 };
  let offline = true;

  const engine = createSyncEngine({
    store,
    transport: async ({ body, item }) => {
      if (offline) throw new Error('offline');
      if (body.expected) {
        if (
          ('status' in body.expected && body.expected.status !== serverState.status)
          || ('current_page' in body.expected && body.expected.current_page !== serverState.current_page)
        ) {
          return {
            ok: false,
            kind: 'conflict',
            status: 409,
            code: 'conflict',
            message: 'Conflito',
            current: { ...serverState },
          };
        }
      }
      if (item.kind === 'shelf') {
        serverState = { ...serverState, status: body.status };
      } else if (item.kind === 'progress') {
        serverState = { status: 'reading', current_page: body.page };
      }
      return { ok: true, data: { id: book.id, ...serverState } };
    },
  });
  await engine.init();

  await engine.enqueue({
    kind: 'shelf',
    book,
    payload: { status: 'reading', on_day: '2026-12-01' },
    expected: { status: 'want', current_page: null },
    waitMs: 0,
  });
  await engine.enqueue({
    kind: 'progress',
    book: { ...book, status: 'reading', current_page: null },
    payload: { page: 65, on_day: '2026-12-01' },
    expected: { status: 'reading', current_page: null },
    waitMs: 0,
  });

  offline = false;
  await engine.flush({ reason: 'online' });
  assert.equal(engine.getState().blockedItem?.kind, 'shelf');

  await engine.retryItem(engine.getState().blockedItem.seq, { force: true });
  assert.equal(engine.getState().pendingCount, 0);
  assert.equal(serverState.current_page, 65);
});

// ---- 3. Lock em retryItem / discardItem e createStorageLock com JSON corrompido ----

test('retryItem e discardItem executam sob lock e não ressuscitam item já removido por outra aba', async () => {
  const store = createMemoryStore([{
    seq: 1,
    op_id: 'op-1',
    kind: 'quote',
    book_id: 'b1',
    book_title: 'B1',
    method: 'POST',
    path: '/books/b1/quotes',
    payload: { text: 'oi' },
    state: 'error',
    error: { status: 400, message: 'erro' },
    force: false,
  }]);

  let lockAcquisitions = 0;
  let releaseExternalLock;
  const externalBarrier = new Promise((resolve) => { releaseExternalLock = resolve; });
  let first = true;

  const lock = async (fn) => {
    lockAcquisitions += 1;
    if (first) {
      first = false;
      await externalBarrier;
    }
    return fn();
  };

  let sentCount = 0;
  const engine = createSyncEngine({
    store,
    lock,
    transport: async () => { sentCount += 1; return { ok: true, data: {} }; },
  });
  await engine.init();
  assert.equal(engine.getState().pendingCount, 1);

  // retryItem aguarda o lock enquanto outra aba remove o item 1 do store.
  const retryPromise = engine.retryItem(1);
  await store.delete(1);
  releaseExternalLock();
  await retryPromise;

  assert.ok(lockAcquisitions >= 1);
  assert.equal(sentCount, 0);
  assert.deepEqual(await store.getAll(), []);

  // discardItem também passa pelo lock.
  const prevLocks = lockAcquisitions;
  await engine.discardItem(999);
  assert.equal(lockAcquisitions, prevLocks + 1);
});

test('createStorageLock recupera de JSON corrompido em localStorage mantendo exclusão mútua', async () => {
  const map = new Map([['orelha.sync.lock', '{json-quebrado']]);
  const storage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };

  let busy = 0;
  let inside = 0;
  let maxInside = 0;

  const lockA = createStorageLock({ storage, ownerId: 'A', settleMs: 10, onBusy: () => { busy += 1; } });
  const lockB = createStorageLock({ storage, ownerId: 'B', settleMs: 10, onBusy: () => { busy += 1; } });

  const work = async () => {
    inside += 1;
    maxInside = Math.max(maxInside, inside);
    await new Promise((r) => setTimeout(r, 30));
    inside -= 1;
    return 'ok';
  };

  const results = await Promise.all([lockA(work), lockB(work)]);
  assert.equal(maxInside, 1, 'JSON corrompido não pode desativar exclusão mútua');
  assert.equal(busy, 1);
  assert.deepEqual(results.filter(Boolean), ['ok']);
  assert.equal(storage.getItem('orelha.sync.lock'), null);
});

// ---- 4. Mock de createIndexedDbStore (onclose, InvalidStateError, onblocked) ----

function createFakeIndexedDb({ blockFirstOpen = false, failFirstTxClosed = false } = {}) {
  const records = new Map();
  let autoSeq = 1;
  let openCalls = 0;
  let lastDb = null;
  let txFailRemaining = failFirstTxClosed ? 1 : 0;

  function makeReq(executor) {
    const req = { onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null, result: undefined, error: null };
    queueMicrotask(() => executor(req));
    return req;
  }

  return {
    get openCalls() { return openCalls; },
    get lastDb() { return lastDb; },
    indexedDB: {
      open() {
        openCalls += 1;
        const callNo = openCalls;
        return makeReq((req) => {
          if (blockFirstOpen && callNo === 1) {
            req.onblocked?.();
            return;
          }
          const db = {
            closed: false,
            onversionchange: null,
            onclose: null,
            objectStoreNames: { contains: () => true },
            createObjectStore() {},
            close() {
              if (this.closed) return;
              this.closed = true;
              this.onclose?.();
            },
            transaction() {
              if (this.closed || txFailRemaining > 0) {
                if (txFailRemaining > 0) txFailRemaining -= 1;
                const err = new Error('The database connection is closing.');
                err.name = 'InvalidStateError';
                throw err;
              }
              const tx = { oncomplete: null, onerror: null, onabort: null };
              const finish = () => queueMicrotask(() => tx.oncomplete?.());
              tx.objectStore = () => ({
                getAll: () => makeReq((r) => { r.result = [...records.values()].map((v) => ({ ...v })); r.onsuccess?.(); finish(); }),
                add: (item) => makeReq((r) => {
                  const seq = item.seq ?? autoSeq++;
                  records.set(seq, { ...item, seq });
                  r.result = seq;
                  r.onsuccess?.();
                  finish();
                }),
                put: (item) => { records.set(item.seq, { ...item }); finish(); },
                delete: (seq) => { records.delete(seq); finish(); },
              });
              return tx;
            },
          };
          lastDb = db;
          req.result = db;
          req.onsuccess?.();
        });
      },
    },
  };
}

test('createIndexedDbStore reabre após db.onclose (iOS WebKit) e faz retry único em InvalidStateError', async () => {
  const fake = createFakeIndexedDb({ failFirstTxClosed: false });
  const store = createIndexedDbStore('orelha-test', { indexedDB: fake.indexedDB });

  const seq = await store.add({ op_id: 'op-a', payload: { page: 10 } });
  assert.equal(seq, 1);
  assert.equal(fake.openCalls, 1);

  // Simula fechamento espontâneo da conexão em background no Safari/iOS.
  fake.lastDb.close();
  const all = await store.getAll();
  assert.equal(all.length, 1);
  assert.equal(all[0].op_id, 'op-a');
  assert.equal(fake.openCalls, 2);

  // Simula InvalidStateError sem onclose prévio: deve reabrir uma vez e concluir.
  const fake2 = createFakeIndexedDb({ failFirstTxClosed: true });
  const store2 = createIndexedDbStore('orelha-test-2', { indexedDB: fake2.indexedDB });
  const seq2 = await store2.add({ op_id: 'op-b', payload: { page: 20 } });
  assert.equal(seq2, 1);
  assert.equal(fake2.openCalls, 2);
});

test('createIndexedDbStore rejeita quando req.onblocked dispara e permite reabrir depois', async () => {
  const fake = createFakeIndexedDb({ blockFirstOpen: true });
  const store = createIndexedDbStore('orelha-blocked', { indexedDB: fake.indexedDB });

  await assert.rejects(() => store.getAll(), /bloqueado/i);
  assert.equal(fake.openCalls, 1);

  const items = await store.getAll();
  assert.deepEqual(items, []);
  assert.equal(fake.openCalls, 2);
});

// ---- 5. Service Worker (SHELL_FILES, cache-first, waitUntil, LRU, timeout) ----

test('public/sw.js alinha SHELL_FILES com index.html e manifest.webmanifest e serve shell cache-first', async () => {
  const swSrc = readFileSync(join(PUBLIC_DIR, 'sw.js'), 'utf8');
  const htmlSrc = readFileSync(join(PUBLIC_DIR, 'index.html'), 'utf8');
  const manifest = JSON.parse(readFileSync(join(PUBLIC_DIR, 'manifest.webmanifest'), 'utf8'));

  // Executa sw.js em sandbox isolada para inspecionar comportamento real dos listeners.
  const cacheStore = new Map();
  const makeCache = (name) => {
    if (!cacheStore.has(name)) cacheStore.set(name, new Map());
    const map = cacheStore.get(name);
    const keyOf = (k) => (typeof k === 'string' ? k : new URL(k.url).pathname + new URL(k.url).search);
    return {
      async addAll(list) {
        for (const path of list) {
          map.set(path, new Response(`cached:${path}`, { status: 200 }));
        }
      },
      async match(req, opts = {}) {
        const key = keyOf(req);
        if (map.has(key)) return map.get(key).clone();
        if (opts.ignoreSearch) {
          const base = key.split('?')[0];
          if (map.has(base)) return map.get(base).clone();
        }
        return undefined;
      },
      async put(req, res) {
        map.set(keyOf(req), res);
      },
      async delete(req) {
        return map.delete(keyOf(req));
      },
      async keys() {
        return [...map.keys()].map((k) => new Request(`https://orelha.local${k}`));
      },
    };
  };

  const listeners = new Map();
  let fetchCalls = 0;
  let lastFetchOpts = null;
  const waitUntilPromises = [];

  const sandbox = {
    URL,
    Request,
    Response,
    Headers,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    location: { origin: 'https://orelha.local' },
    caches: {
      open: async (name) => makeCache(name),
      keys: async () => [...cacheStore.keys()],
      delete: async (name) => cacheStore.delete(name),
    },
    fetch: async (req, opts) => {
      fetchCalls += 1;
      lastFetchOpts = opts || null;
      return new Response(JSON.stringify({ ok: true, n: fetchCalls }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
    self: {
      addEventListener: (type, fn) => listeners.set(type, fn),
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    },
  };

  vm.runInNewContext(swSrc, sandbox);

  const runLifecycle = async (name) => {
    const pending = [];
    listeners.get(name)({ waitUntil: (p) => pending.push(p) });
    await Promise.all(pending);
  };
  await runLifecycle('install');
  await runLifecycle('activate');

  const shellName = [...cacheStore.keys()].find((k) => k.endsWith('-shell'));
  assert.ok(shellName, 'cache do shell foi criado');
  const shellEntries = new Set(cacheStore.get(shellName).keys());

  // Todo arquivo listado em SHELL_FILES (exceto '/') precisa existir em public/.
  for (const path of shellEntries) {
    if (path === '/') continue;
    assert.ok(existsSync(join(PUBLIC_DIR, path)), `asset em SHELL_FILES existe no disco: ${path}`);
  }

  // Todos os assets referenciados em index.html e manifest.webmanifest precisam estar em SHELL_FILES.
  const htmlUrls = [...htmlSrc.matchAll(/(?:href|src)="(\/[^"]+)"/g)].map((m) => m[1].split('?')[0]);
  const manifestUrls = manifest.icons.map((i) => i.src.split('?')[0]);
  for (const asset of new Set([...htmlUrls, ...manifestUrls])) {
    assert.ok(shellEntries.has(asset), `asset ${asset} deve estar em SHELL_FILES`);
  }

  // Helper para simular evento fetch no SW.
  const dispatchFetch = async (url, mode = 'cors') => {
    let responsePromise = null;
    const req = new Request(`https://orelha.local${url}`);
    Object.defineProperty(req, 'mode', { value: mode });
    listeners.get('fetch')({
      request: req,
      respondWith: (p) => { responsePromise = p; },
      waitUntil: (p) => { waitUntilPromises.push(p); },
    });
    assert.ok(responsePromise, `SW deve interceptar ${url}`);
    return responsePromise;
  };

  // Shell + ícones com query string + navegação devem ser atendidos cache-first sem ir à rede.
  fetchCalls = 0;
  for (const url of ['/manifest.webmanifest?v=2', '/icons/icon.svg?v=3', '/icons/apple-touch-icon.png?v=2', '/icons/icon-192.png?v=2', '/app/main.js']) {
    const res = await dispatchFetch(url);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), `cached:${url.split('?')[0]}`);
  }
  const navRes = await dispatchFetch('/estante?f=want', 'navigate');
  assert.equal(await navRes.text(), 'cached:/');
  assert.equal(fetchCalls, 0, 'assets do shell não devem disparar rede no cache-first');

  // /covers/ faz fetch com signal (timeout) na 1ª vez e cache-first na 2ª.
  const cover1 = await dispatchFetch('/covers/id/123');
  assert.equal(cover1.status, 200);
  assert.ok(lastFetchOpts?.signal, 'fetch de capa deve usar AbortSignal de timeout');
  await Promise.all(waitUntilPromises.splice(0));
  const callsBeforeHit = fetchCalls;
  const cover2 = await dispatchFetch('/covers/id/123');
  assert.equal(cover2.status, 200);
  assert.equal(fetchCalls, callsBeforeHit);
  await Promise.all(waitUntilPromises.splice(0));

  // /api/ usa networkFirst e registra gravação em event.waitUntil.
  const apiRes = await dispatchFetch('/api/home');
  assert.equal(apiRes.status, 200);
  assert.ok(waitUntilPromises.length > 0, 'networkFirst deve registrar cache.put em event.waitUntil');
  await Promise.all(waitUntilPromises.splice(0));

  // Limite LRU em DATA: exceder MAX_DATA_ENTRIES (120) evicta as chaves mais antigas.
  for (let i = 0; i < 125; i += 1) {
    const r = await dispatchFetch(`/api/books/book-${i}`);
    assert.equal(r.status, 200);
    await Promise.all(waitUntilPromises.splice(0));
  }
  const dataCacheMap = cacheStore.get('orelha-v9-data');
  assert.ok(dataCacheMap.size <= 120, `cache DATA deve respeitar limite LRU (atual: ${dataCacheMap.size})`);
  assert.equal(dataCacheMap.has('/api/books/book-0'), false);
  assert.equal(dataCacheMap.has('/api/books/book-124'), true);
});

// ---- 6. Bordas de forecast.js, parseApiPath (safeDecode) e createMemoryCache LRU ----

test('forecast.js rejeita valores não finitos e normaliza 12 meses para 1 ano', () => {
  const books = [{ id: '1', pages: 300 }];
  const res = computeForecast(books, {
    minutesPerPage: Number.POSITIVE_INFINITY,
    dailyMinutes: Number.NaN,
    today: new Date('invalid'),
  });
  assert.equal(res.minutesPerPage, 2);
  assert.equal(res.dailyMinutes, 30);
  assert.equal(res.daysNeeded, 20);
  assert.match(res.finishDate.iso, /^\d{4}-\d{2}-\d{2}$/);

  assert.equal(formatCalendarSpan(364), '1 ano');
  assert.equal(formatCalendarSpan(365), '1 ano');
  assert.equal(formatCalendarSpan(334), '11 meses');
});

test('parseApiPath não lança URIError em URL malformada e createMemoryCache respeita limite LRU', () => {
  assert.equal(isProjectedPath('/books/%E0%A4%A'), true);
  assert.equal(isProjectedPath('/stats'), false);
  const sample = { book: { id: '%E0%A4%A' } };
  assert.equal(applyPendingToPath('/books/%E0%A4%A', sample, []), sample);

  const cache = createMemoryCache({ maxEntries: 2 });
  cache.receive('/a', 1);
  cache.receive('/b', 2);
  assert.equal(cache.get('/a'), 1); // toca /a -> /b vira o mais antigo
  cache.receive('/c', 3);
  assert.equal(cache.get('/b'), undefined);
  assert.equal(cache.get('/a'), 1);
  assert.equal(cache.get('/c'), 3);
  assert.equal(cache.size(), 2);
});

// ---- 7. lib.js: parseDate, fallback de IndexedDB, expected.owned_formats e race popOverlay/navigate ----

test('lib.js: parseDate/formatDate, fallback de IndexedDB, expected.owned_formats e roteamento sem race', async () => {
  const vendorUrl = pathToFileURL(join(PUBLIC_DIR, 'vendor', 'htm-preact.js')).href;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '/vendor/htm-preact.js') {
        return { url: vendorUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });

  // Ambiente DOM mínimo para exercitar lib.js em Node.
  const winListeners = new Map();
  const docListeners = new Map();
  const historyStack = [{ state: null, url: '/estante' }];
  let historyIndex = 0;

  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    history: globalThis.history,
    location: globalThis.location,
    indexedDB: globalThis.indexedDB,
    BroadcastChannel: globalThis.BroadcastChannel,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };
  globalThis.BroadcastChannel = undefined;

  const emitWin = (type, evt = {}) => (winListeners.get(type) || []).forEach((fn) => fn(evt));
  const emitDoc = (type, evt = {}) => (docListeners.get(type) || []).forEach((fn) => fn(evt));

  const syncLocation = () => {
    const u = new URL(historyStack[historyIndex].url, 'https://orelha.local');
    globalThis.location = { pathname: u.pathname, search: u.search, href: u.href };
  };

  globalThis.history = {
    scrollRestoration: 'auto',
    get state() { return historyStack[historyIndex].state; },
    pushState(state, _title, url) {
      historyStack.splice(historyIndex + 1);
      historyStack.push({ state, url });
      historyIndex = historyStack.length - 1;
      syncLocation();
    },
    replaceState(state, _title, url) {
      historyStack[historyIndex] = { state, url };
      syncLocation();
    },
    back() {
      // Simula popstate assíncrono do browser.
      queueMicrotask(() => {
        if (historyIndex > 0) {
          historyIndex -= 1;
          syncLocation();
        }
        emitWin('popstate', { state: historyStack[historyIndex].state });
      });
    },
  };
  syncLocation();

  globalThis.window = {
    scrollY: 0,
    scrollTo() {},
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
  };
  globalThis.document = {
    visibilityState: 'visible',
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };
  globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };

  // IndexedDB que falha na abertura -> lib.js deve cair automaticamente para memória.
  globalThis.indexedDB = {
    open() {
      const req = { onerror: null, onsuccess: null, onupgradeneeded: null, onblocked: null, error: new Error('IDB indisponível') };
      queueMicrotask(() => req.onerror?.());
      return req;
    },
  };

  let queuedSeq = null;
  let libMod = null;
  try {
    libMod = await import(`../public/app/lib.js?hardening=${Date.now()}`);

    // parseDate e formatDate
    assert.deepEqual(libMod.parseDate('2026-04-10'), { y: 2026, m: 3, d: 10, weekday: 'sex' });
    assert.deepEqual(libMod.parseDate('2026-04-10T18:45:00Z'), { y: 2026, m: 3, d: 10, weekday: 'sex' });
    assert.equal(libMod.parseDate('2026-02-31'), null);
    assert.equal(libMod.parseDate('invalido'), null);
    assert.equal(libMod.parseDate(null), null);
    assert.equal(libMod.formatDate('2026-04-10'), '10 de abr. de 2026');
    assert.equal(libMod.formatDate('2026-02-31'), 'sem data');

    // Fallback de IndexedDB na inicialização + queueShelfUpdate inclui expected.owned_formats sem rejeitar.
    await libMod.initSync();
    assert.equal(libMod.isMemoryFallback, true);
    const res = await libMod.queueShelfUpdate(
      { id: 'b-own', title: 'Posse', status: 'want', current_page: null, owned_formats: ['physical'] },
      { owned_formats: ['physical', 'ebook'] },
    );
    queuedSeq = res.item?.seq ?? null;
    assert.equal(res.status, 'queued');
    assert.deepEqual(res.item.expected, { owned_formats: ['physical'] });

    // queueDeleteLog grava fallback_rating e other_last_finished em meta quando informados.
    const delRes = await libMod.queueDeleteLog(
      { id: 'b-del', title: 'Del', status: 'read', rating: 9, last_finished: '2026-10-01' },
      { id: 42, finished_on: '2026-10-01', rating: 9 },
      { remainingLogs: 1, fallbackRating: 7, otherLastFinished: '2025-03-10' },
    );
    assert.equal(delRes.status, 'queued');
    assert.equal(delRes.item.meta.remaining_logs, 1);
    assert.equal(delRes.item.meta.fallback_rating, 7);
    assert.equal(delRes.item.meta.other_last_finished, '2025-03-10');
    if (delRes.item?.seq != null) await libMod.discardSyncItem(delRes.item.seq);

    // Roteamento: popOverlay() seguido imediatamente por navigate() não pode perder a nova rota.
    libMod.initRouter();
    libMod.pushOverlay(() => {});
    libMod.popOverlay();
    libMod.navigate('/livro/OL42W');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(globalThis.location.pathname, '/livro/OL42W');

    // Click handler ignora clique do meio (button: 1) e Alt+clique.
    let prevented = false;
    const makeClickEvent = (extra) => ({
      defaultPrevented: false,
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      target: {
        closest: () => ({
          target: '',
          hasAttribute: () => false,
          getAttribute: () => '/buscar',
        }),
      },
      preventDefault() { prevented = true; },
      ...extra,
    });

    emitDoc('click', makeClickEvent({ button: 1 }));
    assert.equal(prevented, false);
    assert.equal(globalThis.location.pathname, '/livro/OL42W');

    emitDoc('click', makeClickEvent({ altKey: true }));
    assert.equal(prevented, false);
    assert.equal(globalThis.location.pathname, '/livro/OL42W');

    emitDoc('click', makeClickEvent({}));
    assert.equal(prevented, true);
    assert.equal(globalThis.location.pathname, '/buscar');
  } finally {
    globalThis.document.visibilityState = 'hidden';
    emitDoc('visibilitychange');
    if (libMod && queuedSeq != null) {
      await libMod.discardSyncItem(queuedSeq).catch(() => {});
    }
    hooks.deregister();
    Object.assign(globalThis, prevGlobals);
  }
});

test('ui.js: Sheet bloqueia propagação de Tab e Escape em captura e preserva body.locked com .peek aberto', () => {
  const uiSrc = readFileSync(join(PUBLIC_DIR, 'app', 'ui.js'), 'utf8');
  assert.match(uiSrc, /window\.addEventListener\('keydown',\s*onKey,\s*true\)/);
  const tabBlock = uiSrc.match(/if\s*\(e\.key === 'Tab'\)\s*\{[\s\S]*?getFocusable\(container\)/);
  assert.ok(tabBlock, 'ramo Tab encontrado em Sheet');
  assert.match(tabBlock[0], /e\.stopPropagation\(\)/);
  assert.match(tabBlock[0], /e\.stopImmediatePropagation\?\.\(\)/);
  assert.match(uiSrc, /document\.querySelector\('\.peek'\)/);
});

test('ReadingEstimate oculta previsão vencida no dia 15+, mantém no dia 14 e preserva cache legado sem valid_until', async () => {
  const vendorUrl = pathToFileURL(join(PUBLIC_DIR, 'vendor', 'htm-preact.js')).href;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '/vendor/htm-preact.js') return { url: vendorUrl, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  try {
    const { ReadingEstimate } = await import(`../public/app/ui.js?estimate=${Date.now()}`);
    assert.equal(ReadingEstimate({ estimate: null, today: '2026-12-15' }), null);

    // Dia 14 (today === valid_until): continua exibindo.
    const day14 = ReadingEstimate({
      estimate: { pages_per_day: 10, days_left: 12, valid_until: '2026-12-15' },
      today: '2026-12-15',
    });
    assert.ok(day14 !== null);

    // Dia 15 (today > valid_until): oculta previsão vencida em cache offline.
    const day15 = ReadingEstimate({
      estimate: { pages_per_day: 10, days_left: 12, valid_until: '2026-12-15' },
      today: '2026-12-16',
    });
    assert.equal(day15, null);

    // Resposta legada em cache sem valid_until continua aparecendo até revalidar online.
    const legacy = ReadingEstimate({
      estimate: { pages_per_day: 10, days_left: 12 },
      today: '2026-12-30',
    });
    assert.ok(legacy !== null);
  } finally {
    hooks.deregister();
  }
});

test('sheets.js: LogSheet envia fallback ao apagar e SyncSheet trata log_deleted com descarte explícito', () => {
  const sheetsSrc = readFileSync(join(PUBLIC_DIR, 'app', 'sheets.js'), 'utf8');
  assert.match(sheetsSrc, /fallbackRating:\s*otherRated\?\.rating \?\? null,\s*otherLastFinished/);
  assert.match(sheetsSrc, /code === 'log_deleted'[\s\S]*?apagado em outro aparelho/);
  assert.match(sheetsSrc, /item\.error\?\.code !== 'log_deleted'[\s\S]*?Tentar de novo/);
  assert.match(sheetsSrc, /Descartar edição/);
  const reopenBlock = sheetsSrc.match(/const reopen = async \(\) => \{[\s\S]*?\n  \};/);
  assert.ok(reopenBlock, 'função reopen encontrada em LoanSheet');
  assert.match(reopenBlock[0], /borrower:\s*borrower\.trim\(\)/);
  assert.match(reopenBlock[0], /lent_on:\s*lentOn/);
  assert.match(reopenBlock[0], /notes:\s*notes\.trim\(\) \|\| null/);
  assert.match(reopenBlock[0], /returned_on:\s*null/);
});

test('OwnedPicker marca aria-disabled no formato travado mantendo clique para onLocked', async () => {
  const vendorUrl = pathToFileURL(join(PUBLIC_DIR, 'vendor', 'htm-preact.js')).href;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '/vendor/htm-preact.js') return { url: vendorUrl, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });

  function collectButtons(vnode, out = []) {
    if (!vnode || typeof vnode !== 'object') return out;
    if (Array.isArray(vnode)) {
      for (const child of vnode) collectButtons(child, out);
      return out;
    }
    if (vnode.type === 'button') out.push(vnode);
    const children = vnode.props?.children;
    if (children !== undefined) collectButtons(children, out);
    return out;
  }

  try {
    const { OwnedPicker } = await import(`../public/app/sheets.js?owned=${Date.now()}`);
    const lockedCalls = [];
    const changes = [];
    const tree = OwnedPicker({
      value: ['physical', 'ebook'],
      lockedFormats: ['physical'],
      onLocked: (id) => lockedCalls.push(id),
      onChange: (next) => changes.push(next),
    });
    const buttons = collectButtons(tree);
    assert.equal(buttons.length, 4);

    const physical = buttons[0];
    const ebook = buttons[1];
    assert.equal(physical.props['aria-pressed'], true);
    assert.equal(physical.props['aria-disabled'], 'true');
    assert.equal(physical.props.disabled, undefined);
    physical.props.onClick();
    assert.deepEqual(lockedCalls, ['physical']);
    assert.deepEqual(changes, []);

    assert.equal(ebook.props['aria-pressed'], true);
    assert.equal(ebook.props['aria-disabled'], undefined);
    ebook.props.onClick();
    assert.deepEqual(changes, [['physical']]);

    // Se o formato travado não estiver marcado, não recebe aria-disabled.
    const unlockedTree = OwnedPicker({
      value: [],
      lockedFormats: ['physical'],
      onLocked: () => {},
      onChange: () => {},
    });
    const unlockedPhysical = collectButtons(unlockedTree)[0];
    assert.equal(unlockedPhysical.props['aria-pressed'], false);
    assert.equal(unlockedPhysical.props['aria-disabled'], undefined);
  } finally {
    hooks.deregister();
  }
});

test('revalidateCachePaths atualiza memória sem Cache Storage ou sem cache -data e preserva skipActive', async () => {
  // Stub leve de hooks Preact para exercitar useFetch + refreshLoanCaches + invalidateDataCacheForMutation em Node.
  const hookRunner = { effects: [], cleanups: [], states: [] };
  globalThis.__ORELHA_TEST_HOOKS__ = hookRunner;
  const preactStubUrl = `data:text/javascript,${encodeURIComponent(`
    export const html = () => null;
    export const useState = (init) => {
      const h = globalThis.__ORELHA_TEST_HOOKS__;
      const slot = { value: typeof init === 'function' ? init() : init };
      h.states.push(slot);
      return [slot.value, (v) => { slot.value = typeof v === 'function' ? v(slot.value) : v; }];
    };
    export const useEffect = (fn) => { globalThis.__ORELHA_TEST_HOOKS__.effects.push(fn); };
    export const useMemo = (fn) => fn();
    export const useRef = (v) => ({ current: v });
  `)}`;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '/vendor/htm-preact.js') return { url: preactStubUrl, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });

  const prevGlobals = {
    caches: globalThis.caches,
    fetch: globalThis.fetch,
    BroadcastChannel: globalThis.BroadcastChannel,
    indexedDB: globalThis.indexedDB,
    localStorage: globalThis.localStorage,
  };
  globalThis.BroadcastChannel = undefined;
  globalThis.indexedDB = undefined;
  globalThis.localStorage = undefined;

  const fetchedUrls = [];
  let homePayload = { version: 1 };
  globalThis.fetch = async (url, opts = {}) => {
    fetchedUrls.push(`${opts.method || 'GET'} ${url}`);
    if (url === '/api/home') {
      return new Response(JSON.stringify(homePayload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/settings' && opts.method === 'PUT') {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const runEffects = () => {
    const fns = hookRunner.effects.splice(0);
    for (const fn of fns) {
      const cleanup = fn();
      if (typeof cleanup === 'function') hookRunner.cleanups.push(cleanup);
    }
  };
  const runCleanups = () => {
    const fns = hookRunner.cleanups.splice(0);
    for (const fn of fns) fn();
  };

  try {
    const libMod = await import(`../public/app/lib.js?revalidate=${Date.now()}`);

    // Popula memory para /home usando useFetch.
    libMod.useFetch('/home');
    runEffects();
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(hookRunner.states[hookRunner.states.length - 2].value.raw, { version: 1 });
    runCleanups();

    // 1) Sem Cache Storage (caches === undefined): refreshLoanCaches (updateMemory: true) ainda busca e atualiza memória.
    globalThis.caches = undefined;
    fetchedUrls.length = 0;
    homePayload = { version: 2 };
    await libMod.refreshLoanCaches('book-1');
    assert.deepEqual(fetchedUrls, ['GET /api/home']);
    assert.deepEqual(libMod.useFetch('/home').data, { version: 2 });
    hookRunner.effects.length = 0;

    // 2) Com Cache Storage, mas sem cache '-data' (apenas '-shell'): ainda atualiza memória.
    globalThis.caches = {
      keys: async () => ['orelha-v19-shell'],
      open: async () => { throw new Error('não deveria abrir cache -shell'); },
    };
    fetchedUrls.length = 0;
    homePayload = { version: 3 };
    await libMod.refreshLoanCaches('book-1');
    assert.deepEqual(fetchedUrls, ['GET /api/home']);
    assert.deepEqual(libMod.useFetch('/home').data, { version: 3 });
    hookRunner.effects.length = 0;

    // 3) Com cache '-data' e fetch ativo em /home, skipActive evita busca duplicada em mutação (updateMemory: false).
    globalThis.caches = {
      keys: async () => ['orelha-v9-data'],
      open: async () => ({
        keys: async () => [new Request('https://orelha.local/api/home')],
        match: async (reqUrl) => (reqUrl === '/api/home' ? new Response('{}') : undefined),
        delete: async () => true,
      }),
    };
    libMod.useFetch('/home');
    runEffects(); // /home agora está ativo (activeFetchCounts > 0)
    await new Promise((r) => setTimeout(r, 15));
    fetchedUrls.length = 0;
    await libMod.api('/settings', { method: 'PUT', body: { name: 'Teste' } });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(fetchedUrls, ['PUT /api/settings'], 'skipActive deve pular /api/home enquanto houver useFetch ativo');

    // Após desmontar o useFetch ativo, a mesma mutação revalida /api/home normalmente.
    runCleanups();
    fetchedUrls.length = 0;
    await libMod.api('/settings', { method: 'PUT', body: { name: 'Teste 2' } });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(fetchedUrls, ['PUT /api/settings', 'GET /api/home']);
  } finally {
    runCleanups();
    delete globalThis.__ORELHA_TEST_HOOKS__;
    hooks.deregister();
    Object.assign(globalThis, prevGlobals);
  }
});
