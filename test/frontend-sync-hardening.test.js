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
const VENDOR_URL = pathToFileURL(join(PUBLIC_DIR, 'vendor', 'htm-preact.js')).href;

function registerVendorHook(url = VENDOR_URL) {
  return registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '/vendor/htm-preact.js') return { url, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
}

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

  // Coalescing: todos os itens alterados no lote geraram exatamente 1 broadcast ao fim do flush com 2 confirmações.
  const drainedBroadcasts = broadcasts.filter((b) => b.type === 'drained');
  assert.equal(drainedBroadcasts.length, 1);
  assert.equal(drainedBroadcasts[0].confirmed, 2);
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
  let coverDeletes = 0;
  let failCoverPut = false;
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
        if (name === 'orelha-covers-v1' && failCoverPut) throw new Error('QuotaExceededError');
        map.set(keyOf(req), res);
      },
      async delete(req) {
        if (name === 'orelha-covers-v1') coverDeletes += 1;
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

  // /covers/ faz fetch com signal (timeout) na 1ª vez e cache-first na 2ª sem deletar nem regravar no hit.
  const cover1 = await dispatchFetch('/covers/id/123');
  assert.equal(cover1.status, 200);
  assert.ok(lastFetchOpts?.signal, 'fetch de capa deve usar AbortSignal de timeout');
  await Promise.all(waitUntilPromises.splice(0));
  const callsBeforeHit = fetchCalls;
  coverDeletes = 0;
  failCoverPut = true;
  const cover2 = await dispatchFetch('/covers/id/123');
  assert.equal(cover2.status, 200);
  assert.equal(fetchCalls, callsBeforeHit);
  await Promise.all(waitUntilPromises.splice(0));
  assert.equal(coverDeletes, 0, 'hit em /covers/ não pode apagar a capa já em cache');
  const cover3 = await dispatchFetch('/covers/id/123');
  assert.equal(cover3.status, 200);
  assert.equal(fetchCalls, callsBeforeHit);
  failCoverPut = false;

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
  const hooks = registerVendorHook();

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
    assert.equal(libMod.ratingText(10), '5');
    assert.equal(libMod.ratingText(9), '4,5');
    assert.equal(libMod.ratingText(9.4), '4,7');
    assert.equal(libMod.ratingText(9.333333), '4,7');
    assert.equal(libMod.ratingText(null), '');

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

test('ReadingEstimate oculta previsão vencida no dia 15+, mantém no dia 14 e preserva cache legado sem valid_until', async () => {
  const hooks = registerVendorHook();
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

test('OwnedPicker marca aria-disabled no formato travado mantendo clique para onLocked', async () => {
  const hooks = registerVendorHook();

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
    export const useLayoutEffect = useEffect;
    export const useMemo = (fn) => fn();
    export const useRef = (v) => ({ current: v });
  `)}`;
  const hooks = registerVendorHook(preactStubUrl);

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

test('useFetch limpa dados da rota anterior ao trocar path após invalidate() e useSpineFonts invalida cache ao desmontar', async () => {
  // Harness de hooks com persistência de estado e comparação de deps entre renders.
  const harness = {
    idx: 0,
    states: [],
    effects: [],
    pending: [],
    cleanups: [],
    resetRender() { this.idx = 0; },
    flushEffects() {
      const batch = this.pending.splice(0);
      for (const entry of batch) {
        if (typeof entry.cleanup === 'function') entry.cleanup();
        entry.cleanup = entry.fn() || null;
      }
    },
    unmount() {
      for (const entry of this.effects) {
        if (typeof entry?.cleanup === 'function') entry.cleanup();
      }
      this.states = [];
      this.effects = [];
      this.pending = [];
    },
  };
  globalThis.__ORELHA_STATEFUL_HOOKS__ = harness;
  const preactStatefulUrl = `data:text/javascript,${encodeURIComponent(`
    export const html = () => null;
    export const useState = (init) => {
      const h = globalThis.__ORELHA_STATEFUL_HOOKS__;
      const i = h.idx++;
      if (!(i in h.states)) h.states[i] = typeof init === 'function' ? init() : init;
      return [h.states[i], (v) => { h.states[i] = typeof v === 'function' ? v(h.states[i]) : v; }];
    };
    export const useEffect = (fn, deps) => {
      const h = globalThis.__ORELHA_STATEFUL_HOOKS__;
      const i = h.idx++;
      const prev = h.effects[i];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, j) => !Object.is(d, prev.deps[j]));
      if (changed) {
        const entry = prev || { cleanup: null };
        entry.fn = fn;
        entry.deps = deps;
        h.effects[i] = entry;
        h.pending.push(entry);
      }
    };
    export const useLayoutEffect = useEffect;
    export const useMemo = (fn) => fn();
    export const useRef = (v) => ({ current: v });
  `)}`;
  const hooks = registerVendorHook(preactStatefulUrl);

  const prevGlobals = {
    fetch: globalThis.fetch,
    document: globalThis.document,
    BroadcastChannel: globalThis.BroadcastChannel,
    indexedDB: globalThis.indexedDB,
    localStorage: globalThis.localStorage,
  };
  globalThis.BroadcastChannel = undefined;
  globalThis.indexedDB = undefined;
  globalThis.localStorage = undefined;

  let resolveFont;
  const fontPromise = new Promise((r) => { resolveFont = r; });
  globalThis.document = {
    createElement: () => ({ getContext: () => ({ font: '', measureText: (t) => ({ width: t.length * 50 }) }) }),
    fonts: { load: () => fontPromise },
  };
  globalThis.fetch = async (url) => {
    if (url === '/api/stats?year=2025') {
      return new Response(JSON.stringify({ year: 2025, books: 12 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: 'falha' }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    const libMod = await import(`../public/app/lib.js?path-switch=${Date.now()}`);
    const renderFetch = (path) => {
      harness.resetRender();
      const out = libMod.useFetch(path);
      harness.flushEffects();
      return out;
    };

    renderFetch('/stats?year=2025');
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(renderFetch('/stats?year=2025').data, { year: 2025, books: 12 });

    // Incrementa version via invalidate(), depois troca para rota não-cacheada que falha.
    libMod.invalidate();
    renderFetch('/stats?year=2025');
    await new Promise((r) => setTimeout(r, 15));

    const switching = renderFetch('/stats?year=2024');
    assert.equal(switching.data, undefined, 'não deve mostrar dados do path anterior durante a troca');
    await new Promise((r) => setTimeout(r, 15));
    const failed = renderFetch('/stats?year=2024');
    assert.equal(failed.data, undefined, 'erro no novo path não deve reter dados do path anterior');
    assert.ok(failed.error instanceof Error);
    assert.equal(failed.loading, false);
    harness.unmount();

    // useSpineFonts limpa cache e layoutCache mesmo quando desmontado antes do resolve de document.fonts.load.
    const spineMod = await import(`../public/app/spine.js?fonts=${Date.now()}`);
    const book = { id: 'font-unmount', title: 'Duna', authors: ['Frank Herbert'], pages: 680, genres: ['scifi'] };
    const beforeLayout = spineMod.spineLayout(book);
    assert.strictEqual(spineMod.spineLayout(book), beforeLayout);

    harness.resetRender();
    spineMod.useSpineFonts([book]);
    harness.flushEffects();
    const versionBeforeUnmount = harness.states[0];
    harness.unmount(); // desmonta antes de document.fonts.load resolver

    resolveFont();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(versionBeforeUnmount, 0);
    assert.notStrictEqual(spineMod.spineLayout(book), beforeLayout, 'layoutCache deve ser limpo mesmo após desmontagem');
  } finally {
    harness.unmount();
    delete globalThis.__ORELHA_STATEFUL_HOOKS__;
    hooks.deregister();
    Object.assign(globalThis, prevGlobals);
  }
});

test('views: BookLoaded encadeia posse e limita progresso a 100%, Settings limpa ambiguous, Shelf reseta posse na URL e Diary sai de ano esvaziado', async () => {
  const makeHarness = () => ({
    idx: 0,
    states: [],
    refs: [],
    effects: [],
    pending: [],
    resetRender() { this.idx = 0; },
    flushEffects() {
      const batch = this.pending.splice(0);
      for (const entry of batch) {
        if (typeof entry.cleanup === 'function') entry.cleanup();
        entry.cleanup = entry.fn() || null;
      }
    },
    unmount() {
      for (const entry of this.effects) {
        if (typeof entry?.cleanup === 'function') entry.cleanup();
      }
      this.states = [];
      this.refs = [];
      this.effects = [];
      this.pending = [];
    },
  });

  const ctx = {
    harness: makeHarness(),
    fetchMap: new Map(),
    fetchedPaths: [],
    queuedShelfCalls: [],
    toasts: [],
    overlays: [],
    apiImpl: async () => null,
  };
  globalThis.__ORELHA_VIEW_TEST__ = ctx;

  const preactUrl = `data:text/javascript,${encodeURIComponent(`
    export { html } from ${JSON.stringify(VENDOR_URL)};
    export const useState = (init) => {
      const h = globalThis.__ORELHA_VIEW_TEST__.harness;
      const i = h.idx++;
      if (!(i in h.states)) h.states[i] = typeof init === 'function' ? init() : init;
      return [h.states[i], (v) => { h.states[i] = typeof v === 'function' ? v(h.states[i]) : v; }];
    };
    export const useRef = (init) => {
      const h = globalThis.__ORELHA_VIEW_TEST__.harness;
      const i = h.idx++;
      if (!(i in h.refs)) h.refs[i] = { current: init };
      return h.refs[i];
    };
    export const useEffect = (fn, deps) => {
      const h = globalThis.__ORELHA_VIEW_TEST__.harness;
      const i = h.idx++;
      const prev = h.effects[i];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, j) => !Object.is(d, prev.deps[j]));
      if (changed) {
        const entry = prev || { cleanup: null };
        entry.fn = fn;
        entry.deps = deps;
        h.effects[i] = entry;
        h.pending.push(entry);
      }
    };
    export const useLayoutEffect = useEffect;
    export const useMemo = (fn) => fn();
  `)}`;

  const libStubUrl = `data:text/javascript,${encodeURIComponent(`
    const c = () => globalThis.__ORELHA_VIEW_TEST__;
    export const OWNED_FORMATS = [['physical', 'Físico'], ['ebook', 'E-book'], ['pdf', 'PDF'], ['audio', 'Áudio']];
    export const COMIC_OWNED_FORMATS = [['physical', 'Físico'], ['ebook', 'E-book'], ['pdf', 'PDF'], ['cbz', 'CBZ/CBR'], ['subscription', 'Assinatura']];
    export const COMIC_FORMATS = [['issue', 'Edição avulsa'], ['tpb', 'Encadernado']];
    export const COMIC_FORMAT_LABEL = { issue: 'Edição avulsa', tpb: 'Encadernado' };
    export const ownedSummary = (f) => (f?.length ? f.join(', ') : 'Ainda não tenho');
    export const act = async (fn) => fn();
    export const api = (...args) => c().apiImpl(...args);
    export const authorLine = (b) => (b.authors || []).join(', ');
    export const coverUrl = (b) => b.cover || null;
    export const fold = (s) => String(s || '').toLowerCase();
    export const formatDate = (d) => d || '';
    export const goBack = () => {};
    export const hash = () => 1;
    export const hexToHsl = () => ({ h: 0, s: 0, l: 0.5 });
    export const invalidate = () => {};
    export const localDate = () => '2026-06-01';
    export const navigate = () => {};
    export const monthName = (m) => ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'][m] || '';
    export const num = (n) => String(n ?? 0);
    export const onColor = () => '#fff';
    export const onTheme = () => () => {};
    export const parseDate = (iso) => {
      const [y, m, d] = String(iso || '2026-01-01').split('-').map(Number);
      return { y, m: m - 1, d, weekday: 'seg' };
    };
    export const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
    export const progressMetrics = (current, total) => {
      const max = Number(total);
      if (!Number.isFinite(max) || max <= 0) return { known: false, rawPct: 0, pct: 0, ariaValue: 0, hasFill: false, width: '0%', label: '' };
      const done = Number(current);
      if (!Number.isFinite(done) || done <= 0) return { known: true, rawPct: 0, pct: 0, ariaValue: 0, hasFill: false, width: '0%', label: '0%' };
      if (done >= max) return { known: true, rawPct: 100, pct: 100, ariaValue: 100, hasFill: true, width: '100%', label: '100%' };
      const rawPct = (done / max) * 100;
      const width = Math.max(0.01, Math.round(rawPct * 100) / 100) + '%';
      if (rawPct < 1) return { known: true, rawPct, pct: 0, ariaValue: Math.min(0.9, Math.max(0.1, Math.round(rawPct * 10) / 10)), hasFill: true, width, label: '<1%' };
      const pct = Math.min(99, Math.round(rawPct));
      return { known: true, rawPct, pct, ariaValue: pct, hasFill: true, width, label: pct + '%' };
    };
    export const popOverlay = () => { c().popCount = (c().popCount || 0) + 1; };
    export const pushOverlay = (fn) => { c().overlays.push(fn); };
    export const prefetchCover = () => {};
    export const prefetchCovers = () => () => {};
    export const queueShelfUpdate = async (book, patch) => {
      c().queuedShelfCalls.push({ expectedOwned: [...(book.owned_formats || [])], nextOwned: [...(patch.owned_formats || [])] });
      return { status: 'queued', item: { seq: c().queuedShelfCalls.length } };
    };
    export const ratingText = (r) => String(r || '');
    export const refreshLoanCaches = () => {};
    export const savedTheme = () => null;
    export const setTheme = () => {};
    export const toast = (msg, kind = 'ok') => { c().toasts.push({ msg, kind }); };
    export const toneOf = () => '#223344';
    export const useBookTone = () => '#223344';
    export const useFetch = (path) => {
      c().fetchedPaths.push(path);
      return { data: c().fetchMap.get(path), error: null, loading: false };
    };
    export const usePageTitle = () => {};
  `)}`;

  const dummyStubUrl = `data:text/javascript,${encodeURIComponent(`
    const Comp = () => null;
    export const Cover = Comp;
    export const ErrorBox = Comp;
    export const Icon = new Proxy({}, { get: () => Comp });
    export const PageHeader = Comp;
    export const Rail = Comp;
    export const ReadingEstimate = Comp;
    export const Sheet = Comp;
    export const StarInput = function StarInputStub(props) { return { type: 'StarInputStub', props }; };
    export const Stars = Comp;
    export const Toggle = Comp;
    export const AddBookSheet = Comp;
    export const ListPickerSheet = Comp;
    export const LoanSheet = Comp;
    export const LogSheet = function LogSheetStub(props) { return { type: 'LogSheetStub', props }; };
    export const ProgressSheet = Comp;
    export const QuoteActions = Comp;
    export const QuoteSheet = Comp;
    export const GenrePicker = Comp;
    export const ReadingTime = Comp;
    export const TimerControl = Comp;
    export const rateExistingLog = async (book, log, logs, nextRating) => {
      globalThis.__ORELHA_VIEW_TEST__.rateCalls.push({ bookId: book.id, logId: log.id, nextRating });
      return { status: 'synced' };
    };
    export const useReadingSession = () => null;
    export const discardReadingSession = () => {};
    export const ShortcutsSheet = Comp;
    export const MissingPagesSheet = Comp;
    export const ReadingPaceSheet = Comp;
    export const BookPeek = Comp;
    export const CollectionsPanel = Comp;
    export const DiarySection = function DiaryStub() { return null; };
    export const durationText = () => '';
    export const computeForecast = () => ({ totalPages: 0, totalMinutes: 0, daysNeeded: 0, finishDate: null, missingBooks: [], countedBooks: 0, minutesPerPage: 2, dailyMinutes: 30 });
    export const formatCalendarSpan = () => '';
    export const formatDailyPace = () => '';
    export const formatFinishDate = () => null;
    export const formatMinutesPerPage = () => '';
    export const formatReadingTime = () => '';
    export const spineLayout = () => ({ style: { ff: 'serif', fw: 400, fst: 'normal', ls: 0 }, width: 30, height: 180, size: 14, lines: ['A'], author: 'B' });
    export const surname = () => 'A';
    export const useSpineFonts = () => 0;
  `)}`;

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '/vendor/htm-preact.js') return { url: preactUrl, shortCircuit: true };
      if (context.parentURL?.includes('/public/app/views/')) {
        if (specifier === '../lib.js') return { url: libStubUrl, shortCircuit: true };
        if (specifier.startsWith('../') || specifier === './collections.js' || specifier === './diary.js') {
          return { url: dummyStubUrl, shortCircuit: true };
        }
      }
      if (context.parentURL?.includes('/public/app/peek.js')) {
        if (specifier === './lib.js') return { url: libStubUrl, shortCircuit: true };
        if (specifier === './ui.js' || specifier === './sheets.js') return { url: dummyStubUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });

  const walk = (node, fn) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach((n) => walk(n, fn)); return; }
    fn(node);
    walk(node.props?.children, fn);
  };
  const textOf = (node) => {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    return textOf(node.props?.children);
  };

  const prevHistory = globalThis.history;
  globalThis.history = { state: null, replaceState() {} };

  try {
    const tag = Date.now();
    // 1) BookView / BookLoaded: progresso > pages limitado a 100% e cliques rápidos em posse encadeiam expected.
    const { BookView } = await import(`../public/app/views/book.js?v=${tag}`);
    const bookData = {
      book: { id: 'b1', title: 'Livro', authors: ['Autora'], status: 'reading', pages: 200, current_page: 250, owned_formats: [] },
      logs: [], loans: [], progress: [], quotes: [], lists: [], collections: [], favorite_slot: null, community: null,
    };
    ctx.fetchMap.set('/books/b1', bookData);
    ctx.harness = makeHarness();
    ctx.harness.resetRender();
    const bookVnode = BookView({ id: 'b1' });
    ctx.harness = makeHarness();
    ctx.harness.resetRender();
    const loadedTree = bookVnode.type(bookVnode.props);

    let progressBarWidth = null;
    let progressText = '';
    const ownedButtons = new Map();
    walk(loadedTree, (n) => {
      if (n.type === 'div' && n.props?.class === 'progress') {
        progressBarWidth = n.props.children?.props?.style?.width;
      }
      if (n.type === 'div' && n.props?.class === 'progress-row') {
        progressText = textOf(n);
      }
      if (n.type === 'button' && n.props?.['aria-pressed'] !== undefined) {
        ownedButtons.set(textOf(n), n);
      }
    });
    assert.equal(progressBarWidth, '100%');
    assert.match(progressText, /100%/);
    assert.doesNotMatch(progressText, /125%/);

    // Dois cliques rápidos antes de re-renderizar: o 2º deve enviar expectedOwned = ['physical'], não [].
    const p1 = ownedButtons.get('Físico').props.onClick();
    const p2 = ownedButtons.get('E-book').props.onClick();
    await Promise.all([p1, p2]);
    assert.deepEqual(ctx.queuedShelfCalls, [
      { expectedOwned: [], nextOwned: ['physical'] },
      { expectedOwned: ['physical'], nextOwned: ['physical', 'ebook'] },
    ]);
    ctx.harness.unmount();

    // 2) SettingsView: importação não-Kindle limpa o aviso de livros ambíguos do Kindle.
    const { SettingsView } = await import(`../public/app/views/settings.js?v=${tag}`);
    ctx.fetchMap.set('/profile', {
      name: 'Leitor', goal: { target: 12 }, reading_pace: { minutes_per_page: 2, daily_minutes: 30 },
      home_quote: 'wikiquote', reading_timer: false, apple_covers: false, recap_years: [],
    });
    const importReplies = [
      { format: 'Kindle', quotes_added: 1, quotes_updated: 0, books_added: 0, quotes_known: 0, ambiguous: ['Livro Duplo'] },
      { format: 'Orelha (JSON)', books_added: 1, logs_added: 0, skipped: 0 },
    ];
    ctx.apiImpl = async () => importReplies.shift();
    ctx.harness = makeHarness();
    const renderSettings = () => {
      ctx.harness.resetRender();
      const tree = SettingsView();
      ctx.harness.flushEffects();
      return tree;
    };
    const findFileInput = (tree) => {
      let input = null;
      walk(tree, (n) => { if (n.type === 'input' && n.props?.type === 'file') input = n; });
      return input;
    };
    const statusText = (tree) => {
      let text = '';
      walk(tree, (n) => { if (n.props?.role === 'status') text += textOf(n); });
      return text;
    };
    const fakeEvent = () => ({ target: { files: [{ arrayBuffer: async () => new ArrayBuffer(2) }], value: 'x' } });

    await findFileInput(renderSettings()).props.onChange(fakeEvent());
    assert.match(statusText(renderSettings()), /Livro Duplo/);
    await findFileInput(renderSettings()).props.onChange(fakeEvent());
    assert.equal(statusText(renderSettings()), '');
    ctx.harness.unmount();

    // 3) ShelfView: mudança externa de URL (/estante?f=want -> /estante) reseta ownedFilter para 'all'.
    const { ShelfView } = await import(`../public/app/views/shelf.js?v=${tag}`);
    ctx.fetchMap.set('/shelf?status=all', [
      { id: 'r1', title: 'Lido Sem Posse', authors: ['A'], status: 'read', owned_formats: [] },
      { id: 'w1', title: 'Quero Físico', authors: ['B'], status: 'want', owned_formats: ['physical'] },
    ]);
    ctx.fetchMap.set('/genres', []);
    ctx.fetchMap.set('/collections', []);
    ctx.harness = makeHarness();
    const renderShelf = (qs) => {
      ctx.harness.resetRender();
      const tree = ShelfView({ search: new URLSearchParams(qs) });
      ctx.harness.flushEffects();
      return tree;
    };
    let shelfTree = renderShelf('f=want');
    let physicalChip = null;
    walk(shelfTree, (n) => { if (n.type === 'button' && textOf(n).startsWith('Físico')) physicalChip = n; });
    assert.ok(physicalChip);
    physicalChip.props.onClick();

    renderShelf(''); // navegação externa para /estante dispara efeito e reseta ownedFilter
    shelfTree = renderShelf('');
    let ownedSelectVal = null;
    let hasDiary = false;
    walk(shelfTree, (n) => {
      if (n.type === 'select' && n.props?.['aria-label'] === 'Filtrar por posse') ownedSelectVal = n.props.value;
      if (typeof n.type === 'function' && n.type.name === 'DiaryStub') hasDiary = true;
    });
    assert.equal(ownedSelectVal, 'all');
    assert.equal(hasDiary, true);
    ctx.harness.unmount();

    // 4) DiarySection: quando o ano filtrado esvazia, mantém chips acessíveis e reseta year para null.
    const { DiarySection } = await import(`../public/app/views/diary.js?v=${tag}`);
    ctx.fetchMap.set('/diary', {
      years: [2026, 2025],
      entries: [{ id: 1, finished_on: '2025-05-01', book: { id: 'b1', title: 'L1' } }],
    });
    ctx.fetchMap.set('/diary?year=2025', { years: [2026], entries: [] });
    ctx.harness = makeHarness();
    ctx.harness.resetRender();
    let diaryTree = DiarySection({});
    ctx.harness.flushEffects();
    let chip2025 = null;
    walk(diaryTree, (n) => { if (n.type === 'button' && textOf(n) === '2025') chip2025 = n; });
    assert.ok(chip2025);
    chip2025.props.onClick();

    // Antes do effect resetar year, o grupo de chips com "Tudo" permanece visível mesmo com years.length === 1.
    ctx.harness.resetRender();
    diaryTree = DiarySection({});
    let hasTudoChip = false;
    walk(diaryTree, (n) => { if (n.type === 'button' && textOf(n) === 'Tudo') hasTudoChip = true; });
    assert.equal(hasTudoChip, true);

    // Após o effect, year volta a null e a nova renderização busca '/diary' sem filtro de ano vazio.
    ctx.harness.flushEffects();
    ctx.fetchedPaths.length = 0;
    ctx.harness.resetRender();
    DiarySection({});
    assert.equal(ctx.fetchedPaths[0], '/diary');
    ctx.harness.unmount();

    // 5) DiarySection: exibe progresso na Lista (sem somar nas conclusões), filtra "Concluídas" e abre detalhe no Calendário.
    ctx.fetchMap.set('/diary', {
      years: [2026],
      entries: [
        {
          id: 'progress:b2:2026-06-12',
          entry_type: 'progress',
          progress_id: 9,
          on_day: '2026-06-12',
          page: 85,
          from_page: 50,
          pages_read: 35,
          duration_seconds: null,
          book: { id: 'b2', title: 'Livro em Andamento', pages: 300, media_type: 'book' },
        },
        {
          id: 42,
          finished_on: '2026-06-10',
          rating: 8,
          book: { id: 'b1', title: 'Livro Concluído', pages: 200, media_type: 'book' },
        },
      ],
    });
    ctx.fetchMap.set('/diary/calendar?month=2026-06', {
      month: '2026-06',
      finishes: [{ id: 42, finished_on: '2026-06-10', book: { id: 'b1', title: 'Livro Concluído', media_type: 'book' } }],
      progress_days: ['2026-06-12'],
      progress: [
        {
          id: 'progress:b2:2026-06-12',
          entry_type: 'progress',
          progress_id: 9,
          on_day: '2026-06-12',
          page: 85,
          from_page: 50,
          pages_read: 35,
          duration_seconds: null,
          pending: true,
          book: { id: 'b2', title: 'Livro em Andamento', pages: 300, media_type: 'book' },
        },
      ],
    });
    ctx.harness = makeHarness();
    ctx.harness.resetRender();
    let richDiary = DiarySection({});
    const listText = textOf(richDiary);
    assert.match(listText, /1 leitura/);
    assert.match(listText, /1 livro/);
    assert.match(listText, /Livro em Andamento/);
    assert.match(listText, /pág\. 85 de 300 · \+35 págs\./);

    // Filtro "Concluídas" oculta a linha de progresso e preserva a conclusão.
    let onlyFinishedBtn = null;
    walk(richDiary, (n) => { if (n.type === 'button' && textOf(n) === 'Concluídas') onlyFinishedBtn = n; });
    assert.ok(onlyFinishedBtn);
    onlyFinishedBtn.props.onClick();
    ctx.harness.resetRender();
    richDiary = DiarySection({});
    assert.doesNotMatch(textOf(richDiary), /Livro em Andamento/);
    assert.match(textOf(richDiary), /Livro Concluído/);

    // Alterna para Calendário e toca no dia 12 para ver o detalhe do progresso (inclusive estado pendente e aria-label).
    let calBtn = null;
    walk(richDiary, (n) => { if (n.type === 'button' && textOf(n) === 'Calendário') calBtn = n; });
    assert.ok(calBtn);
    calBtn.props.onClick();
    ctx.harness.resetRender();
    const calDiary = DiarySection({});
    let diaryCalNode = null;
    walk(calDiary, (n) => { if (typeof n.type === 'function' && n.type.name === 'DiaryCalendar') diaryCalNode = n; });
    assert.ok(diaryCalNode);
    const diaryCalTree = diaryCalNode.type(diaryCalNode.props);
    let calGridNode = null;
    walk(diaryCalTree, (n) => { if (typeof n.type === 'function' && n.type.name === 'CalendarGrid') calGridNode = n; });
    assert.ok(calGridNode);
    ctx.harness = makeHarness();
    ctx.harness.resetRender();
    let gridTree = calGridNode.type(calGridNode.props);
    let day12Btn = null;
    walk(gridTree, (n) => {
      if (n.type === 'button' && n.props?.class === 'calendar-day-btn' && n.props?.['data-date'] === '2026-06-12') {
        day12Btn = n;
      }
    });
    assert.ok(day12Btn);
    assert.match(day12Btn.props['aria-label'], /1 livro com progresso/);
    day12Btn.props.onClick();
    ctx.harness.resetRender();
    gridTree = calGridNode.type(calGridNode.props);
    let detailNode = null;
    walk(gridTree, (n) => { if (typeof n.type === 'function' && n.type.name === 'CalendarDayDetail') detailNode = n; });
    assert.ok(detailNode);
    const detailTree = detailNode.type(detailNode.props);
    const detailText = textOf(detailTree);
    assert.match(detailText, /Livro em Andamento/);
    assert.match(detailText, /pág\. 85 de 300 · \+35 págs\./);
    assert.match(detailText, /aguardando sincronização/);
    ctx.harness.unmount();

    // 6) BookLoaded (obra já lida): estrelas inline avaliam o registro existente sem releitura; botão principal e "Lido" abrem edição.
    ctx.rateCalls = [];
    const readComic = {
      book: { id: 'ci_572', title: 'Fantastic Four #572', authors: ['Jonathan Hickman'], media_type: 'comic', comic_format: 'issue', status: 'read', rating: null, owned_formats: ['pdf'] },
      logs: [{ id: 77, book_id: 'ci_572', finished_on: '2026-12-31', rating: null, review: null, reread: false, format: 'ebook' }],
      loans: [], progress: [], quotes: [], lists: [], collections: [], guides: [{ id: 3, title: 'Saga Guerras Secretas' }], favorite_slot: null, community: null,
    };
    ctx.fetchMap.set('/books/ci_572', readComic);
    ctx.harness = makeHarness();
    const renderReadBook = () => {
      ctx.harness.resetRender();
      const outer = BookView({ id: 'ci_572' });
      return outer.type(outer.props);
    };
    let readTree = renderReadBook();
    let starNode = null;
    let primaryBtn = null;
    let lidoBtn = null;
    let rereadBtn = null;
    walk(readTree, (n) => {
      if (n.type?.name === 'StarInputStub') starNode = n;
      if (n.type === 'button' && n.props?.class === 'btn primary') primaryBtn = n;
      if (n.type === 'button' && n.props?.class?.includes('status-btn') && textOf(n) === 'Lido') lidoBtn = n;
      if (n.type === 'button' && n.props?.['aria-label'] === 'Registrar releitura') rereadBtn = n;
    });
    assert.ok(starNode, 'exibe StarInput inline no topo da obra já lida');
    assert.equal(starNode.props.inline, true);
    assert.equal(textOf(primaryBtn), 'Avaliar leitura');
    assert.ok(rereadBtn, 'mantém botão dedicado para releitura');

    // Dar nota inline atualiza o log 77 sem abrir releitura.
    await starNode.props.onChange(10);
    assert.deepEqual(ctx.rateCalls, [{ bookId: 'ci_572', logId: 77, nextRating: 10 }]);

    // Clicar em "Avaliar leitura" abre LogSheet em modo edição do log 77.
    primaryBtn.props.onClick();
    readTree = renderReadBook();
    let logSheetNode = null;
    walk(readTree, (n) => { if (n.type?.name === 'LogSheetStub') logSheetNode = n; });
    assert.ok(logSheetNode);
    assert.equal(logSheetNode.props.log?.id, 77);
    logSheetNode.props.onClose();

    // Clicar em "Lido" quando já está lido também abre edição do log 77, não releitura.
    readTree = renderReadBook();
    walk(readTree, (n) => { if (n.type === 'button' && n.props?.class?.includes('status-btn') && textOf(n) === 'Lido') lidoBtn = n; });
    lidoBtn.props.onClick();
    readTree = renderReadBook();
    logSheetNode = null;
    walk(readTree, (n) => { if (n.type?.name === 'LogSheetStub') logSheetNode = n; });
    assert.equal(logSheetNode?.props.log?.id, 77);
    logSheetNode.props.onClose();

    // Clicar em "Registrar releitura" abre LogSheet em modo criação (sem log).
    readTree = renderReadBook();
    walk(readTree, (n) => { if (n.type === 'button' && n.props?.['aria-label'] === 'Registrar releitura') rereadBtn = n; });
    rereadBtn.props.onClick();
    readTree = renderReadBook();
    logSheetNode = null;
    walk(readTree, (n) => { if (n.type?.name === 'LogSheetStub') logSheetNode = n; });
    assert.ok(logSheetNode);
    assert.equal(logSheetNode.props.log, undefined);
    ctx.harness.unmount();

    // 6b) BookLoaded com leitura pendente (offline) desabilita o botão principal e não abre releitura ao tocar em "Lido".
    ctx.toasts.length = 0;
    ctx.fetchMap.set('/books/ci_pending', {
      book: { id: 'ci_pending', title: 'Fantastic Four #573', authors: ['Jonathan Hickman'], media_type: 'comic', comic_format: 'issue', status: 'read', rating: null, owned_formats: [] },
      logs: [{ id: 'pending:1', book_id: 'ci_pending', finished_on: '2026-12-31', rating: null, review: null, reread: false, pending: true }],
      loans: [], progress: [], quotes: [], lists: [], collections: [], guides: [], favorite_slot: null, community: null,
    });
    ctx.harness = makeHarness();
    const renderPendingBook = () => {
      ctx.harness.resetRender();
      const outer = BookView({ id: 'ci_pending' });
      return outer.type(outer.props);
    };
    let pendingTree = renderPendingBook();
    let pendingPrimary = null;
    let pendingLido = null;
    walk(pendingTree, (n) => {
      if (n.type === 'button' && n.props?.class === 'btn primary') pendingPrimary = n;
      if (n.type === 'button' && n.props?.class?.includes('status-btn') && textOf(n) === 'Lido') pendingLido = n;
    });
    assert.equal(textOf(pendingPrimary), 'Aguardando sincronização');
    assert.equal(pendingPrimary.props.disabled, true);
    pendingLido.props.onClick();
    pendingTree = renderPendingBook();
    let pendingSheet = null;
    walk(pendingTree, (n) => { if (n.type?.name === 'LogSheetStub') pendingSheet = n; });
    assert.equal(pendingSheet, null, 'tocar em Lido com registro pendente não abre releitura');
    assert.ok(ctx.toasts.some((t) => /sincronização/i.test(t.msg)));
    ctx.harness.unmount();

    // 7) ShelfView: arco concluído (guide_id + arc_name) aponta para /quadrinhos/guia/:id?arco=... e não abre BookPeek em lombadas e capas.
    const prevStorage = globalThis.localStorage;
    const prevResizeObserver = globalThis.ResizeObserver;
    const prevRaf = globalThis.requestAnimationFrame;
    const memStorage = new Map();
    globalThis.localStorage = {
      getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
      setItem: (k, v) => { memStorage.set(k, String(v)); },
    };
    globalThis.requestAnimationFrame = (fn) => fn();
    globalThis.ResizeObserver = class {
      constructor(cb) { this.cb = cb; }
      observe() { this.cb([{ contentRect: { width: 800 } }]); }
      disconnect() {}
    };
    try {
      ctx.fetchMap.set('/shelf?status=all', [
        { id: 'guide:9:arc:2:fantastic-four-ff', guide_id: 9, arc_name: 'Fantastic Four & FF', title: 'Fantastic Four & FF', authors: ['Jonathan Hickman'], status: 'read', rating: 9.4, issues_count: 60, owned_formats: [] },
      ]);
      ctx.harness = makeHarness();
      let guideShelfTree = renderShelf('');
      let bookcaseNode = null;
      let coversToggle = null;
      walk(guideShelfTree, (n) => {
        if (typeof n.type === 'function' && n.type.name === 'Bookcase') bookcaseNode = n;
        if (n.type === 'button' && n.props?.['aria-label'] === 'Capas') coversToggle = n;
      });
      assert.ok(bookcaseNode, 'visão padrão em lombadas renderiza Bookcase');
      const shelfHarness = ctx.harness;
      ctx.harness = makeHarness();
      ctx.harness.resetRender();
      bookcaseNode.type(bookcaseNode.props);
      ctx.harness.flushEffects();
      ctx.harness.resetRender();
      const bookcaseTree = bookcaseNode.type(bookcaseNode.props);
      let spineNode = null;
      walk(bookcaseTree, (n) => { if (typeof n.type === 'function' && n.type.name === 'Spine') spineNode = n; });
      assert.ok(spineNode, 'Bookcase renderiza Spine para o arco concluído');
      const spineEl = spineNode.type(spineNode.props);
      assert.equal(spineEl.props.href, '/quadrinhos/guia/9?arco=Fantastic%20Four%20%26%20FF');
      assert.equal(spineEl.props.onClick, undefined);
      ctx.harness.unmount();

      // Alterna para visão Capas e valida CoverGrid também.
      ctx.harness = shelfHarness;
      assert.ok(coversToggle);
      coversToggle.props.onClick();
      guideShelfTree = renderShelf('');
      let coverGridNode = null;
      walk(guideShelfTree, (n) => { if (typeof n.type === 'function' && n.type.name === 'CoverGrid') coverGridNode = n; });
      assert.ok(coverGridNode, 'alternar para Capas renderiza CoverGrid');
      const grid = coverGridNode.type(coverGridNode.props);
      let guideAnchor = null;
      walk(grid, (n) => { if (n.type === 'a' && n.props?.href === '/quadrinhos/guia/9?arco=Fantastic%20Four%20%26%20FF') guideAnchor = n; });
      assert.ok(guideAnchor, 'CoverGrid aponta o arco concluído para o arco no guia');
      assert.equal(guideAnchor.props.onClick, undefined);
      ctx.harness.unmount();
    } finally {
      globalThis.localStorage = prevStorage;
      globalThis.ResizeObserver = prevResizeObserver;
      globalThis.requestAnimationFrame = prevRaf;
    }

    // 8) BookPeek: permite avaliar direto com StarInput inline, editar registro e voltar fecha só a folha antes do peek.
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const prevMM = globalThis.matchMedia;
    const bodyClasses = new Set();
    globalThis.document = {
      activeElement: null,
      body: { classList: { add: (c) => bodyClasses.add(c), remove: (c) => bodyClasses.delete(c), contains: (c) => bodyClasses.has(c) } },
      querySelector: () => null,
    };
    globalThis.window = { addEventListener: () => {}, removeEventListener: () => {} };
    globalThis.matchMedia = () => ({ matches: true });
    try {
      const { BookPeek } = await import(`../public/app/peek.js?v=${tag}`);
      ctx.rateCalls = [];
      ctx.overlays = [];
      let peekClosed = 0;
      ctx.fetchMap.set('/books/ci_572', readComic);
      ctx.harness = makeHarness();
      ctx.harness.resetRender();
      let peekTree = BookPeek({ book: readComic.book, origin: null, kind: 'cover', onClosed: () => { peekClosed += 1; } });
      ctx.harness.flushEffects();
      assert.equal(ctx.overlays.length, 1, 'BookPeek registra entrada de voltar no histórico');
      let peekPageNode = null;
      walk(peekTree, (n) => { if (typeof n.type === 'function' && n.type.name === 'PeekPage') peekPageNode = n; });
      assert.ok(peekPageNode);
      const prevHarness = ctx.harness;
      ctx.harness = makeHarness();
      ctx.harness.resetRender();
      const peekPageTree = peekPageNode.type(peekPageNode.props);
      let peekStars = null;
      let peekEditBtn = null;
      walk(peekPageTree, (n) => {
        if (n.type?.name === 'StarInputStub') peekStars = n;
        if (n.type === 'button' && textOf(n) === 'Editar') peekEditBtn = n;
      });
      assert.ok(peekStars, 'BookPeek exibe StarInput inline para registro existente');
      assert.equal(peekStars.props.inline, true);
      await peekStars.props.onChange(9);
      assert.deepEqual(ctx.rateCalls, [{ bookId: 'ci_572', logId: 77, nextRating: 9 }]);
      assert.ok(peekEditBtn, 'BookPeek exibe botão Editar na linha do diário');

      // Clicar em Editar no PeekPage abre LogSheet no BookPeek em modo edição.
      peekEditBtn.props.onClick();
      ctx.harness = prevHarness;
      ctx.harness.resetRender();
      peekTree = BookPeek({ book: readComic.book, origin: null, kind: 'cover', onClosed: () => { peekClosed += 1; } });
      let peekLogSheet = null;
      walk(peekTree, (n) => { if (n.type?.name === 'LogSheetStub') peekLogSheet = n; });
      assert.equal(peekLogSheet?.props.log?.id, 77);

      // Primeiro "voltar" com LogSheet aberto fecha apenas a folha e re registra overlay do BookPeek.
      ctx.overlays.at(-1)();
      ctx.harness.resetRender();
      peekTree = BookPeek({ book: readComic.book, origin: null, kind: 'cover', onClosed: () => { peekClosed += 1; } });
      peekLogSheet = null;
      walk(peekTree, (n) => { if (n.type?.name === 'LogSheetStub') peekLogSheet = n; });
      assert.equal(peekLogSheet, null, 'voltar fecha a folha de edição mantendo o BookPeek aberto');
      assert.equal(peekClosed, 0);
      assert.equal(ctx.overlays.length, 2, 'BookPeek re-registra overlay para o próximo voltar');

      // Segundo "voltar" fecha o BookPeek.
      await ctx.overlays.at(-1)();
      assert.equal(peekClosed, 1);
      ctx.harness.unmount();
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
      globalThis.matchMedia = prevMM;
    }
  } finally {
    ctx.harness.unmount();
    delete globalThis.__ORELHA_VIEW_TEST__;
    globalThis.history = prevHistory;
    hooks.deregister();
  }
});

test('ProgressSheet salva total de páginas opcional sem duplicar progresso e atualiza prévia ao vivo', async () => {
  const makeHarness = () => ({
    idx: 0,
    states: [],
    resetRender() { this.idx = 0; },
  });

  const ctx = {
    harness: makeHarness(),
    apiCalls: [],
    queuedProgress: [],
    toasts: [],
    invalidated: 0,
  };
  globalThis.__ORELHA_PROGRESS_TEST__ = ctx;

  const preactUrl = `data:text/javascript,${encodeURIComponent(`
    export { html } from ${JSON.stringify(VENDOR_URL)};
    export const useState = (init) => {
      const h = globalThis.__ORELHA_PROGRESS_TEST__.harness;
      const i = h.idx++;
      if (!(i in h.states)) h.states[i] = typeof init === 'function' ? init() : init;
      return [h.states[i], (v) => { h.states[i] = typeof v === 'function' ? v(h.states[i]) : v; }];
    };
    export const useEffect = () => {};
    export const useRef = (v) => ({ current: v });
  `)}`;

  const libStubUrl = `data:text/javascript,${encodeURIComponent(`
    const c = () => globalThis.__ORELHA_PROGRESS_TEST__;
    export const act = async (fn) => fn();
    export const api = async (path, opts) => { c().apiCalls.push({ path, opts }); return {}; };
    export const authorLine = (b) => (b.authors || []).join(', ');
    export const COMIC_OWNED_FORMATS = [];
    export const discardSyncItem = () => {};
    export const formatDate = (d) => d || '';
    export const invalidate = () => { c().invalidated += 1; };
    export const localDate = () => '2026-12-29';
    export const num = (n) => String(n ?? 0);
    export const OWNED_FORMATS = [];
    export const ownedSummary = () => '';
    export const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
    export const progressMetrics = (current, total) => {
      const max = Number(total);
      if (!Number.isFinite(max) || max <= 0) return { known: false, rawPct: 0, pct: 0, ariaValue: 0, hasFill: false, width: '0%', label: '' };
      const done = Number(current);
      if (!Number.isFinite(done) || done <= 0) return { known: true, rawPct: 0, pct: 0, ariaValue: 0, hasFill: false, width: '0%', label: '0%' };
      if (done >= max) return { known: true, rawPct: 100, pct: 100, ariaValue: 100, hasFill: true, width: '100%', label: '100%' };
      const rawPct = (done / max) * 100;
      const width = Math.max(0.01, Math.round(rawPct * 100) / 100) + '%';
      if (rawPct < 1) return { known: true, rawPct, pct: 0, ariaValue: Math.min(0.9, Math.max(0.1, Math.round(rawPct * 10) / 10)), hasFill: true, width, label: '<1%' };
      const pct = Math.min(99, Math.round(rawPct));
      return { known: true, rawPct, pct, ariaValue: pct, hasFill: true, width, label: pct + '%' };
    };
    export const queueCreateLog = async () => ({ status: 'synced' });
    export const queueDeleteLog = async () => ({ status: 'synced' });
    export const queueDeleteQuote = async () => ({ status: 'synced' });
    export const queueProgress = async (book, payload) => { c().queuedProgress.push({ book, payload }); return { status: 'synced' }; };
    export const queueQuote = async () => ({ status: 'synced' });
    export const queueShelfUpdate = async () => ({ status: 'synced' });
    export const queueUpdateLog = async () => ({ status: 'synced' });
    export const queueUpdateQuote = async () => ({ status: 'synced' });
    export const ratingText = () => '';
    export const refreshLoanCaches = () => {};
    export const retrySyncItem = () => {};
    export const STATUS = {};
    export const syncNow = () => {};
    export const toast = (msg, kind = 'ok') => { c().toasts.push({ msg, kind }); };
    export const useFetch = () => ({ data: null, error: null });
    export const useSyncState = () => ({ items: [] });
  `)}`;

  const uiStubUrl = `data:text/javascript,${encodeURIComponent(`
    const Comp = ({ children }) => children || null;
    export const Cover = Comp;
    export const ErrorBox = Comp;
    export const Icon = new Proxy({}, { get: () => () => null });
    export const Sheet = Comp;
    export const StarInput = Comp;
    export const Toggle = Comp;
  `)}`;

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '/vendor/htm-preact.js') return { url: preactUrl, shortCircuit: true };
      if (context.parentURL?.includes('/public/app/sheets.js')) {
        if (specifier === './lib.js') return { url: libStubUrl, shortCircuit: true };
        if (specifier === './ui.js') return { url: uiStubUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });

  const walk = (node, fn) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach((n) => walk(n, fn)); return; }
    fn(node);
    walk(node.props?.children, fn);
  };
  const textOf = (node) => {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    return textOf(node.props?.children);
  };

  try {
    const { ProgressSheet } = await import(`../public/app/sheets.js?progress=${Date.now()}`);
    const book = { id: 'c_odisseia', title: 'Odisseia', authors: ['Homero'], pages: null, current_page: 180 };

    // 1) Informar só o total de páginas: exibe prévia ao vivo, faz PATCH e não duplica entrada em progress.
    let closed = 0;
    ctx.harness = makeHarness();
    ctx.harness.resetRender();
    let tree = ProgressSheet({ book, onClose: () => { closed += 1; } });
    const inputs = [];
    walk(tree, (n) => { if (n.type === 'input') inputs.push(n); });
    assert.equal(inputs.length, 2);

    inputs[1].props.onInput({ target: { value: '576' } });
    ctx.harness.resetRender();
    tree = ProgressSheet({ book, onClose: () => { closed += 1; } });
    let bar = null;
    let form = null;
    walk(tree, (n) => {
      if (n.type === 'div' && n.props?.role === 'progressbar') bar = n;
      if (n.type === 'form') form = n;
    });
    assert.ok(bar, 'prévia da barra aparece assim que o total é digitado');
    assert.equal(bar.props.children?.props?.class, 'filled');
    assert.equal(bar.props.children?.props?.style?.width, '31.25%');
    assert.match(textOf(tree), /31% do livro/);

    await form.props.onSubmit({ preventDefault() {} });
    assert.deepEqual(ctx.apiCalls, [{ path: '/books/c_odisseia', opts: { method: 'PATCH', body: { pages: 576 } } }]);
    assert.equal(ctx.queuedProgress.length, 0);
    assert.equal(ctx.invalidated, 1);
    assert.equal(closed, 1);

    // 2) Total menor que a página atual bloqueia antes de enviar PATCH.
    ctx.apiCalls.length = 0;
    ctx.toasts.length = 0;
    ctx.harness = makeHarness();
    ctx.harness.resetRender();
    tree = ProgressSheet({ book, onClose: () => {} });
    const inputsErr = [];
    walk(tree, (n) => { if (n.type === 'input') inputsErr.push(n); });
    inputsErr[1].props.onInput({ target: { value: '100' } });
    ctx.harness.resetRender();
    tree = ProgressSheet({ book, onClose: () => {} });
    form = null;
    walk(tree, (n) => { if (n.type === 'form') form = n; });
    await form.props.onSubmit({ preventDefault() {} });
    assert.equal(ctx.apiCalls.length, 0);
    assert.equal(ctx.toasts.at(-1)?.kind, 'err');

    // 3) Alterar página atual e total juntos envia PATCH e depois queueProgress com book.pages atualizado.
    ctx.apiCalls.length = 0;
    ctx.queuedProgress.length = 0;
    ctx.harness = makeHarness();
    ctx.harness.resetRender();
    tree = ProgressSheet({ book, onClose: () => {} });
    const inputsBoth = [];
    walk(tree, (n) => { if (n.type === 'input') inputsBoth.push(n); });
    inputsBoth[0].props.onInput({ target: { value: '195' } });
    inputsBoth[1].props.onInput({ target: { value: '576' } });
    ctx.harness.resetRender();
    tree = ProgressSheet({ book, onClose: () => {} });
    form = null;
    walk(tree, (n) => { if (n.type === 'form') form = n; });
    await form.props.onSubmit({ preventDefault() {} });
    assert.equal(ctx.apiCalls.length, 1);
    assert.equal(ctx.queuedProgress.length, 1);
    assert.equal(ctx.queuedProgress[0].book.pages, 576);
    assert.equal(ctx.queuedProgress[0].payload.page, 195);
  } finally {
    delete globalThis.__ORELHA_PROGRESS_TEST__;
    hooks.deregister();
  }
});

test('ui.js: Sheet ignora próprio container ao liberar body.locked e StarInput inline protege rolagem vertical e agrupa setas no teclado', async () => {
  const makeHarness = () => ({
    idx: 0,
    states: [],
    refs: [],
    effects: [],
    pending: [],
    resetRender() { this.idx = 0; },
    flushEffects() {
      const batch = this.pending.splice(0);
      for (const entry of batch) {
        if (typeof entry.cleanup === 'function') entry.cleanup();
        entry.cleanup = entry.fn() || null;
      }
    },
    unmount() {
      for (const entry of this.effects) {
        if (typeof entry?.cleanup === 'function') entry.cleanup();
      }
      this.states = [];
      this.refs = [];
      this.effects = [];
      this.pending = [];
    },
  });

  const ctx = { harness: makeHarness() };
  globalThis.__ORELHA_UI_TEST__ = ctx;

  const preactUrl = `data:text/javascript,${encodeURIComponent(`
    export { html } from ${JSON.stringify(VENDOR_URL)};
    export const useState = (init) => {
      const h = globalThis.__ORELHA_UI_TEST__.harness;
      const i = h.idx++;
      if (!(i in h.states)) h.states[i] = typeof init === 'function' ? init() : init;
      return [h.states[i], (v) => { h.states[i] = typeof v === 'function' ? v(h.states[i]) : v; }];
    };
    export const useRef = (init) => {
      const h = globalThis.__ORELHA_UI_TEST__.harness;
      const i = h.idx++;
      if (!(i in h.refs)) h.refs[i] = { current: init };
      return h.refs[i];
    };
    export const useEffect = (fn, deps) => {
      const h = globalThis.__ORELHA_UI_TEST__.harness;
      const i = h.idx++;
      const prev = h.effects[i];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, j) => !Object.is(d, prev.deps[j]));
      if (changed) {
        const entry = prev || { cleanup: null };
        entry.fn = fn;
        entry.deps = deps;
        h.effects[i] = entry;
        h.pending.push(entry);
      }
    };
    export const useLayoutEffect = useEffect;
    export const useMemo = (fn) => fn();
  `)}`;

  const libStubUrl = `data:text/javascript,${encodeURIComponent(`
    export const authorLine = () => '';
    export const coverUrl = () => null;
    export const effectiveTheme = () => 'dark';
    export const fallbackTone = () => '#223344';
    export const goBack = () => {};
    export const localDate = () => '2026-12-31';
    export const onColor = () => '#fff';
    export const onTheme = () => () => {};
    export const onToast = () => () => {};
    export const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
    export const ratingText = (r) => (r ? String(Math.round((r / 2) * 10) / 10).replace('.', ',') : '');
    export const setTheme = () => {};
    export const toneOf = () => '#223344';
    export const useBookTone = () => '#223344';
  `)}`;

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '/vendor/htm-preact.js') return { url: preactUrl, shortCircuit: true };
      if (context.parentURL?.includes('/public/app/ui.js') && specifier === './lib.js') {
        return { url: libStubUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const bodyClasses = new Set(['locked']);
  const sheetContainer = {
    querySelector: () => null,
    focus: () => {},
  };
  let modalsInDom = [sheetContainer];
  globalThis.document = {
    activeElement: null,
    body: {
      classList: {
        add: (c) => bodyClasses.add(c),
        remove: (c) => bodyClasses.delete(c),
        contains: (c) => bodyClasses.has(c),
      },
    },
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === '[aria-modal="true"]' ? modalsInDom : []),
  };
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  try {
    const { Sheet, StarInput } = await import(`../public/app/ui.js?ui=${Date.now()}`);

    // A1: Sheet montado com body já travado (.peek aberto); se .peek saiu e só o próprio container ainda está no DOM, remove locked.
    ctx.harness = makeHarness();
    ctx.harness.resetRender();
    Sheet({ title: 'Editar leitura', onClose: () => {}, children: null });
    ctx.harness.refs[0].current = sheetContainer;
    ctx.harness.flushEffects();
    assert.equal(bodyClasses.has('locked'), true);
    ctx.harness.unmount();
    assert.equal(bodyClasses.has('locked'), false, 'cleanup da Sheet não confunde o próprio container com outro modal externo');

    // Se houver outro [aria-modal="true"] distinto no DOM, mantém locked.
    bodyClasses.add('locked');
    const otherModal = { id: 'other-modal' };
    modalsInDom = [sheetContainer, otherModal];
    ctx.harness = makeHarness();
    ctx.harness.resetRender();
    Sheet({ title: 'Editar leitura', onClose: () => {}, children: null });
    ctx.harness.refs[0].current = sheetContainer;
    ctx.harness.flushEffects();
    ctx.harness.unmount();
    assert.equal(bodyClasses.has('locked'), true, 'mantém locked quando outro modal distinto segue aberto');

    // A2: StarInput inline cancela gesto vertical por toque sem gravar nota, mas aceita toque simples.
    const starChanges = [];
    ctx.harness = makeHarness();
    const renderStars = (props) => {
      ctx.harness.resetRender();
      const tree = StarInput(props);
      const slider = tree.props.children.find((c) => c?.props?.role === 'slider');
      ctx.harness.refs[0].current = {
        getBoundingClientRect: () => ({ left: 0, width: 100 }),
        setPointerCapture: () => {},
      };
      return slider;
    };

    let slider = renderStars({ value: 6, inline: true, onChange: (v) => starChanges.push(v) });
    slider.props.onPointerDown({ pointerType: 'touch', clientX: 80, clientY: 100, preventDefault() {} });
    slider = renderStars({ value: 6, inline: true, onChange: (v) => starChanges.push(v) });
    slider.props.onPointerMove({ pointerType: 'touch', clientX: 82, clientY: 145 });
    slider = renderStars({ value: 6, inline: true, onChange: (v) => starChanges.push(v) });
    slider.props.onPointerUp({ pointerType: 'touch', clientX: 82, clientY: 145 });
    assert.deepEqual(starChanges, [], 'arrasto vertical por toque não deve disparar onChange');

    slider = renderStars({ value: 6, inline: true, onChange: (v) => starChanges.push(v) });
    slider.props.onPointerDown({ pointerType: 'touch', clientX: 90, clientY: 100, preventDefault() {} });
    slider = renderStars({ value: 6, inline: true, onChange: (v) => starChanges.push(v) });
    slider.props.onPointerUp({ pointerType: 'touch', clientX: 90, clientY: 100 });
    assert.deepEqual(starChanges, [9], 'toque simples em estrela continua salvando a nota');

    // M4: StarInput inline agrupa 8 setas em uma única gravação (Enter / blur / Escape).
    starChanges.length = 0;
    ctx.harness.unmount();
    ctx.harness = makeHarness();
    for (let i = 0; i < 8; i++) {
      slider = renderStars({ value: null, inline: true, onChange: (v) => starChanges.push(v) });
      slider.props.onKeyDown({ key: 'ArrowRight', preventDefault() {} });
    }
    slider = renderStars({ value: null, inline: true, onChange: (v) => starChanges.push(v) });
    assert.deepEqual(starChanges, [], 'setas no modo inline ficam em prévia sem disparar PATCH a cada tecla');
    assert.equal(slider.props['aria-valuenow'], 4);
    slider.props.onKeyDown({ key: 'Enter', preventDefault() {} });
    assert.deepEqual(starChanges, [8], 'Enter grava a nota acumulada uma única vez');

    // Escape cancela a prévia sem disparar onChange.
    starChanges.length = 0;
    slider = renderStars({ value: 8, inline: true, onChange: (v) => starChanges.push(v) });
    slider.props.onKeyDown({ key: 'ArrowLeft', preventDefault() {} });
    slider = renderStars({ value: 8, inline: true, onChange: (v) => starChanges.push(v) });
    slider.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(starChanges, []);

    // Diminuir até zero e sair do foco (blur) grava null uma vez.
    slider = renderStars({ value: 1, inline: true, onChange: (v) => starChanges.push(v) });
    slider.props.onKeyDown({ key: 'ArrowLeft', preventDefault() {} });
    slider = renderStars({ value: 1, inline: true, onChange: (v) => starChanges.push(v) });
    assert.equal(slider.props['aria-valuenow'], 0);
    assert.equal(slider.props['aria-valuetext'], 'sem nota');
    slider.props.onBlur();
    assert.deepEqual(starChanges, [null]);

    // Sem Enter nem blur, o temporizador de debounce (~600ms) grava uma única vez.
    starChanges.length = 0;
    slider = renderStars({ value: null, inline: true, onChange: (v) => starChanges.push(v) });
    slider.props.onKeyDown({ key: 'ArrowRight', preventDefault() {} });
    slider = renderStars({ value: null, inline: true, onChange: (v) => starChanges.push(v) });
    slider.props.onKeyDown({ key: 'ArrowRight', preventDefault() {} });
    assert.deepEqual(starChanges, []);
    await new Promise((r) => setTimeout(r, 650));
    assert.deepEqual(starChanges, [2]);
    ctx.harness.unmount();
  } finally {
    delete globalThis.__ORELHA_UI_TEST__;
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    hooks.deregister();
  }
});
