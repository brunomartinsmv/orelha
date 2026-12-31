import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freePort } from './free-port.js';

const dataDir = mkdtempSync(join(tmpdir(), 'orelha-sync-test-'));
process.env.ORELHA_DATA_DIR = dataDir;
process.env.ORELHA_NO_ENRICH = '1';
process.env.ORELHA_NO_QUOTES = '1';

const { createApp } = await import('../server/app.js');
const { db } = await import('../server/db.js');
const { pruneSyncOps } = await import('../server/library.js');
const {
  affectedPathsForOp,
  applyPendingToPath,
  classifyHttpResponse,
  createMemoryCache,
  createMemoryStore,
  createStorageLock,
  createSyncEngine,
  loanAffectedPaths,
  patchDataWithConfirmed,
} = await import('../public/app/sync.js');

let server, base, port;

before(async () => {
  port = await freePort();
  server = createApp({
    port,
    publicPort: 8443,
    tailnetHost: 'mac.example.ts.net',
    allowedDevices: {},
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${port}`;
});

after(() => {
  server.close();
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

async function apiJson(method, path, body) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function createBook(title, extra = {}) {
  return (await apiJson('POST', '/books', { title, authors: 'Autora Teste', pages: 320, ...extra })).json;
}

function makeLiveTransport() {
  return async ({ method, path, body }) => {
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => null);
    return classifyHttpResponse(res, data);
  };
}

async function makeControlledEngine(store = createMemoryStore(), { online = false, dropOnce = false } = {}) {
  let isOnline = online;
  let shouldDrop = dropOnce;
  const live = makeLiveTransport();
  const engine = createSyncEngine({
    store,
    transport: async (req) => {
      if (!isOnline) throw new Error('offline');
      const res = await live(req);
      if (shouldDrop) {
        shouldDrop = false;
        throw new Error('queda após commit');
      }
      return res;
    },
  });
  await engine.init();
  return {
    engine,
    setOnline: (v) => { isOnline = v; },
    setDropOnce: (v) => { shouldDrop = v; },
  };
}

test('persiste offline, projeta UI em todas as telas e sobrevive a recarregamento antes de drenar', async () => {
  const book = await createBook('Grande Sertão Offline', { pages: 500 });
  const initialHome = (await apiJson('GET', '/home')).json;
  const initialBook = (await apiJson('GET', `/books/${book.id}`)).json;
  const initialShelfAll = (await apiJson('GET', '/shelf?status=all')).json;
  const initialShelfWant = (await apiJson('GET', '/shelf?status=want')).json;
  const initialQuotes = (await apiJson('GET', '/quotes')).json;
  const initialProfile = (await apiJson('GET', '/profile')).json;

  const store = createMemoryStore();
  let offlineFlag = null;

  // Simula rede offline desde o início.
  const engine1 = createSyncEngine({
    store,
    transport: async () => { throw new TypeError('Failed to fetch'); },
    onStatusChange: ({ offline }) => { offlineFlag = offline; },
  });
  await engine1.init();

  const r1 = await engine1.enqueue({
    kind: 'shelf',
    book,
    payload: { status: 'want' },
    expected: { status: null, current_page: null },
    waitMs: 0,
  });
  assert.equal(r1.status, 'queued');

  const bookAfterWant = applyPendingToPath(`/books/${book.id}`, initialBook, engine1.getState().items).book;
  assert.equal(bookAfterWant.status, 'want');

  await engine1.enqueue({
    kind: 'progress',
    book: bookAfterWant,
    payload: { page: 42, on_day: '2026-11-22' },
    expected: { status: 'want', current_page: null },
    waitMs: 0,
  });

  const bookAfterProg = applyPendingToPath(`/books/${book.id}`, initialBook, engine1.getState().items).book;
  await engine1.enqueue({
    kind: 'quote',
    book: bookAfterProg,
    payload: { text: 'Viver é muito perigoso.', page: 42 },
    expected: null,
    waitMs: 0,
  });

  // Simula recarregamento ainda offline criando um novo motor sobre o mesmo armazenamento.
  const engineReloaded = createSyncEngine({
    store,
    transport: async () => { throw new TypeError('Failed to fetch'); },
    onStatusChange: ({ offline }) => { offlineFlag = offline; },
  });
  const stateReloaded = await engineReloaded.init();
  assert.equal(stateReloaded.pendingCount, 3);

  const items = stateReloaded.items;
  const home = applyPendingToPath('/home', initialHome, items);
  assert.equal(home.has_books, true);
  assert.equal(home.reading.find((b) => b.id === book.id)?.current_page, 42);

  const bookView = applyPendingToPath(`/books/${book.id}`, initialBook, items);
  assert.equal(bookView.book.status, 'reading');
  assert.equal(bookView.book.current_page, 42);
  assert.equal(bookView.quotes.length, 1);
  assert.equal(bookView.quotes[0].pending, true);
  assert.equal(bookView.quotes[0].text, 'Viver é muito perigoso.');

  const shelfAll = applyPendingToPath('/shelf?status=all', initialShelfAll, items);
  assert.equal(shelfAll.find((b) => b.id === book.id)?.status, 'reading');

  // Como avançou para leitura, não deve permanecer na aba Quero ler.
  const shelfWant = applyPendingToPath('/shelf?status=want', initialShelfWant, items);
  assert.equal(shelfWant.some((b) => b.id === book.id), false);

  const quotesView = applyPendingToPath('/quotes', initialQuotes, items);
  assert.equal(quotesView[0].text, 'Viver é muito perigoso.');
  assert.equal(quotesView[0].pending, true);

  const profileView = applyPendingToPath('/profile', initialProfile, items);
  assert.equal(profileView.counts.reading, initialProfile.counts.reading + 1);
  assert.equal(profileView.counts.want, initialProfile.counts.want);
  assert.equal(profileView.counts.quotes, initialProfile.counts.quotes + 1);

  // Agora o servidor volta a responder: novo motor com transporte real drena em ordem.
  const engineOnline = createSyncEngine({
    store,
    transport: makeLiveTransport(),
    onStatusChange: ({ offline }) => { offlineFlag = offline; },
  });
  await engineOnline.init();
  const drained = await engineOnline.flush({ reason: 'online' });
  assert.equal(drained.pendingCount, 0);
  assert.equal(offlineFlag, false);

  const liveBook = (await apiJson('GET', `/books/${book.id}`)).json;
  assert.equal(liveBook.book.status, 'reading');
  assert.equal(liveBook.book.current_page, 42);
  assert.equal(liveBook.book.started_on, '2026-11-22');
  assert.equal(liveBook.quotes.length, 1);
  assert.equal(liveBook.quotes[0].text, 'Viver é muito perigoso.');
});

test('sequência não comutativa de status e páginas drena na ordem exata', async () => {
  const book = await createBook('Dom Casmurro Sequência', { pages: 250 });
  const store = createMemoryStore();
  let allowNetwork = false;
  const live = makeLiveTransport();

  const engine = createSyncEngine({
    store,
    transport: async (req) => {
      if (!allowNetwork) throw new Error('offline');
      return live(req);
    },
  });
  await engine.init();

  const steps = [
    { kind: 'shelf', payload: { status: 'want' }, expected: { status: null, current_page: null } },
    { kind: 'shelf', payload: { status: 'reading', on_day: '2026-11-20' }, expected: { status: 'want', current_page: null } },
    { kind: 'progress', payload: { page: 40, on_day: '2026-11-20' }, expected: { status: 'reading', current_page: null } },
    { kind: 'progress', payload: { page: 90, on_day: '2026-11-21' }, expected: { status: 'reading', current_page: 40 } },
    { kind: 'shelf', payload: { status: 'dropped' }, expected: { status: 'reading', current_page: 90 } },
    { kind: 'shelf', payload: { status: 'want' }, expected: { status: 'dropped', current_page: 90 } },
  ];

  for (const step of steps) {
    await engine.enqueue({ kind: step.kind, book, payload: step.payload, expected: step.expected, waitMs: 0 });
  }
  assert.equal(engine.getState().pendingCount, 6);

  allowNetwork = true;
  await engine.flush({ reason: 'online' });
  assert.equal(engine.getState().pendingCount, 0);

  const serverPage = (await apiJson('GET', `/books/${book.id}`)).json;
  assert.equal(serverPage.book.status, 'want');
  assert.equal(serverPage.book.current_page, null);
  assert.equal(serverPage.book.started_on, null);
});

test('mantém a fila em 502/HTML e timeout com rede ativa e drena quando o servidor acorda', async () => {
  const book = await createBook('Servidor Dormindo');
  const store = createMemoryStore();
  let mode = '502';
  const live = makeLiveTransport();

  const engine = createSyncEngine({
    store,
    transport: async (req) => {
      if (mode === '502') {
        const res = new Response('<html>502 Bad Gateway</html>', {
          status: 502,
          headers: { 'content-type': 'text/html' },
        });
        return classifyHttpResponse(res, null);
      }
      if (mode === 'timeout') {
        throw Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' });
      }
      return live(req);
    },
  });
  await engine.init();

  const res502 = await engine.enqueue({
    kind: 'progress',
    book,
    payload: { page: 18, on_day: '2026-11-22' },
    expected: { status: null, current_page: null },
    waitMs: 500,
  });
  assert.equal(res502.status, 'queued');
  assert.equal(engine.getState().pendingCount, 1);

  mode = 'timeout';
  await engine.flush({ reason: 'timer' });
  assert.equal(engine.getState().pendingCount, 1);
  assert.equal(engine.getState().blockedItem, null);

  mode = 'live';
  await engine.flush({ reason: 'timer' });
  assert.equal(engine.getState().pendingCount, 0);
  const page = (await apiJson('GET', `/books/${book.id}`)).json;
  assert.equal(page.book.current_page, 18);
});

test('resposta perdida após gravação reenvia com o mesmo op_id sem duplicar nem gerar conflito', async () => {
  const book = await createBook('Resposta Perdida', { pages: 200 });
  const store = createMemoryStore();
  const { engine, setDropOnce } = await makeControlledEngine(store, { online: true, dropOnce: true });

  const r1 = await engine.enqueue({
    kind: 'quote',
    book,
    payload: { text: 'Trecho salvo antes de cair.', page: 12 },
    expected: null,
    waitMs: 500,
  });
  assert.equal(r1.status, 'queued');
  assert.equal(engine.getState().pendingCount, 1);

  // Mesmo com a 1ª resposta perdida, servidor já gravou. Reenviar com o mesmo op_id não duplica.
  await engine.flush({ reason: 'retry' });
  assert.equal(engine.getState().pendingCount, 0);

  setDropOnce(true);
  const r2 = await engine.enqueue({
    kind: 'progress',
    book,
    payload: { page: 25, on_day: '2026-11-22' },
    expected: { status: null, current_page: null },
    waitMs: 500,
  });
  assert.equal(r2.status, 'queued');
  assert.equal(engine.getState().pendingCount, 1);

  await engine.flush({ reason: 'retry' });
  assert.equal(engine.getState().pendingCount, 0);

  const page = (await apiJson('GET', `/books/${book.id}`)).json;
  assert.equal(page.quotes.length, 1);
  assert.equal(page.book.current_page, 25);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM progress WHERE book_id = ?').get(book.id).n, 1);
});

test('conflito 409 pausa no item com estado atual e permite aplicar mesmo assim ou descartar', async () => {
  const book = await createBook('Livro Dois Aparelhos', { pages: 400 });
  await apiJson('PUT', `/books/${book.id}/shelf`, { status: 'reading', on_day: '2026-11-20' });
  await apiJson('POST', `/books/${book.id}/progress`, { page: 30, on_day: '2026-11-20' });
  const staleBook = (await apiJson('GET', `/books/${book.id}`)).json.book;

  // Outro aparelho avança o livro para a página 70 no servidor.
  await apiJson('POST', `/books/${book.id}/progress`, { page: 70, on_day: '2026-11-21' });

  const store = createMemoryStore();
  const engine = createSyncEngine({ store, transport: makeLiveTransport() });
  await engine.init();

  // Enfileira progresso desatualizado + um trecho logo depois.
  const conflictRes = await engine.enqueue({
    kind: 'progress',
    book: staleBook,
    payload: { page: 45, on_day: '2026-11-22' },
    expected: { status: 'reading', current_page: 30 },
    waitMs: 500,
  });
  assert.equal(conflictRes.status, 'conflict');
  assert.equal(conflictRes.error.current.current_page, 70);

  const quoteRes = await engine.enqueue({
    kind: 'quote',
    book: { ...staleBook, current_page: 45 },
    payload: { text: 'Trecho atrás do conflito.', page: 45 },
    expected: null,
    waitMs: 500,
  });
  assert.equal(quoteRes.status, 'queued');
  assert.equal(engine.getState().pendingCount, 2);
  assert.equal(engine.getState().blockedItem.kind, 'progress');

  // Caso A: descartar o item em conflito destrava o trecho seguinte e preserva a página 70 no servidor.
  await engine.discardItem(engine.getState().blockedItem.seq);
  assert.equal(engine.getState().pendingCount, 0);
  let serverBook = (await apiJson('GET', `/books/${book.id}`)).json;
  assert.equal(serverBook.book.current_page, 70);
  assert.equal(serverBook.quotes.length, 1);

  // Caso B: novo conflito resolvido com force = true ("Aplicar mesmo assim").
  await engine.enqueue({
    kind: 'progress',
    book: staleBook,
    payload: { page: 85, on_day: '2026-11-22' },
    expected: { status: 'reading', current_page: 30 },
    waitMs: 500,
  });
  assert.equal(engine.getState().blockedItem.state, 'conflict');

  await engine.retryItem(engine.getState().blockedItem.seq, { force: true });
  assert.equal(engine.getState().pendingCount, 0);
  serverBook = (await apiJson('GET', `/books/${book.id}`)).json;
  assert.equal(serverBook.book.current_page, 85);
});

test('erro permanente 400/404 pausa na fila até ser descartado e destrava os próximos itens', async () => {
  const book = await createBook('Livro Curto', { pages: 100 });
  const store = createMemoryStore();
  const engine = createSyncEngine({ store, transport: makeLiveTransport() });
  await engine.init();

  const bad = await engine.enqueue({
    kind: 'progress',
    book,
    payload: { page: 150, on_day: '2026-11-22' },
    expected: { status: null, current_page: null },
    waitMs: 500,
  });
  assert.equal(bad.status, 'error');
  assert.equal(engine.getState().blockedItem.state, 'error');

  await engine.enqueue({
    kind: 'quote',
    book,
    payload: { text: 'Trecho válido depois do erro.', page: 10 },
    expected: null,
    waitMs: 500,
  });
  assert.equal(engine.getState().pendingCount, 2);

  await engine.discardItem(engine.getState().blockedItem.seq);
  assert.equal(engine.getState().pendingCount, 0);

  const page = (await apiJson('GET', `/books/${book.id}`)).json;
  assert.equal(page.quotes.length, 1);
  assert.equal(page.quotes[0].text, 'Trecho válido depois do erro.');
});

test('trava entre abas impede envios simultâneos da mesma fila', async () => {
  const book = await createBook('Livro Duas Abas');
  const store = createMemoryStore();
  let lockChain = Promise.resolve();
  const sharedLock = (fn) => {
    const run = lockChain.then(fn, fn);
    lockChain = run.catch(() => {});
    return run;
  };

  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;
  const live = makeLiveTransport();
  const serializedTransport = async (req) => {
    calls += 1;
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 40));
    try {
      return await live(req);
    } finally {
      inFlight -= 1;
    }
  };

  const tabA = createSyncEngine({ store, transport: serializedTransport, lock: sharedLock });
  const tabB = createSyncEngine({ store, transport: serializedTransport, lock: sharedLock });
  await tabA.init();
  await tabB.init();

  await store.add({
    op_id: 'tab-shared-op',
    kind: 'quote',
    book_id: book.id,
    book_title: book.title,
    book_snapshot: book,
    method: 'POST',
    path: `/books/${encodeURIComponent(book.id)}/quotes`,
    payload: { text: 'Sem duplicar entre abas.', page: 5 },
    expected: null,
    created_at: '2026-11-22T12:00:00Z',
    state: 'pending',
    error: null,
    force: false,
  });

  await Promise.all([tabA.flush({ reason: 'tabA' }), tabB.flush({ reason: 'tabB' })]);
  assert.equal(maxInFlight, 1);
  assert.equal(calls, 1);
  assert.equal((await apiJson('GET', `/books/${book.id}`)).json.quotes.length, 1);
});

test('patchDataWithConfirmed atualiza cache em memória sem perder a mudança confirmada', async () => {
  const book = await createBook('Livro Cache Confirmado', { pages: 200 });
  const cachedHome = (await apiJson('GET', '/home')).json;
  const cachedBook = (await apiJson('GET', `/books/${book.id}`)).json;
  const cachedShelfAll = (await apiJson('GET', '/shelf?status=all')).json;
  const cachedQuotes = (await apiJson('GET', '/quotes')).json;
  const cachedProfile = (await apiJson('GET', '/profile')).json;

  const memory = new Map([
    ['/home', { data: cachedHome, fromCache: true }],
    [`/books/${book.id}`, { data: cachedBook, fromCache: true }],
    ['/shelf?status=all', { data: cachedShelfAll, fromCache: true }],
    ['/quotes', { data: cachedQuotes, fromCache: true }],
    ['/profile', { data: cachedProfile, fromCache: true }],
  ]);

  const store = createMemoryStore();
  const engine = createSyncEngine({
    store,
    transport: makeLiveTransport(),
    onItemConfirmed: (item, serverResult) => {
      for (const [path, entry] of memory.entries()) {
        const patched = patchDataWithConfirmed(path, entry.data, item, serverResult);
        if (patched !== entry.data) memory.set(path, { data: patched, fromCache: false });
      }
    },
  });
  await engine.init();

  await engine.enqueue({
    kind: 'progress',
    book,
    payload: { page: 55, on_day: '2026-11-22' },
    expected: { status: null, current_page: null },
  });
  await engine.enqueue({
    kind: 'quote',
    book: memory.get(`/books/${book.id}`).data.book,
    payload: { text: 'Confirmado na memória.', page: 55 },
    expected: null,
  });

  assert.equal(memory.get('/home').fromCache, false);
  assert.equal(memory.get('/home').data.reading.find((b) => b.id === book.id)?.current_page, 55);
  assert.equal(memory.get(`/books/${book.id}`).data.book.current_page, 55);
  assert.equal(memory.get(`/books/${book.id}`).data.quotes.length, 1);
  assert.equal(memory.get('/shelf?status=all').data.find((b) => b.id === book.id)?.status, 'reading');
  assert.equal(memory.get('/quotes').data[0].text, 'Confirmado na memória.');
  assert.equal(memory.get('/profile').data.counts.quotes, cachedProfile.counts.quotes + 1);
  assert.equal(memory.get('/profile').data.counts.reading, cachedProfile.counts.reading + 1);
});

test('a fila invalida previsões antigas e projeta progresso pendente e confirmado no Diário e Calendário', () => {
  const book = {
    id: 'm_ritmo', status: 'reading', started_on: '2026-11-20', current_page: 55,
    reading_estimate: { pages_per_day: 10, days_left: 15 },
  };
  const progress = [{ id: 1, page: 55, on_day: '2026-11-22' }];
  const bookPath = `/books/${book.id}`;
  const operation = { kind: 'progress', op_id: 'local-progress', book_id: book.id, payload: { page: 70, on_day: '2026-11-23' } };
  const entry = { id: 2, page: 70, on_day: '2026-11-23' };
  const { reading_estimate, ...confirmed } = { ...book, current_page: 70, progress_id: 2, progress_entry: entry };
  const calendarPath = '/diary/calendar?month=2026-11';
  const calendar = { month: '2026-11', finishes: [], progress_days: ['2026-11-22'] };

  assert.equal(applyPendingToPath('/home', { reading: [book] }, [operation]).reading[0].reading_estimate, null);
  const pending = applyPendingToPath(bookPath, { book, progress }, [operation]);
  assert.equal(pending.book.reading_estimate, null);
  assert.deepEqual(pending.progress.map(({ page, pending }) => [page, !!pending]), [[70, true], [55, false]]);
  const saved = patchDataWithConfirmed(bookPath, { book, progress }, operation, confirmed);
  assert.equal(saved.book.reading_estimate, null);
  assert.equal(saved.book.progress_entry, undefined);
  assert.equal(saved.book.progress_id, undefined);
  assert.deepEqual(saved.progress.map(({ id }) => id), [2, 1]);
  assert.deepEqual(applyPendingToPath(bookPath, saved, [operation]).progress, saved.progress);
  assert.deepEqual(patchDataWithConfirmed(bookPath, saved, operation, confirmed).progress, saved.progress);

  // Calendário também projeta progresso pendente e mantém idempotência após confirmação.
  const pendingCal = applyPendingToPath(calendarPath, calendar, [operation]);
  assert.deepEqual(pendingCal.progress_days, ['2026-11-22', '2026-11-23']);
  const patched = patchDataWithConfirmed(calendarPath, calendar, operation, confirmed);
  assert.deepEqual(patched.progress_days, ['2026-11-22', '2026-11-23']);
  assert.equal(patchDataWithConfirmed(calendarPath, patched, operation, confirmed), patched);
  assert.equal(patchDataWithConfirmed('/diary/calendar?month=2026-10', calendar, operation, confirmed), calendar);
  assert.ok(affectedPathsForOp(operation).includes(calendarPath));
  assert.ok(affectedPathsForOp(operation).includes('/diary'));
  assert.ok(affectedPathsForOp(operation).includes('/diary?year=2026'));

  // Com array progress presente no calendário, projeção pendente e confirmação mantêm Lista e Calendário coerentes.
  const opWithSnap = { ...operation, book_snapshot: { ...book, title: 'Ritmo' } };
  const detailedCalendar = { month: '2026-11', finishes: [], progress_days: ['2026-11-22'], progress: [] };
  const pendingDetail = applyPendingToPath(calendarPath, detailedCalendar, [opWithSnap]);
  assert.deepEqual(pendingDetail.progress_days, ['2026-11-22', '2026-11-23']);
  assert.equal(pendingDetail.progress.length, 1);
  assert.equal(pendingDetail.progress[0].page, 70);
  assert.equal(pendingDetail.progress[0].pages_read, 15);
  assert.equal(pendingDetail.progress[0].pending, true);
  const patchedDetail = patchDataWithConfirmed(calendarPath, detailedCalendar, opWithSnap, confirmed);
  assert.deepEqual(patchedDetail.progress_days, ['2026-11-22', '2026-11-23']);
  assert.equal(patchedDetail.progress.length, 1);
  assert.equal(patchedDetail.progress[0].page, 70);
  assert.equal(patchedDetail.progress[0].pages_read, 15);
  assert.equal(patchedDetail.progress[0].pending, undefined);
  assert.equal(patchDataWithConfirmed(calendarPath, patchedDetail, opWithSnap, confirmed), patchedDetail);
  assert.equal(applyPendingToPath(calendarPath, patchedDetail, [opWithSnap]), patchedDetail);

  // Correção para trás (100 -> 90) e depois para frente (120) no mesmo dia preserva baseline_page=100 (+20).
  const baseDiary = {
    years: [2026],
    entries: [{
      id: `progress:${book.id}:2026-11-23`, entry_type: 'progress', progress_id: 1, on_day: '2026-11-23',
      page: 90, baseline_page: 100, from_page: null, pages_read: null, duration_seconds: null,
      book: { ...book, title: 'Ritmo', current_page: 90 },
    }],
  };
  const forwardOp = { kind: 'progress', op_id: 'fwd-op', book_id: book.id, book_snapshot: { ...book, title: 'Ritmo', current_page: 90 }, payload: { page: 120, on_day: '2026-11-23' } };
  const diaryFwd = applyPendingToPath('/diary', baseDiary, [forwardOp]);
  assert.equal(diaryFwd.entries[0].page, 120);
  assert.equal(diaryFwd.entries[0].from_page, 100);
  assert.equal(diaryFwd.entries[0].pages_read, 20);

  // Apagar única conclusão de um ano com progresso oculto no mesmo dia não poda o ano da lista de chips.
  const hiddenYearDiary = {
    years: [2026, 2025],
    entries: [{ id: 99, finished_on: '2026-11-23', has_hidden_progress: true, book: { ...book, title: 'Ritmo' } }],
  };
  const delHidden = { kind: 'delete_log', op_id: 'del-99', target_id: 99, book_id: book.id, meta: { finished_on: '2026-11-23' } };
  assert.deepEqual(applyPendingToPath('/diary', hiddenYearDiary, [delHidden]).years, [2026, 2025]);

  // Concluir o livro no mesmo dia remove o progresso duplicado do calendário e do diário.
  const finishSameDayOp = {
    kind: 'log', op_id: 'finish-same-day', book_id: book.id,
    book_snapshot: { ...book, title: 'Ritmo' },
    payload: { finished_on: '2026-11-23', rating: 8 },
  };
  const calFinished = applyPendingToPath(calendarPath, patchedDetail, [finishSameDayOp]);
  assert.deepEqual(calFinished.progress, []);
  assert.deepEqual(calFinished.progress_days, ['2026-11-22']);
  assert.equal(calFinished.finishes.length, 1);

  const diaryPending = applyPendingToPath('/diary', { years: [], entries: [] }, [opWithSnap]);
  assert.deepEqual(diaryPending.years, [2026]);
  assert.equal(diaryPending.entries.length, 1);
  assert.equal(diaryPending.entries[0].entry_type, 'progress');
  assert.equal(diaryPending.entries[0].page, 70);
  assert.equal(diaryPending.entries[0].pending, true);
  const diaryAfterFinish = applyPendingToPath('/diary', diaryPending, [finishSameDayOp]);
  assert.equal(diaryAfterFinish.entries.length, 1);
  assert.notEqual(diaryAfterFinish.entries[0].entry_type, 'progress');

  const shelf = { kind: 'shelf', book_id: book.id, payload: { started_on: '2026-11-23' } };
  assert.deepEqual(applyPendingToPath(bookPath, { book, progress }, [shelf]).progress, []);

  const reread = { ...book, started_on: '2026-11-23', last_finished: '2026-11-23' };
  const beforeStart = applyPendingToPath(bookPath, { book: reread, progress: [] }, [{ ...operation, payload: { page: 70, on_day: '2026-11-22' } }]);
  assert.equal(beforeStart.book.current_page, 70);
  assert.deepEqual(beforeStart.progress, []);
  const sameDayReread = applyPendingToPath(bookPath, { book: reread, progress: [] }, [{ ...operation, payload: { page: 70, on_day: '2026-11-23' } }]);
  assert.equal(sameDayReread.book.current_page, 70);
  assert.deepEqual(sameDayReread.progress.map(({ page, pending }) => [page, !!pending]), [[70, true]]);
  const startedBeforeFinish = { ...book, started_on: '2026-11-20', last_finished: '2026-11-23' };
  const ambiguous = applyPendingToPath(bookPath, { book: startedBeforeFinish, progress: [] }, [{ ...operation, payload: { page: 70, on_day: '2026-11-23' } }]);
  assert.deepEqual(ambiguous.progress, []);
});

// `staleReads` simula abas em processos diferentes: as primeiras leituras ainda não veem a escrita da outra.
function fakeStorage({ staleReads = 0 } = {}) {
  const map = new Map();
  return {
    getItem: (k) => {
      if (staleReads > 0) { staleReads -= 1; return null; }
      return map.has(k) ? map.get(k) : null;
    },
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

test('trava em localStorage: escritas quase simultâneas deixam só uma aba entrar', async () => {
  const storage = fakeStorage({ staleReads: 2 });
  let busy = 0;
  let inside = 0;
  let maxInside = 0;
  const work = async () => {
    inside += 1;
    maxInside = Math.max(maxInside, inside);
    await new Promise((r) => setTimeout(r, 30));
    inside -= 1;
    return 'feito';
  };
  // Ambas leem a trava livre antes de qualquer gravação; a releitura decide quem fica.
  const lockA = createStorageLock({ storage, ownerId: 'A', settleMs: 10, onBusy: () => { busy += 1; } });
  const lockB = createStorageLock({ storage, ownerId: 'B', settleMs: 10, onBusy: () => { busy += 1; } });
  const results = await Promise.all([lockA(work), lockB(work)]);
  assert.equal(maxInside, 1);
  assert.equal(busy, 1);
  assert.deepEqual(results.filter(Boolean), ['feito']);
  assert.equal(storage.getItem('orelha.sync.lock'), null);
});

test('trava em localStorage: respeita dono ativo, assume trava vencida e renova durante a drenagem', async () => {
  const storage = fakeStorage();
  let clock = 1_000;
  const now = () => clock;

  storage.setItem('orelha.sync.lock', JSON.stringify({ owner: 'outra', expiresAt: clock + 5_000 }));
  let busy = 0;
  const lock = createStorageLock({ storage, ownerId: 'eu', settleMs: 0, renewMs: 5, ttlMs: 100, now, onBusy: () => { busy += 1; } });
  assert.equal(await lock(async () => 'não roda'), undefined);
  assert.equal(busy, 1);

  clock += 10_000; // a trava da outra aba venceu
  const seen = [];
  const out = await lock(async () => {
    seen.push(JSON.parse(storage.getItem('orelha.sync.lock')).expiresAt);
    clock += 50;
    await new Promise((r) => setTimeout(r, 30));
    seen.push(JSON.parse(storage.getItem('orelha.sync.lock')).expiresAt);
    return 'ok';
  });
  assert.equal(out, 'ok');
  assert.ok(seen[1] > seen[0], 'o prazo da trava deve ser renovado enquanto a fila drena');
  assert.equal(storage.getItem('orelha.sync.lock'), null);

  // Armazenamento bloqueado: segue sem trava em vez de travar a fila.
  const broken = { getItem() { throw new Error('bloqueado'); }, setItem() { throw new Error('bloqueado'); }, removeItem() {} };
  assert.equal(await createStorageLock({ storage: broken, ownerId: 'x', settleMs: 0 })(async () => 'sem trava'), 'sem trava');
});

test('sync_ops antigos são podados e os recentes continuam deduplicando', async () => {
  const book = await createBook('Livro Poda');
  db.prepare(`INSERT INTO sync_ops (op_id, kind, book_id, response_json, created_at) VALUES (?, 'quote', ?, '{}', datetime('now', '-31 days'))`)
    .run('op-velho', book.id);
  const fresh = await apiJson('POST', `/books/${book.id}/quotes`, { text: 'Recente.', op_id: 'op-recente' });
  assert.equal(fresh.status, 200);

  pruneSyncOps();
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM sync_ops WHERE op_id = 'op-velho'`).get().n, 0);
  const replay = await apiJson('POST', `/books/${book.id}/quotes`, { text: 'Recente.', op_id: 'op-recente' });
  assert.equal(replay.json.id, fresh.json.id);
});

test('projeção offline preserva active_loan na estante e na página do livro', async () => {
  const created = await createBook('Livro Emprestado Offline', { owned_formats: ['physical'] });
  const loanRes = await apiJson('POST', `/books/${created.id}/loans`, { borrower: 'Lúcia', lent_on: '2026-05-02' });
  assert.equal(loanRes.status, 200);

  const page = (await apiJson('GET', `/books/${created.id}`)).json;
  const shelfAll = (await apiJson('GET', '/shelf?status=all')).json;
  const shelfLent = (await apiJson('GET', '/shelf?status=lent')).json;

  const store = createMemoryStore();
  const engine = createSyncEngine({
    store,
    transport: async () => { throw new TypeError('Failed to fetch'); },
  });
  await engine.init();

  await engine.enqueue({
    kind: 'shelf',
    book: page.book,
    payload: { status: 'want', on_day: '2026-05-03' },
    expected: { status: null, current_page: null },
    waitMs: 0,
  });

  const pending = engine.getState().items;
  const projBook = applyPendingToPath(`/books/${created.id}`, page, pending);
  assert.equal(projBook.book.status, 'want');
  assert.equal(projBook.book.active_loan?.borrower, 'Lúcia');

  const projAll = applyPendingToPath('/shelf?status=all', shelfAll, pending);
  assert.equal(projAll.find((b) => b.id === created.id)?.active_loan?.borrower, 'Lúcia');

  const projLent = applyPendingToPath('/shelf?status=lent', shelfLent, pending);
  assert.equal(projLent.find((b) => b.id === created.id)?.active_loan?.borrower, 'Lúcia');

  const projLentQuery = applyPendingToPath('/shelf?status=lent&q=l%C3%BAcia', shelfLent, pending);
  assert.equal(projLentQuery.find((b) => b.id === created.id)?.active_loan?.borrower, 'Lúcia');

  // Revalidação pós-empréstimo cobre livro, Estante e Coleções, e demoteAll permite que cache SW novo vença memória antiga.
  const affected = loanAffectedPaths(created.id);
  assert.ok(affected.includes('/shelf?status=all'));
  assert.ok(affected.includes('/shelf?status=lent'));
  assert.ok(affected.includes('/collections'));
  assert.ok(affected.includes(`/books/${encodeURIComponent(created.id)}`));

  const mem = createMemoryCache();
  mem.receive('/shelf?status=all', [{ id: created.id, active_loan: null }], { fromCache: false });
  mem.demoteAll();
  const fromUpdatedSw = mem.receive('/shelf?status=all', [{ id: created.id, active_loan: { id: 1, borrower: 'Lúcia' } }], { fromCache: true });
  assert.equal(fromUpdatedSw[0].active_loan.borrower, 'Lúcia');
});

test('registrar leitura offline projeta em todas as telas, sobrevive a recarregamento e drena em ordem', async () => {
  const year = new Date().getFullYear();
  const finishDay = `${year}-11-15`;
  const finishMonth = `${year}-11`;
  const book = await createBook('Leitura Concluída Offline', { pages: 320 });
  const col = (await apiJson('POST', '/collections', { title: 'Saga Offline', items: [{ book_id: book.id }] })).json;
  await apiJson('PUT', `/books/${book.id}/shelf`, { status: 'reading', on_day: `${year}-11-01` });
  await apiJson('POST', `/books/${book.id}/progress`, { page: 120, on_day: `${year}-11-10` });

  const initialHome = (await apiJson('GET', '/home')).json;
  const initialBook = (await apiJson('GET', `/books/${book.id}`)).json;
  const initialShelfAll = (await apiJson('GET', '/shelf?status=all')).json;
  const initialDiary = (await apiJson('GET', '/diary')).json;
  const initialDiaryYear = (await apiJson('GET', `/diary?year=${year}`)).json;
  const initialCalendar = (await apiJson('GET', `/diary/calendar?month=${finishMonth}`)).json;
  const initialCol = (await apiJson('GET', `/collections/${col.id}`)).json;
  const initialProfile = (await apiJson('GET', '/profile')).json;

  const store = createMemoryStore();
  const offlineEngine = createSyncEngine({
    store,
    transport: async () => { throw new TypeError('Failed to fetch'); },
  });
  await offlineEngine.init();

  await offlineEngine.enqueue({
    kind: 'progress',
    book: initialBook.book,
    payload: { page: 300, on_day: `${year}-11-14` },
    expected: { status: 'reading', current_page: 120 },
    waitMs: 0,
  });

  const afterProg = applyPendingToPath(`/books/${book.id}`, initialBook, offlineEngine.getState().items).book;
  await offlineEngine.enqueue({
    kind: 'log',
    book: afterProg,
    payload: {
      rating: 9,
      finished_on: finishDay,
      started_on: `${year}-11-01`,
      review: '  Excelente final.  ',
      spoilers: false,
      reread: false,
      format: 'paper',
    },
    meta: { had_log: false },
    waitMs: 0,
  });

  // Recarrega offline sobre o mesmo store.
  const reloaded = createSyncEngine({
    store,
    transport: async () => { throw new TypeError('Failed to fetch'); },
  });
  const state = await reloaded.init();
  assert.equal(state.pendingCount, 2);

  const items = state.items;
  const home = applyPendingToPath('/home', initialHome, items);
  assert.equal(home.reading.some((b) => b.id === book.id), false);
  assert.equal(home.recent[0].book.id, book.id);
  assert.equal(home.recent[0].pending, true);
  assert.equal(home.goal.done, initialHome.goal.done + 1);

  const bookView = applyPendingToPath(`/books/${book.id}`, initialBook, items);
  assert.equal(bookView.book.status, 'read');
  assert.equal(bookView.book.current_page, null);
  assert.equal(bookView.book.rating, 9);
  assert.deepEqual(bookView.progress, []);
  assert.equal(bookView.logs.length, 1);
  assert.equal(bookView.logs[0].pending, true);
  assert.equal(bookView.logs[0].review, 'Excelente final.');
  assert.equal(bookView.collections[0].read, 1);

  const shelfAll = applyPendingToPath('/shelf?status=all', initialShelfAll, items);
  assert.equal(shelfAll.find((b) => b.id === book.id)?.status, 'read');
  assert.equal(shelfAll.find((b) => b.id === book.id)?.rating, 9);

  const diaryAll = applyPendingToPath('/diary', initialDiary, items);
  assert.ok(diaryAll.years.includes(year));
  const pendingFinish = diaryAll.entries.find((e) => e.book.id === book.id && e.entry_type !== 'progress');
  const pendingProg = diaryAll.entries.find((e) => e.book.id === book.id && e.entry_type === 'progress' && e.on_day === `${year}-11-14`);
  assert.ok(pendingFinish);
  assert.equal(pendingFinish.pending, true);
  assert.ok(pendingProg);
  assert.equal(pendingProg.page, 300);
  assert.equal(pendingProg.pages_read, 180);
  assert.equal(pendingProg.pending, true);

  const diaryYear = applyPendingToPath(`/diary?year=${year}`, initialDiaryYear, items);
  assert.ok(diaryYear.entries.some((e) => e.book.id === book.id && e.entry_type !== 'progress' && e.finished_on === finishDay));
  assert.ok(diaryYear.entries.some((e) => e.book.id === book.id && e.entry_type === 'progress' && e.on_day === `${year}-11-14`));

  const cal = applyPendingToPath(`/diary/calendar?month=${finishMonth}`, initialCalendar, items);
  assert.ok(cal.finishes.some((f) => f.book.id === book.id && f.finished_on === finishDay));

  const colView = applyPendingToPath(`/collections/${col.id}`, initialCol, items);
  assert.equal(colView.read, 1);
  assert.equal(colView.reading, 0);

  const profileView = applyPendingToPath('/profile', initialProfile, items);
  assert.equal(profileView.counts.books, initialProfile.counts.books + 1);
  assert.equal(profileView.counts.reading, initialProfile.counts.reading - 1);
  assert.equal(profileView.counts.pages, initialProfile.counts.pages + 320);
  assert.equal(profileView.goal.done, initialProfile.goal.done + 1);

  // Drena online usando createMemoryCache e garante ausência de duplicação.
  const cache = createMemoryCache();
  cache.receive('/home', initialHome, { fromCache: true });
  cache.receive(`/books/${book.id}`, initialBook, { fromCache: true });
  cache.receive('/diary', initialDiary, { fromCache: true });
  cache.receive(`/diary/calendar?month=${finishMonth}`, initialCalendar, { fromCache: true });
  cache.receive(`/collections/${col.id}`, initialCol, { fromCache: true });
  cache.receive('/profile', initialProfile, { fromCache: true });

  const onlineEngine = createSyncEngine({
    store,
    transport: makeLiveTransport(),
    onItemConfirmed: (item, result) => { cache.patchConfirmed(item, result); },
  });
  await onlineEngine.init();
  const drained = await onlineEngine.flush({ reason: 'online' });
  assert.equal(drained.pendingCount, 0);

  assert.equal(cache.get(`/books/${book.id}`).book.status, 'read');
  assert.equal(cache.get(`/books/${book.id}`).logs.length, 1);
  assert.equal(cache.get(`/books/${book.id}`).logs[0].pending, undefined);
  assert.equal(cache.get('/diary').entries.filter((e) => e.book.id === book.id && e.entry_type !== 'progress').length, 1);
  assert.equal(cache.get('/diary').entries.filter((e) => e.book.id === book.id && e.entry_type === 'progress').length, 2);
  assert.equal(cache.get(`/diary/calendar?month=${finishMonth}`).finishes.filter((f) => f.book.id === book.id).length, 1);
  assert.equal(cache.get(`/diary/calendar?month=${finishMonth}`).progress.filter((p) => p.book.id === book.id).length, 2);
  assert.equal(cache.get(`/collections/${col.id}`).read, 1);
  assert.equal(cache.get('/profile').counts.books, initialProfile.counts.books + 1);

  // Mesmo se applyPendingToPath rodar com a operação já confirmada, confirmed_op_id evita duplicata.
  const confirmedLogOp = items[1];
  const dedupedBook = applyPendingToPath(`/books/${book.id}`, cache.get(`/books/${book.id}`), [confirmedLogOp]);
  assert.equal(dedupedBook.logs.length, 1);
  const dedupedHome = applyPendingToPath('/home', cache.get('/home'), [confirmedLogOp]);
  assert.equal(dedupedHome.goal.done, initialHome.goal.done + 1);

  const liveBook = (await apiJson('GET', `/books/${book.id}`)).json;
  assert.equal(liveBook.book.status, 'read');
  assert.equal(liveBook.logs.length, 1);
  assert.equal(liveBook.logs[0].review, 'Excelente final.');
  assert.ok(affectedPathsForOp(confirmedLogOp).includes(`/diary?year=${year}`));
  assert.ok(affectedPathsForOp(confirmedLogOp).includes(`/diary/calendar?month=${finishMonth}`));
});

test('confirmação perdida com duração não dobra no Diário/Calendário nem sobrescreve avanço mais novo de outro aparelho', async () => {
  const book = await createBook('Sessão Perdida', { pages: 300 });
  const day = '2026-08-14';
  const month = '2026-08';
  const opId = 'lost-timer-op-1';

  // Servidor gravou a sessão cronometrada de 1800s (pág. 50), mas a resposta se perdeu.
  const firstRes = (await apiJson('POST', `/books/${book.id}/progress`, {
    op_id: opId,
    page: 50,
    on_day: day,
    start_page: 20,
    duration_seconds: 1800,
  })).json;
  assert.ok(Number.isInteger(firstRes.progress_id));

  // Cliente recarregou /diary e /diary/calendar do servidor enquanto a op ainda está na fila.
  const serverDiary = (await apiJson('GET', '/diary?year=2026')).json;
  const serverCal = (await apiJson('GET', `/diary/calendar?month=${month}`)).json;
  const serverRow = serverDiary.entries.find((e) => e.id === `progress:${book.id}:${day}`);
  assert.ok(serverRow.confirmed_op_ids.includes(opId));
  assert.equal(serverRow.duration_seconds, 1800);

  const queuedOp = {
    kind: 'progress',
    op_id: opId,
    book_id: book.id,
    book_snapshot: { ...book, status: 'reading', current_page: 20 },
    payload: { page: 50, on_day: day, start_page: 20, duration_seconds: 1800 },
  };

  // Enquanto pendente na fila: não dobra 1800 -> 3600 nem marca pending na Lista ou Calendário.
  const projDiary = applyPendingToPath('/diary?year=2026', serverDiary, [queuedOp]);
  const projDiaryRow = projDiary.entries.find((e) => e.id === `progress:${book.id}:${day}`);
  assert.equal(projDiaryRow.duration_seconds, 1800);
  assert.equal(projDiaryRow.pending, undefined);

  const projCal = applyPendingToPath(`/diary/calendar?month=${month}`, serverCal, [queuedOp]);
  const projCalRow = projCal.progress.find((e) => e.id === `progress:${book.id}:${day}`);
  assert.equal(projCalRow.duration_seconds, 1800);
  assert.equal(projCalRow.pending, undefined);

  // Ao reenviar (replay idempotente): patchDataWithConfirmed também não dobra a duração.
  const replayed = (await apiJson('POST', `/books/${book.id}/progress`, {
    op_id: opId,
    page: 50,
    on_day: day,
    start_page: 20,
    duration_seconds: 1800,
  })).json;
  const confDiary = patchDataWithConfirmed('/diary?year=2026', serverDiary, queuedOp, replayed);
  assert.equal(confDiary.entries.find((e) => e.id === `progress:${book.id}:${day}`).duration_seconds, 1800);
  const confCal = patchDataWithConfirmed(`/diary/calendar?month=${month}`, serverCal, queuedOp, replayed);
  assert.equal(confCal.progress.find((e) => e.id === `progress:${book.id}:${day}`).duration_seconds, 1800);

  // Outro aparelho anotou pág. 90 depois; reenvio da op antiga (pág. 50) não regride pág. 90 nem dobra duração,
  // mesmo se confirmed_op_ids já tiver sido podado de sync_ops (guarda por progress_id).
  await apiJson('POST', `/books/${book.id}/progress`, { page: 90, on_day: day });
  const newerDiary = (await apiJson('GET', '/diary?year=2026')).json;
  const newerCal = (await apiJson('GET', `/diary/calendar?month=${month}`)).json;
  const prunedDiary = {
    ...newerDiary,
    entries: newerDiary.entries.map((e) => (e.id === `progress:${book.id}:${day}` ? { ...e, confirmed_op_ids: undefined } : e)),
  };
  const prunedCal = {
    ...newerCal,
    progress: newerCal.progress.map((e) => (e.id === `progress:${book.id}:${day}` ? { ...e, confirmed_op_ids: undefined } : e)),
  };
  const afterReplayDiary = patchDataWithConfirmed('/diary?year=2026', prunedDiary, queuedOp, replayed);
  const afterReplayDiaryRow = afterReplayDiary.entries.find((e) => e.id === `progress:${book.id}:${day}`);
  assert.equal(afterReplayDiaryRow.page, 90);
  assert.equal(afterReplayDiaryRow.duration_seconds, 1800);

  const afterReplayCal = patchDataWithConfirmed(`/diary/calendar?month=${month}`, prunedCal, queuedOp, replayed);
  const afterReplayCalRow = afterReplayCal.progress.find((e) => e.id === `progress:${book.id}:${day}`);
  assert.equal(afterReplayCalRow.page, 90);
  assert.equal(afterReplayCalRow.duration_seconds, 1800);
});

test('editar e apagar registros do diário offline trata encadeamento, conflito 409 e resposta perdida', async () => {
  const year = new Date().getFullYear();
  const book = await createBook('Diário Edição Offline', { pages: 210 });
  const log = (await apiJson('POST', `/books/${book.id}/logs`, {
    rating: 6,
    finished_on: `${year}-05-10`,
    review: 'Primeira impressão',
    format: 'ebook',
  })).json;

  const initialBook = (await apiJson('GET', `/books/${book.id}`)).json;
  const initialDiary = (await apiJson('GET', '/diary')).json;
  const initialHome = (await apiJson('GET', '/home')).json;
  const initialProfile = (await apiJson('GET', '/profile')).json;

  const store = createMemoryStore();
  const { engine, setOnline, setDropOnce } = await makeControlledEngine(store);

  // Duas edições encadeadas offline no mesmo log (com espaços extras na resenha).
  await engine.enqueue({
    kind: 'update_log',
    book: initialBook.book,
    targetId: log.id,
    payload: { rating: 8, finished_on: `${year}-05-12`, started_on: null, review: '  Melhor na releitura  ', spoilers: false, reread: false, format: 'ebook' },
    expected: { rating: 6, finished_on: `${year}-05-10`, started_on: null, review: 'Primeira impressão', spoilers: false, reread: false, format: 'ebook' },
    meta: { prev_finished_on: `${year}-05-10`, prev_rating: 6, is_latest_rated: true },
    waitMs: 0,
  });

  const afterFirst = applyPendingToPath(`/books/${book.id}`, initialBook, engine.getState().items);
  assert.equal(afterFirst.logs[0].rating, 8);
  assert.equal(afterFirst.logs[0].review, 'Melhor na releitura');

  await engine.enqueue({
    kind: 'update_log',
    book: afterFirst.book,
    targetId: log.id,
    payload: { rating: 10, finished_on: `${year}-06-01`, started_on: null, review: 'Obra-prima', spoilers: true, reread: false, format: 'ebook' },
    expected: {
      rating: afterFirst.logs[0].rating,
      finished_on: afterFirst.logs[0].finished_on,
      started_on: afterFirst.logs[0].started_on,
      review: afterFirst.logs[0].review,
      spoilers: afterFirst.logs[0].spoilers,
      reread: afterFirst.logs[0].reread,
      format: afterFirst.logs[0].format,
    },
    meta: { prev_finished_on: `${year}-05-12`, prev_rating: 8, is_latest_rated: true },
    waitMs: 0,
  });

  setOnline(true);
  await engine.flush({ reason: 'online' });
  assert.equal(engine.getState().pendingCount, 0);
  let liveBook = (await apiJson('GET', `/books/${book.id}`)).json;
  assert.equal(liveBook.logs[0].rating, 10);
  assert.equal(liveBook.logs[0].finished_on, `${year}-06-01`);
  assert.equal(liveBook.logs[0].review, 'Obra-prima');
  assert.equal(liveBook.logs[0].spoilers, true);

  // Conflito 409 em update_log quando outro aparelho editou o mesmo registro.
  await apiJson('PATCH', `/logs/${log.id}`, { rating: 7, finished_on: `${year}-06-01`, review: 'Editado no Mac' });
  const conflict = await engine.enqueue({
    kind: 'update_log',
    book: liveBook.book,
    targetId: log.id,
    payload: { rating: 9, finished_on: `${year}-06-02`, started_on: null, review: 'Editado no iPhone', spoilers: false, reread: false, format: 'ebook' },
    expected: { rating: 10, finished_on: `${year}-06-01`, started_on: null, review: 'Obra-prima', spoilers: true, reread: false, format: 'ebook' },
    meta: { prev_finished_on: `${year}-06-01`, prev_rating: 10, is_latest_rated: true },
    waitMs: 500,
  });
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.error.current.rating, 7);
  await engine.retryItem(engine.getState().blockedItem.seq, { force: true });
  assert.equal(engine.getState().pendingCount, 0);
  liveBook = (await apiJson('GET', `/books/${book.id}`)).json;
  assert.equal(liveBook.logs[0].rating, 9);

  // Exclusão offline do único log + resposta perdida pós-commit reenvia sem 404.
  setOnline(false);
  await engine.enqueue({
    kind: 'delete_log',
    book: liveBook.book,
    targetId: log.id,
    meta: { finished_on: `${year}-06-02`, rating: 9, remaining_logs: 0 },
    waitMs: 0,
  });

  const pendingBook = applyPendingToPath(`/books/${book.id}`, liveBook, engine.getState().items);
  assert.equal(pendingBook.logs.length, 0);
  assert.equal(pendingBook.book.status, null);
  assert.equal(pendingBook.book.rating, null);

  const pendingDiary = applyPendingToPath('/diary', initialDiary, engine.getState().items);
  assert.equal(pendingDiary.entries.some((e) => e.id === log.id), false);

  const pendingHome = applyPendingToPath('/home', initialHome, engine.getState().items);
  assert.equal(pendingHome.goal.done, initialHome.goal.done - 1);

  const pendingProfile = applyPendingToPath('/profile', initialProfile, engine.getState().items);
  assert.equal(pendingProfile.counts.books, initialProfile.counts.books - 1);
  assert.equal(pendingProfile.counts.pages, initialProfile.counts.pages - 210);

  // Aguarda a tentativa disparada no enqueue (ainda offline) terminar antes de religar a rede.
  await engine.flush({ reason: 'offline-drain' });
  assert.equal(engine.getState().pendingCount, 1);

  setOnline(true);
  setDropOnce(true);
  await engine.flush({ reason: 'online' });
  // 1ª tentativa gravou no servidor mas a resposta caiu: item segue na fila.
  assert.equal(engine.getState().pendingCount, 1);
  assert.equal(engine.getState().blockedItem, null);

  // 2ª tentativa reenvia DELETE com o mesmo op_id e recebe 200 sem 404.
  await engine.flush({ reason: 'retry' });
  assert.equal(engine.getState().pendingCount, 0);
  liveBook = (await apiJson('GET', `/books/${book.id}`)).json;
  assert.equal(liveBook.logs.length, 0);
  assert.equal(liveBook.book.status, null);
});

test('apagar trecho offline projeta remoção imediata e sincroniza com idempotência', async () => {
  const book = await createBook('Trecho Apagado Offline');
  const quote = (await apiJson('POST', `/books/${book.id}/quotes`, { text: 'Frase que será apagada.', page: 33 })).json;

  const initialBook = (await apiJson('GET', `/books/${book.id}`)).json;
  const initialQuotes = (await apiJson('GET', '/quotes')).json;
  const initialProfile = (await apiJson('GET', '/profile')).json;

  const store = createMemoryStore();
  const { engine, setOnline } = await makeControlledEngine(store, { dropOnce: true });

  await engine.enqueue({
    kind: 'delete_quote',
    book: initialBook.book,
    targetId: quote.id,
    meta: { text: quote.text, page: quote.page },
    waitMs: 0,
  });

  assert.equal(applyPendingToPath(`/books/${book.id}`, initialBook, engine.getState().items).quotes.length, 0);
  assert.equal(applyPendingToPath('/quotes', initialQuotes, engine.getState().items).some((q) => q.id === quote.id), false);
  assert.equal(applyPendingToPath('/profile', initialProfile, engine.getState().items).counts.quotes, initialProfile.counts.quotes - 1);

  await engine.flush({ reason: 'offline-drain' });
  assert.equal(engine.getState().pendingCount, 1);

  setOnline(true);
  await engine.flush({ reason: 'online' });
  assert.equal(engine.getState().pendingCount, 1);

  await engine.flush({ reason: 'retry' });
  assert.equal(engine.getState().pendingCount, 0);
  assert.equal((await apiJson('GET', `/books/${book.id}`)).json.quotes.length, 0);
});

test('createMemoryCache rebaixa rotas de outras abas para não preferir cópia antiga sobre o cache do SW', async () => {
  const book = await createBook('Livro Duas Abas Cache', { pages: 300 });
  await apiJson('PUT', `/books/${book.id}/shelf`, { status: 'reading', on_day: '2026-12-01' });
  await apiJson('POST', `/books/${book.id}/progress`, { page: 10, on_day: '2026-12-01' });
  const path = `/books/${book.id}`;
  const v10 = (await apiJson('GET', path)).json;

  await apiJson('POST', `/books/${book.id}/progress`, { page: 40, on_day: '2026-12-02' });
  const v40 = (await apiJson('GET', path)).json;

  // Aba B havia visitado o livro quando estava na pág. 10 (fromCache: false).
  const tabBMemory = createMemoryCache();
  tabBMemory.receive(path, v10, { fromCache: false });

  // Sem demoteAll, uma resposta vinda do SW (fromCache: true) seria descartada.
  assert.equal(tabBMemory.receive(path, v40, { fromCache: true }).book.current_page, 10);

  // Ao receber aviso de outra aba, demoteAll rebaixa entradas em memória sem apagar o render imediato.
  tabBMemory.demoteAll();
  assert.equal(tabBMemory.get(path).book.current_page, 10);
  assert.equal(tabBMemory.receive(path, v40, { fromCache: true }).book.current_page, 40);

  // Já na aba que confirmou a própria operação (pág. 60), patchConfirmed protege contra resposta velha do SW.
  const op = { kind: 'progress', op_id: 'op-local-60', book_id: book.id, payload: { page: 60, on_day: '2026-12-03' } };
  tabBMemory.patchConfirmed(op, { ...v40.book, current_page: 60 });
  assert.equal(tabBMemory.get(path).book.current_page, 60);
  assert.equal(tabBMemory.receive(path, v40, { fromCache: true }).book.current_page, 60);
});

test('refinamentos de projeção de diário, batching síncrono e DELETE já apagado em outro aparelho', async () => {
  // 1) Editar log antigo com mesma nota não sobrescreve book.rating; mover data mais recente usa other_last_finished e fallback_rating.
  const book = { id: 'b_multi', title: 'Releitura', status: 'read', rating: 8, last_finished: '2026-10-01', pages: 200 };
  const editOlderSameRating = {
    kind: 'update_log',
    op_id: 'op-old-rating',
    book_id: book.id,
    target_id: 1,
    book_snapshot: book,
    payload: { rating: 4, finished_on: '2025-02-01' },
    meta: { prev_rating: 8, prev_finished_on: '2025-02-01', is_latest_rated: false, was_latest_rated: false, fallback_rating: 8, other_last_finished: '2026-10-01' },
  };
  const shelfAfterOlder = applyPendingToPath('/shelf?status=all', [book], [editOlderSameRating]);
  assert.equal(shelfAfterOlder[0].rating, 8);
  assert.equal(shelfAfterOlder[0].last_finished, '2026-10-01');

  const moveLatestEarlier = {
    kind: 'update_log',
    op_id: 'op-move-latest',
    book_id: book.id,
    target_id: 2,
    book_snapshot: book,
    payload: { rating: 10, finished_on: '2024-01-01' },
    meta: { prev_rating: 8, prev_finished_on: '2026-10-01', is_latest_rated: false, was_latest_rated: true, fallback_rating: 7, other_last_finished: '2025-02-01' },
  };
  const shelfAfterMove = applyPendingToPath('/shelf?status=all', [book], [moveLatestEarlier]);
  assert.equal(shelfAfterMove[0].rating, 7);
  assert.equal(shelfAfterMove[0].last_finished, '2025-02-01');

  // 2) Apagar último log de livro em releitura (status = reading) preserva reading em applyOpsToProfile.
  const rereadBook = { id: 'b_reread', title: 'Reler', status: 'reading', pages: 150 };
  const profileBase = { counts: { books: 3, want: 0, reading: 1, quotes: 0, pages: 500 }, goal: { year: 2026, done: 1 }, favorites: [null, null, null, null] };
  const delRereadLog = { kind: 'delete_log', op_id: 'op-del-reread', book_id: rereadBook.id, target_id: 9, book_snapshot: rereadBook, meta: { finished_on: '2026-03-01', remaining_logs: 0 } };
  const stopReread = { kind: 'shelf', op_id: 'op-stop-reread', book_id: rereadBook.id, book_snapshot: rereadBook, payload: { status: 'want' }, expected: { status: 'reading', current_page: null } };
  const projectedProfile = applyPendingToPath('/profile', profileBase, [delRereadLog, stopReread]);
  assert.equal(projectedProfile.counts.books, 2);
  assert.equal(projectedProfile.counts.reading, 0);
  assert.equal(projectedProfile.counts.want, 1);

  // 3) Apagar último registro de um ano remove o ano de diary.years.
  const diary = { years: [2026, 2025], entries: [{ id: 9, finished_on: '2026-03-01', book: rereadBook }, { id: 8, finished_on: '2025-06-01', book }] };
  const diaryAfterDel = applyPendingToPath('/diary', diary, [delRereadLog]);
  assert.deepEqual(diaryAfterDel.years, [2025]);

  // 4) onItemConfirmed síncrono e notify() executam no mesmo turno síncrono (sem microtask intermediária).
  const liveBook = await createBook('Livro Batch Síncrono');
  const log = (await apiJson('POST', `/books/${liveBook.id}/logs`, { rating: 8, finished_on: '2026-07-01' })).json;
  // Outro aparelho já apagou o registro antes de o cliente sincronizar.
  await apiJson('DELETE', `/logs/${log.id}`);

  const events = [];
  const engine = createSyncEngine({
    store: createMemoryStore(),
    transport: makeLiveTransport(),
    onItemConfirmed: () => {
      events.push('confirmed');
      queueMicrotask(() => events.push('microtask'));
    },
  });
  await engine.init();
  engine.subscribe((s) => {
    if (events.includes('confirmed') && !events.includes('notify')) events.push(`notify:${s.pendingCount}`);
  });

  const delRes = await engine.enqueue({
    kind: 'delete_log',
    book: { ...liveBook, status: 'read' },
    targetId: log.id,
    meta: { finished_on: '2026-07-01', remaining_logs: 0 },
    waitMs: 500,
  });
  assert.equal(delRes.status, 'synced');
  assert.equal(delRes.result.already_deleted, true);
  assert.equal(engine.getState().pendingCount, 0);
  assert.deepEqual(events.slice(0, 3), ['confirmed', 'notify:0', 'microtask']);
});

test('conflito 409 em um livro isola apenas aquela entidade e drena outro livro contra o servidor real', async () => {
  const bookA = await createBook('Livro Conflito Isolado A', { pages: 300 });
  const bookB = await createBook('Livro Livre B', { pages: 200 });
  await apiJson('PUT', `/books/${bookA.id}/shelf`, { status: 'reading', on_day: '2026-11-20' });
  await apiJson('POST', `/books/${bookA.id}/progress`, { page: 20, on_day: '2026-11-20' });
  const staleA = (await apiJson('GET', `/books/${bookA.id}`)).json.book;

  // Outro aparelho avança o Livro A para a página 60.
  await apiJson('POST', `/books/${bookA.id}/progress`, { page: 60, on_day: '2026-11-21' });

  const store = createMemoryStore();
  const { engine, setOnline } = await makeControlledEngine(store);

  await engine.enqueue({
    kind: 'progress',
    book: staleA,
    payload: { page: 35, on_day: '2026-11-22' },
    expected: { status: 'reading', current_page: 20 },
    waitMs: 0,
  });
  await engine.enqueue({
    kind: 'progress',
    book: bookB,
    payload: { page: 45, on_day: '2026-11-22' },
    expected: { status: null, current_page: null },
    waitMs: 0,
  });

  setOnline(true);
  await engine.flush({ reason: 'online' });

  const state = engine.getState();
  assert.equal(state.pendingCount, 1);
  assert.equal(state.blockedItem?.book_id, bookA.id);
  assert.equal((await apiJson('GET', `/books/${bookA.id}`)).json.book.current_page, 60);
  assert.equal((await apiJson('GET', `/books/${bookB.id}`)).json.book.current_page, 45);
});

test('projeção offline exibe progresso pendente em releitura iniciada no mesmo dia da conclusão', () => {
  const day = '2026-12-20';
  const bookRead = {
    id: 'b-same-day',
    title: 'Releitura Offline',
    status: 'read',
    current_page: null,
    started_on: null,
    last_finished: day,
    pages: 200,
  };
  const basePage = { book: bookRead, progress: [], logs: [{ id: 1, finished_on: day }], quotes: [] };

  // 1) Volta para Lendo e registra página 12 no mesmo dia offline.
  const ops = [
    { kind: 'shelf', op_id: 'op-reread', book_id: bookRead.id, payload: { status: 'reading', on_day: day } },
    { kind: 'progress', op_id: 'op-p12', book_id: bookRead.id, payload: { page: 12, on_day: day } },
  ];
  const projected = applyPendingToPath(`/books/${bookRead.id}`, basePage, ops);
  assert.equal(projected.book.status, 'reading');
  assert.equal(projected.book.started_on, day);
  assert.equal(projected.book.current_page, 12);
  assert.equal(projected.progress.length, 1);
  assert.equal(projected.progress[0].id, 'pending:op-p12');
  assert.equal(projected.progress[0].page, 12);

  // 2) Já em releitura iniciada no mesmo dia: nova página 25 também aparece.
  const rereadingPage = {
    book: { ...bookRead, status: 'reading', started_on: day, current_page: 12 },
    progress: [{ id: 10, page: 12, on_day: day }],
    logs: [{ id: 1, finished_on: day }],
    quotes: [],
  };
  const nextOp = { kind: 'progress', op_id: 'op-p25', book_id: bookRead.id, payload: { page: 25, on_day: day } };
  const projected2 = applyPendingToPath(`/books/${bookRead.id}`, rereadingPage, [nextOp]);
  assert.deepEqual(projected2.progress.map((p) => p.page), [25, 12]);

  // 3) Encerrar cronômetro de livro já lido não adiciona linha pendente no histórico.
  const timerOnRead = {
    kind: 'progress',
    op_id: 'op-timer-read',
    book_id: bookRead.id,
    payload: { page: 200, on_day: '2026-12-21', start_page: 180, duration_seconds: 600 },
  };
  const projectedRead = applyPendingToPath(`/books/${bookRead.id}`, basePage, [timerOnRead]);
  assert.equal(projectedRead.book.status, 'read');
  assert.deepEqual(projectedRead.progress, []);
});

test('confirmação perdida de POST /progress não duplica linha no GET, mas dois registros iguais com op_id distintos aparecem ambos', async () => {
  const book = await createBook('Progresso Resposta Perdida', { pages: 300 });
  const { engine } = await makeControlledEngine(createMemoryStore(), { online: true, dropOnce: true });

  const r1 = await engine.enqueue({
    kind: 'progress',
    book,
    payload: { page: 50, on_day: '2026-12-05' },
    expected: { status: null, current_page: null },
    waitMs: 500,
  });
  assert.equal(r1.status, 'queued');
  const pendingOp1 = engine.getState().items[0];
  assert.ok(pendingOp1);

  // Servidor já gravou o progresso, mas o cliente ainda tem o op na fila.
  const serverPage = (await apiJson('GET', `/books/${book.id}`)).json;
  assert.equal(serverPage.progress.length, 1);
  assert.equal(serverPage.progress[0].confirmed_op_id, pendingOp1.op_id);

  // Projeção sobre o GET do servidor deduplica por confirmed_op_id e não duplica a linha.
  const projected = applyPendingToPath(`/books/${book.id}`, serverPage, [pendingOp1]);
  assert.equal(projected.progress.length, 1);
  assert.equal(projected.progress[0].id, serverPage.progress[0].id);

  // Um segundo registro legítimo com mesma página e dia, mas op_id distinto, continua visível como pendente.
  const secondOp = {
    kind: 'progress',
    op_id: 'op-second-same-page',
    book_id: book.id,
    payload: { page: 50, on_day: '2026-12-05' },
  };
  const projectedTwo = applyPendingToPath(`/books/${book.id}`, serverPage, [pendingOp1, secondOp]);
  assert.equal(projectedTwo.progress.length, 2);
  assert.equal(projectedTwo.progress.some((p) => p.id === 'pending:op-second-same-page'), true);
  assert.equal(projectedTwo.progress.some((p) => p.id === serverPage.progress[0].id), true);

  // Ao drenar de volta, a op1 confirma de forma idempotente sem duplicar no banco.
  await engine.flush({ reason: 'retry' });
  assert.equal(engine.getState().pendingCount, 0);
  assert.equal((await apiJson('GET', `/books/${book.id}`)).json.progress.length, 1);
});

test('delete_log com remaining_logs > 0 usa fallback_rating e other_last_finished e update_log em registro apagado sinaliza log_deleted sem descartar em silêncio', async () => {
  // 1) Projeção de delete_log com outros registros remanescentes usa fallback_rating e other_last_finished.
  const book = { id: 'b-del-fallback', title: 'Releitura', status: 'read', rating: 10, last_finished: '2026-11-10', pages: 200 };
  const delWithFallback = {
    kind: 'delete_log',
    op_id: 'op-del-fb',
    book_id: book.id,
    target_id: 2,
    book_snapshot: book,
    meta: {
      finished_on: '2026-11-10',
      rating: 10,
      remaining_logs: 1,
      fallback_rating: 6,
      other_last_finished: '2025-04-01',
    },
  };
  const shelfUpdated = applyPendingToPath('/shelf?status=all', [book], [delWithFallback]);
  assert.equal(shelfUpdated[0].status, 'read');
  assert.equal(shelfUpdated[0].rating, 6);
  assert.equal(shelfUpdated[0].last_finished, '2025-04-01');

  const profileBase = { counts: { books: 1, want: 0, reading: 0, quotes: 0, pages: 400 }, favorites: [book, null, null, null] };
  const profileUpdated = applyPendingToPath('/profile', profileBase, [delWithFallback]);
  assert.equal(profileUpdated.favorites[0].rating, 6);
  assert.equal(profileUpdated.favorites[0].last_finished, '2025-04-01');

  // Projeção offline de favoritos automáticos promove livros com nota maior, reordena e remove ao limpar nota.
  const highBook = { id: 'b-high', title: 'Obra Máxima', authors: ['Autora'], pages: 320, status: 'want', rating: null, last_finished: null };
  const logHigh = {
    kind: 'log',
    op_id: 'op-log-high',
    book_id: highBook.id,
    book_snapshot: highBook,
    payload: { rating: 10, finished_on: '2026-12-01' },
  };
  const promoted = applyPendingToPath('/profile', profileUpdated, [logHigh]);
  assert.deepEqual(promoted.favorites.map((b) => [b.id, b.rating]), [
    [highBook.id, 10],
    [book.id, 6],
  ]);

  const clearHighRating = {
    kind: 'update_log',
    op_id: 'op-clear-high',
    book_id: highBook.id,
    target_id: 99,
    book_snapshot: { ...highBook, status: 'read', rating: 10, last_finished: '2026-12-01' },
    payload: { rating: null, finished_on: '2026-12-01' },
    meta: { is_latest_rated: true, fallback_rating: null, prev_rating: 10, prev_finished_on: '2026-12-01', other_last_finished: null },
  };
  const demoted = applyPendingToPath('/profile', promoted, [clearHighRating]);
  assert.deepEqual(demoted.favorites.map((b) => b.id), [book.id]);

  // Operação antiga sem fallback_rating/other_last_finished mantém o comportamento anterior.
  const delLegacy = {
    kind: 'delete_log',
    op_id: 'op-del-legacy',
    book_id: book.id,
    target_id: 2,
    book_snapshot: book,
    meta: { finished_on: '2026-11-10', rating: 10, remaining_logs: 1 },
  };
  const shelfLegacy = applyPendingToPath('/shelf?status=all', [book], [delLegacy]);
  assert.equal(shelfLegacy[0].rating, 10);
  assert.equal(shelfLegacy[0].last_finished, '2026-11-10');

  // 2) PATCH em registro apagado em outro aparelho marca error com code 'log_deleted' e destrava o livro só após descarte explícito.
  const liveBook = await createBook('Log Apagado Outro Aparelho', { pages: 180 });
  const otherBook = await createBook('Outro Livro Livre', { pages: 150 });
  const log = (await apiJson('POST', `/books/${liveBook.id}/logs`, { rating: 8, finished_on: '2026-08-01', review: 'Original' })).json;
  await apiJson('DELETE', `/logs/${log.id}`);

  const store = createMemoryStore();
  const { engine, setOnline } = await makeControlledEngine(store);

  await engine.enqueue({
    kind: 'update_log',
    book: { ...liveBook, status: 'read' },
    targetId: log.id,
    payload: { rating: 10, finished_on: '2026-08-02', review: 'Resenha longa escrita offline' },
    expected: { rating: 8, finished_on: '2026-08-01', review: 'Original' },
    waitMs: 0,
  });
  await engine.enqueue({
    kind: 'quote',
    book: { ...liveBook, status: 'read' },
    payload: { text: 'Trecho atrás do update_log', page: 15 },
    waitMs: 0,
  });
  await engine.enqueue({
    kind: 'quote',
    book: otherBook,
    payload: { text: 'Trecho de outro livro deve drenar', page: 5 },
    waitMs: 0,
  });

  setOnline(true);
  await engine.flush({ reason: 'online' });

  // Não descarta a edição em silêncio: marca error com code 'log_deleted' e drena o outro livro.
  const blocked = engine.getState();
  assert.equal(blocked.pendingCount, 2);
  assert.equal(blocked.blockedItem?.kind, 'update_log');
  assert.equal(blocked.blockedItem?.state, 'error');
  assert.equal(blocked.blockedItem?.error?.status, 404);
  assert.equal(blocked.blockedItem?.error?.code, 'log_deleted');
  assert.equal((await apiJson('GET', `/books/${otherBook.id}`)).json.quotes.length, 1);
  assert.equal((await apiJson('GET', `/books/${liveBook.id}`)).json.quotes.length, 0);

  // Após descarte explícito da edição do log apagado, o trecho do mesmo livro drena normalmente.
  await engine.discardItem(blocked.blockedItem.seq);
  assert.equal(engine.getState().pendingCount, 0);
  assert.equal((await apiJson('GET', `/books/${liveBook.id}`)).json.quotes.length, 1);
});

test('sem mudança real patchConfirmed preserva fromCache=true e applyUpdateLogToDiary poda anos vazios', () => {
  const bookInCol = { id: 'b-col', title: 'Na Coleção', status: 'want', pages: 100 };
  const otherBook = { id: 'b-outro', title: 'Fora', status: 'want', pages: 120 };
  const staleCollections = [{ id: 1, title: 'Série', books: [bookInCol], total: 1, read: 0, reading: 0, want: 1, owned: 0 }];
  const freshCollections = [{ id: 1, title: 'Série Atualizada', books: [bookInCol], total: 1, read: 0, reading: 0, want: 1, owned: 0 }];
  const staleDiary = { years: [2026], entries: [{ id: 10, finished_on: '2026-02-01', book: bookInCol }] };
  const freshDiary = { years: [2026], entries: [{ id: 10, finished_on: '2026-02-01', book: bookInCol }, { id: 11, finished_on: '2026-03-01', book: otherBook }] };

  const memory = createMemoryCache();
  memory.receive('/collections', staleCollections, { fromCache: true });
  memory.receive('/diary', staleDiary, { fromCache: true });
  memory.receive('/diary?year=2026', staleDiary, { fromCache: true });

  // Operação em livro fora da coleção e exclusão de log ausente do diário não devem promover entradas velhas.
  const opShelfOther = { kind: 'shelf', op_id: 'op-other', book_id: otherBook.id, payload: { status: 'reading' } };
  assert.equal(memory.patchConfirmed(opShelfOther, { ...otherBook, status: 'reading' }), false);

  const opDelMissing = { kind: 'delete_log', op_id: 'op-del-999', book_id: otherBook.id, target_id: 999, meta: { finished_on: '2024-01-01', remaining_logs: 0 } };
  assert.equal(memory.patchConfirmed(opDelMissing, { ok: true, id: 999, has_log: false }), false);

  // Como fromCache continuou true, uma resposta mais recente vinda do cache do SW ainda substitui a cópia antiga.
  assert.equal(memory.receive('/collections', freshCollections, { fromCache: true }), freshCollections);
  assert.equal(memory.receive('/diary', freshDiary, { fromCache: true }), freshDiary);
  assert.equal(memory.receive('/diary?year=2026', freshDiary, { fromCache: true }), freshDiary);

  // applyUpdateLogToDiary: mover o único registro de 2025 para 2026 poda 2025 em /diary e /diary?year=2025, mas não em /diary?year=2026.
  const entry2026 = { id: 1, finished_on: '2026-01-10', book: bookInCol };
  const entry2025 = { id: 2, finished_on: '2025-05-15', book: otherBook };
  const moveOp = {
    kind: 'update_log',
    op_id: 'op-move-2025',
    book_id: otherBook.id,
    target_id: 2,
    book_snapshot: otherBook,
    payload: { finished_on: '2026-04-01', rating: 8 },
    meta: { prev_finished_on: '2025-05-15', prev_rating: 8 },
  };
  const allDiary = { years: [2026, 2025], entries: [entry2026, entry2025] };
  const movedAll = applyPendingToPath('/diary', allDiary, [moveOp]);
  assert.deepEqual(movedAll.years, [2026]);
  assert.equal(movedAll.entries.length, 2);

  const only2025 = { years: [2026, 2025], entries: [entry2025] };
  const moved2025 = applyPendingToPath('/diary?year=2025', only2025, [moveOp]);
  assert.deepEqual(moved2025.years, [2026]);
  assert.deepEqual(moved2025.entries, []);

  const only2026 = { years: [2026, 2025], entries: [entry2026] };
  const moved2026 = applyPendingToPath('/diary?year=2026', only2026, [moveOp]);
  assert.deepEqual(moved2026.years, [2026, 2025]);
  assert.equal(moved2026.entries.length, 2);

  // Limpar a data (finished_on: null) do último registro de 2025 também poda 2025.
  const clearOp = {
    kind: 'update_log',
    op_id: 'op-clear-2025',
    book_id: otherBook.id,
    target_id: 2,
    book_snapshot: otherBook,
    payload: { finished_on: null, rating: 8 },
    meta: { prev_finished_on: '2025-05-15', prev_rating: 8 },
  };
  assert.deepEqual(applyPendingToPath('/diary', allDiary, [clearOp]).years, [2026]);
  assert.deepEqual(applyPendingToPath('/diary?year=2025', only2025, [clearOp]).years, [2026]);
  // No-op em visão filtrada de outro ano mantém a mesma referência.
  const only2024 = { years: [2026, 2025, 2024], entries: [] };
  assert.strictEqual(applyPendingToPath('/diary?year=2024', only2024, [moveOp]), only2024);
});

test('recalibração ignora ops sem sobreposição de campos em discardItem e retryItem(force) e sameItemList detecta expected/error.current', async () => {
  // 1) discardItem: conflito em owned_formats seguido de progress e depois outro owned_formats recalibra o 2º owned_formats.
  const bookA = await createBook('Sobreposição Discard', { pages: 300 });
  await apiJson('PUT', `/books/${bookA.id}/shelf`, { status: 'reading', owned_formats: ['physical'], on_day: '2026-12-01' });
  await apiJson('POST', `/books/${bookA.id}/progress`, { page: 20, on_day: '2026-12-01' });
  const snapA = (await apiJson('GET', `/books/${bookA.id}`)).json.book;
  // Outro aparelho altera apenas owned_formats para ['physical', 'pdf'].
  await apiJson('PUT', `/books/${bookA.id}/shelf`, { owned_formats: ['physical', 'pdf'] });

  const { engine: engA, setOnline: setOnlineA } = await makeControlledEngine();
  await engA.enqueue({
    kind: 'shelf',
    book: snapA,
    payload: { owned_formats: ['physical', 'ebook'], on_day: '2026-12-02' },
    expected: { owned_formats: ['physical'] },
    waitMs: 0,
  });
  await engA.enqueue({
    kind: 'progress',
    book: snapA,
    payload: { page: 45, on_day: '2026-12-02' },
    expected: { status: 'reading', current_page: 20 },
    waitMs: 0,
  });
  await engA.enqueue({
    kind: 'shelf',
    book: snapA,
    payload: { owned_formats: ['physical', 'ebook', 'audio'], on_day: '2026-12-02' },
    expected: { owned_formats: ['physical', 'ebook'] },
    waitMs: 0,
  });
  setOnlineA(true);
  await engA.flush();
  assert.equal(engA.getState().blockedItem?.kind, 'shelf');

  await engA.discardItem(engA.getState().blockedItem.seq);
  assert.equal(engA.getState().pendingCount, 0);
  const finalA = (await apiJson('GET', `/books/${bookA.id}`)).json.book;
  assert.equal(finalA.current_page, 45);
  assert.deepEqual(finalA.owned_formats, ['physical', 'ebook', 'audio']);

  // 2) retryItem(force): conflito em status 'reading' seguido de owned_formats e depois progress recalibra o progress.
  const bookB = await createBook('Sobreposição Force', { pages: 300 });
  await apiJson('PUT', `/books/${bookB.id}/shelf`, { status: 'want', owned_formats: ['physical'], on_day: '2026-12-01' });
  const snapB = (await apiJson('GET', `/books/${bookB.id}`)).json.book;
  // Outro aparelho coloca em reading na pág. 50 (mantendo owned_formats ['physical']).
  await apiJson('POST', `/books/${bookB.id}/progress`, { page: 50, on_day: '2026-12-01' });

  const { engine: engB, setOnline: setOnlineB } = await makeControlledEngine();
  await engB.enqueue({
    kind: 'shelf',
    book: snapB,
    payload: { status: 'reading', on_day: '2026-12-02' },
    expected: { status: 'want', current_page: null },
    waitMs: 0,
  });
  await engB.enqueue({
    kind: 'shelf',
    book: snapB,
    payload: { owned_formats: ['physical', 'ebook'], on_day: '2026-12-02' },
    expected: { owned_formats: ['physical'] },
    waitMs: 0,
  });
  await engB.enqueue({
    kind: 'progress',
    book: { ...snapB, status: 'reading', current_page: null },
    payload: { page: 70, on_day: '2026-12-02' },
    expected: { status: 'reading', current_page: null },
    waitMs: 0,
  });
  setOnlineB(true);
  await engB.flush();
  assert.equal(engB.getState().blockedItem?.kind, 'shelf');

  await engB.retryItem(engB.getState().blockedItem.seq, { force: true });
  assert.equal(engB.getState().pendingCount, 0);
  const finalB = (await apiJson('GET', `/books/${bookB.id}`)).json.book;
  assert.equal(finalB.current_page, 70);
  assert.deepEqual(finalB.owned_formats, ['physical', 'ebook']);

  // 3) reloadFromStore/sameItemList detecta mudanças em expected e error.current mesmo mantendo state/code/recalibrated.
  const sharedStore = createMemoryStore();
  const baseOp = {
    seq: 1,
    op_id: 'op-cross-tab',
    kind: 'progress',
    book_id: bookB.id,
    book_title: bookB.title,
    method: 'POST',
    path: `/books/${bookB.id}/progress`,
    payload: { page: 90, on_day: '2026-12-03' },
    expected: { status: 'reading', current_page: 70 },
    meta: { recalibrated: 'discarded' },
    state: 'conflict',
    error: { status: 409, code: 'conflict', message: 'Conflito', current: { status: 'reading', current_page: 75 } },
    force: false,
  };
  await sharedStore.add(baseOp);
  const tabA = createSyncEngine({ store: sharedStore, transport: makeLiveTransport() });
  await tabA.init();

  let notifications = 0;
  tabA.subscribe(() => { notifications += 1; });

  // Outra aba altera apenas expected.current_page mantendo meta.recalibrated === 'discarded'.
  await sharedStore.put({ ...baseOp, expected: { status: 'reading', current_page: 72 } });
  await tabA.reloadFromStore();
  assert.equal(notifications, 1);
  assert.equal(tabA.getState().items[0].expected.current_page, 72);

  // Outra aba altera apenas error.current.current_page mantendo status/code/message iguais.
  await sharedStore.put({
    ...baseOp,
    expected: { status: 'reading', current_page: 72 },
    error: { status: 409, code: 'conflict', message: 'Conflito', current: { status: 'reading', current_page: 88 } },
  });
  await tabA.reloadFromStore();
  assert.equal(notifications, 2);
  assert.equal(tabA.getState().items[0].error.current.current_page, 88);
});
