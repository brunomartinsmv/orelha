import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'orelha-col-'));
process.env.ORELHA_DATA_DIR = dir;
process.env.ORELHA_NO_ENRICH = '1';
process.env.ORELHA_NO_QUOTES = '1';

const { db, migrateEmCasaOwnership, setSetting } = await import('../server/db.js');
const { createApp } = await import('../server/app.js');
const lib = await import('../server/library.js');
const { importData } = await import('../server/importers.js');
const seriesApi = await import('../server/series.js');
const forecast = await import('../public/app/forecast.js');
const syncMod = await import('../public/app/sync.js');

let server, base;

before(async () => {
  const port = 40000 + Math.floor(Math.random() * 20000);
  server = createApp({ port, publicPort: 8443, tailnetHost: 'test.ts.net', allowedDevices: { mac: ['100.64.0.10'] } });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${port}`;
});

after(() => new Promise((resolve) => {
  server.close(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    resolve();
  });
}));

async function call(method, path, body) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* não JSON */ }
  return { status: res.status, json, text };
}

async function newBook(title, extra = {}) {
  const { status, json } = await call('POST', '/books', { title, authors: 'Autora Teste', ...extra });
  assert.equal(status, 200);
  return json;
}

// ---- Posse e migração "Em casa" ----

test('posse por formato aceita múltipla escolha, valida entrada e não apaga status', async () => {
  const book = await newBook('Livro Posse', { pages: 320, status: 'want', owned_formats: ['pdf', 'physical'] });
  assert.equal(book.status, 'want');
  assert.deepEqual(book.owned_formats, ['physical', 'pdf']);

  // Atualiza apenas posse sem perder status
  const updated = await call('PUT', `/books/${book.id}/shelf`, { owned_formats: ['ebook', 'audio'] });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.status, 'want');
  assert.deepEqual(updated.json.owned_formats, ['ebook', 'audio']);

  // Atualiza apenas status sem perder posse
  const reading = await call('PUT', `/books/${book.id}/shelf`, { status: 'reading' });
  assert.equal(reading.status, 200);
  assert.equal(reading.json.status, 'reading');
  assert.deepEqual(reading.json.owned_formats, ['ebook', 'audio']);

  // Limpa posse -> Ainda não tenho
  const cleared = await call('PUT', `/books/${book.id}/shelf`, { owned_formats: [] });
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.json.owned_formats, []);

  // Rejeita formato inválido
  const bad = await call('PUT', `/books/${book.id}/shelf`, { owned_formats: ['vinil'] });
  assert.equal(bad.status, 400);
});

test('migração da lista Em casa marca livros como físicos sem sobrescrever edições posteriores', async () => {
  const b1 = await newBook('Na Prateleira Real');
  const b2 = await newBook('Também PDF', { owned_formats: ['pdf'] });
  const list = (await call('POST', '/lists', { title: 'Em casa', description: 'Planilha' })).json;
  await call('POST', `/lists/${list.id}/items`, { book_id: b1.id });
  await call('POST', `/lists/${list.id}/items`, { book_id: b2.id });

  setSetting('migrated_em_casa_ownership', null);
  const count = migrateEmCasaOwnership();
  assert.equal(count, 2);

  assert.deepEqual((await call('GET', `/books/${b1.id}`)).json.book.owned_formats, ['physical']);
  assert.deepEqual((await call('GET', `/books/${b2.id}`)).json.book.owned_formats, ['physical', 'pdf']);

  // Usuário desmarca físico manualmente; nova execução da migração não deve reverter.
  await call('PUT', `/books/${b1.id}/shelf`, { owned_formats: [] });
  assert.equal(migrateEmCasaOwnership(), 0);
  assert.deepEqual((await call('GET', `/books/${b1.id}`)).json.book.owned_formats, []);
});

// ---- Coleções: criação estilo Radarr, preservação de lidos, edição e remoção ----

test('criar coleção preserva livros já lidos/lendo e controla aplicação de posse', async () => {
  const v1 = await newBook('Jogos Vorazes', { year: 2008, pages: 400 });
  const v2 = await newBook('Em Chamas', { year: 2009, pages: 416 });
  const v3 = await newBook('A Esperança', { year: 2010, pages: 424 });
  const v4 = await newBook('A Cantiga dos Pássaros', { year: 2020 });

  // v2 já estava lido e v3 já estava em leitura
  await call('POST', `/books/${v2.id}/logs`, { rating: 10, finished_on: '2025-05-01' });
  await call('PUT', `/books/${v3.id}/shelf`, { status: 'reading' });

  const created = await call('POST', '/collections', {
    title: 'Jogos Vorazes',
    author: 'Suzanne Collins',
    source: 'wikidata',
    external_key: 'wd:Q11679',
    items: [
      { book_id: v1.id, volume_label: '1' },
      { book_id: v2.id, volume_label: '2' },
      { book_id: v3.id, volume_label: '3' },
      { book_id: v4.id, volume_label: '4' },
    ],
    apply_shelf: {
      primary_book_id: v1.id,
      status: 'want',
      owned_formats: ['physical'],
      apply_ownership_to_all: false,
    },
  });
  assert.equal(created.status, 200);
  const col = created.json;
  assert.equal(col.total, 4);
  assert.equal(col.read, 1);
  assert.equal(col.reading, 1);
  assert.equal(col.want, 2);
  assert.equal(col.owned, 1);

  const byId = new Map(col.books.map((b) => [b.id, b]));
  assert.equal(byId.get(v1.id).status, 'want');
  assert.deepEqual(byId.get(v1.id).owned_formats, ['physical']);
  assert.equal(byId.get(v2.id).status, 'read');
  assert.deepEqual(byId.get(v2.id).owned_formats, []);
  assert.equal(byId.get(v3.id).status, 'reading');
  assert.equal(byId.get(v4.id).status, 'want');

  // Página do livro lista a coleção e o progresso
  const page = (await call('GET', `/books/${v1.id}`)).json;
  assert.equal(page.collections.length, 1);
  assert.equal(page.collections[0].title, 'Jogos Vorazes');
  assert.equal(page.collections[0].volume_label, '1');
  assert.equal(page.collections[0].total, 4);

  // Reenviar com o mesmo external_key reutiliza a coleção sem duplicar
  const again = await call('POST', '/collections', {
    title: 'Jogos Vorazes',
    source: 'wikidata',
    external_key: 'wd:Q11679',
    items: [{ book_id: v1.id, volume_label: '1' }],
    apply_shelf: {
      primary_book_id: v1.id,
      status: 'want',
      owned_formats: ['physical', 'pdf'],
      apply_ownership_to_all: true,
    },
  });
  assert.equal(again.json.id, col.id);
  assert.equal((await call('GET', '/collections')).json.length, 1);

  // Reordena, edita e apaga preservando os livros
  await call('PATCH', `/collections/${col.id}`, { title: 'Saga Jogos Vorazes', order: [v4.id, v1.id, v2.id, v3.id] });
  const patched = (await call('GET', `/collections/${col.id}`)).json;
  assert.equal(patched.title, 'Saga Jogos Vorazes');
  assert.equal(patched.books[0].id, v4.id);

  await call('DELETE', `/collections/${col.id}/items/${v4.id}`);
  assert.equal((await call('GET', `/collections/${col.id}`)).json.total, 3);

  await call('DELETE', `/collections/${col.id}`);
  assert.equal((await call('GET', `/collections/${col.id}`)).status, 404);
  assert.equal((await call('GET', `/books/${v1.id}`)).json.book.status, 'want');
});

// ---- Descoberta de séries (Wikidata + fallback Open Library) e refresh ----

test('descoberta de série via Wikidata ordena volumes, deduplica edições e atualiza novos lançamentos', async () => {
  let includeVolume3 = false;
  const mockFetch = async (url) => {
    const s = String(url);
    if (s.includes('query.wikidata.org/sparql')) {
      const bindings = [
        {
          series: { value: 'http://www.wikidata.org/entity/Q999001' },
          seriesLabel: { value: 'Trilogia Teste' },
          item: { value: 'http://www.wikidata.org/entity/Q101' },
          itemLabel: { value: 'Volume Um' },
          itemEn: { value: 'Book One' },
          ordinal: { value: '1' },
          ol: { value: 'OL900001W' },
          pubYear: { value: '2010' },
          authorLabel: { value: 'Autora Série' },
        },
        // Mesmo QID com outro P648 (edição) deve ser deduplicado em favor do work
        {
          series: { value: 'http://www.wikidata.org/entity/Q999001' },
          seriesLabel: { value: 'Trilogia Teste' },
          item: { value: 'http://www.wikidata.org/entity/Q101' },
          itemLabel: { value: 'Volume Um' },
          itemEn: { value: 'Book One' },
          ordinal: { value: '1' },
          ol: { value: 'OL900001M' },
          pubYear: { value: '2010' },
          authorLabel: { value: 'Autora Série' },
        },
        // Volume 2 aponta só para edição (M) que precisa resolver para work
        {
          series: { value: 'http://www.wikidata.org/entity/Q999001' },
          seriesLabel: { value: 'Trilogia Teste' },
          item: { value: 'http://www.wikidata.org/entity/Q102' },
          itemLabel: { value: 'Volume Dois' },
          itemEn: { value: 'Book Two' },
          ordinal: { value: '2' },
          ol: { value: 'OL900002M' },
          pubYear: { value: '2012' },
          authorLabel: { value: 'Autora Série' },
        },
      ];
      if (includeVolume3) {
        bindings.push({
          series: { value: 'http://www.wikidata.org/entity/Q999001' },
          seriesLabel: { value: 'Trilogia Teste' },
          item: { value: 'http://www.wikidata.org/entity/Q103' },
          itemLabel: { value: 'Volume Três' },
          itemEn: { value: 'Book Three' },
          ordinal: { value: '3' },
          pubYear: { value: '2026' },
          authorLabel: { value: 'Autora Série' },
        });
      }
      return new Response(JSON.stringify({ results: { bindings } }), { status: 200 });
    }
    if (s.includes('/works/OL900001W.json')) {
      return new Response(JSON.stringify({ title: 'Book One', series: [] }), { status: 200 });
    }
    if (s.includes('/books/OL900002M.json')) {
      return new Response(JSON.stringify({ works: [{ key: '/works/OL900002W' }] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  // Insere os dois works localmente para não depender de rede da OL
  lib.upsertFromOl({
    ol_key: 'OL900001W', title: 'Volume Um', title_is_pt: 1, original_title: 'Book One',
    subtitle: null, authors: ['Autora Série'], year: 2010, pages: 300, isbn: null, cover_id: null, subjects: [],
  });
  lib.upsertFromOl({
    ol_key: 'OL900002W', title: 'Volume Dois', title_is_pt: 1, original_title: 'Book Two',
    subtitle: null, authors: ['Autora Série'], year: 2012, pages: 350, isbn: null, cover_id: null, subjects: [],
  });

  const raw = await seriesApi.discoverRawSeriesForBook({ ol_key: 'OL900001W' }, { fetchImpl: mockFetch });
  assert.equal(raw.title, 'Trilogia Teste');
  assert.equal(raw.external_key, 'wd:Q999001');
  assert.equal(raw.items.length, 2);
  assert.equal(raw.items[0].olKey, 'OL900001W');
  assert.equal(raw.items[1].olKey, 'OL900002M');

  const resolved = await seriesApi.resolveSeriesBooks(raw, {
    seedBook: { authors: ['Autora Série'] },
    olModule: { fetchWorkDoc: async () => null, searchBooks: async () => [] },
    upsertFromOl: lib.upsertFromOl,
    getBookRow: lib.getBookRow,
    presentBook: lib.presentBook,
    fetchImpl: mockFetch,
  });
  assert.equal(resolved.books.length, 2);
  assert.deepEqual(resolved.books.map((b) => b.id), ['OL900001W', 'OL900002W']);

  // Salva a coleção e testa refresh quando surge o volume 3
  const saved = lib.createCollection({
    title: resolved.title,
    source: resolved.source,
    external_key: resolved.external_key,
    author: resolved.author,
    items: resolved.books.map((b) => ({ book_id: b.id, volume_label: b.volume_label })),
  });
  includeVolume3 = true;
  const refreshed = await lib.refreshCollection(saved.id, {
    fetchImpl: mockFetch,
    olModule: { fetchWorkDoc: async () => null, searchBooks: async () => [] },
  });
  assert.equal(refreshed.added.length, 1);
  assert.equal(refreshed.added[0].title, 'Volume Três');
  assert.equal(refreshed.added[0].status, 'want');
  assert.equal(refreshed.collection.total, 3);
});

test('fallback na Open Library extrai nome brasileiro da série e sementes em ordem', async () => {
  const mockFetch = async (url) => {
    const s = String(url);
    if (s.includes('query.wikidata.org')) return new Response(JSON.stringify({ results: { bindings: [] } }), { status: 200 });
    if (s.includes('/works/OL555001W.json')) {
      return new Response(JSON.stringify({ series: [{ series: { key: '/series/OL888L' }, position: '1' }] }), { status: 200 });
    }
    if (s.includes('/series/OL888L.json')) {
      return new Response(JSON.stringify({
        name: 'Test Series',
        description: 'Info\n* Série de Teste [Brazilian Portuguese]\n* Test [English]',
      }), { status: 200 });
    }
    if (s.includes('/series/OL888L/seeds.json')) {
      return new Response(JSON.stringify({
        entries: [
          { url: '/works/OL555001W', title: 'Part 1' },
          { url: '/works/OL555002W', title: 'Part 2' },
        ],
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const raw = await seriesApi.discoverRawSeriesForBook({ ol_key: 'OL555001W' }, { fetchImpl: mockFetch });
  assert.equal(raw.source, 'openlibrary');
  assert.equal(raw.external_key, 'ol:OL888L');
  assert.equal(raw.title, 'Série de Teste');
  assert.deepEqual(raw.items.map((i) => i.olKey), ['OL555001W', 'OL555002W']);
});

// ---- Ritmo de leitura e cálculo puro de previsão ----

test('ajustes de ritmo validam limites, persistem no perfil e aceitam reset', async () => {
  assert.deepEqual((await call('GET', '/profile')).json.reading_pace, { minutes_per_page: 2, daily_minutes: 30 });

  const ok = await call('PUT', '/settings', { minutes_per_page: 1.5, daily_minutes: 45 });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.reading_pace, { minutes_per_page: 1.5, daily_minutes: 45 });

  assert.equal((await call('PUT', '/settings', { minutes_per_page: 0.05 })).status, 400);
  assert.equal((await call('PUT', '/settings', { daily_minutes: 2 })).status, 400);
  assert.equal((await call('PUT', '/settings', { daily_minutes: 15.5 })).status, 400);

  const reset = await call('PUT', '/settings', { minutes_per_page: null, daily_minutes: null });
  assert.deepEqual(reset.json.reading_pace, { minutes_per_page: 2, daily_minutes: 30 });
});

test('previsão calcula páginas, horas e data sem inventar páginas de livros incompletos', () => {
  const books = [
    { id: '1', title: 'A', pages: 300 },
    { id: '2', title: 'B', pages: 150 },
    { id: '3', title: 'Sem páginas', pages: null },
    { id: '4', title: 'Zero', pages: 0 },
  ];
  const baseDate = new Date(2026, 0, 1); // 01/01/2026
  const res = forecast.computeForecast(books, { minutesPerPage: 2, dailyMinutes: 30, today: baseDate });

  assert.equal(res.totalBooks, 4);
  assert.equal(res.countedBooks, 2);
  assert.equal(res.missingBooks.length, 2);
  assert.equal(res.totalPages, 450);
  assert.equal(res.totalMinutes, 900); // 15 horas
  assert.equal(res.daysNeeded, 30);    // 900 / 30 = 30 dias
  assert.equal(res.finishDate.iso, '2026-01-31');

  assert.equal(forecast.formatReadingTime(900), '15 h');
  assert.equal(forecast.formatReadingTime(95), '1 h 35 min');
  assert.equal(forecast.formatCalendarSpan(30), '30 dias');
  assert.equal(forecast.formatCalendarSpan(400), '1 ano e 1 mês');
  assert.equal(forecast.formatFinishDate(res.finishDate, res.daysNeeded), '31 de jan. de 2026');
  assert.equal(forecast.formatDailyPace(30), '30 min/dia');
  assert.equal(forecast.formatDailyPace(90), '1 h 30 min/dia');
  assert.equal(forecast.formatMinutesPerPage(1.5), '1,5 min/pág.');
});

// ---- Backup / restore (JSON e CSV) e projeção offline de posse ----

test('backup JSON e CSV preservam posse e coleções de forma idempotente', async () => {
  const a = await newBook('Backup Posse A', { pages: 210, status: 'want', owned_formats: ['physical', 'pdf'] });
  const b = await newBook('Backup Posse B', { pages: 190, status: 'want', owned_formats: ['audio'] });
  const col = (await call('POST', '/collections', {
    title: 'Coleção do Backup',
    author: 'Autora Teste',
    items: [{ book_id: a.id, volume_label: '1' }, { book_id: b.id, volume_label: '2' }],
  })).json;

  const jsonBackup = (await call('GET', '/export.json')).json;
  const csvBackup = (await call('GET', '/export.csv')).text;
  assert.ok(csvBackup.includes('Posse'));
  assert.ok(jsonBackup.collections.some((c) => c.id === col.id));

  db.exec(`DELETE FROM collection_items; DELETE FROM collections; DELETE FROM shelf; DELETE FROM books;`);
  importData(JSON.stringify(jsonBackup));

  const restoredA = (await call('GET', `/books/${a.id}`)).json.book;
  assert.deepEqual(restoredA.owned_formats, ['physical', 'pdf']);
  const restoredCols = (await call('GET', '/collections')).json;
  const restoredCol = restoredCols.find((c) => c.title === 'Coleção do Backup');
  assert.ok(restoredCol);
  assert.equal(restoredCol.total, 2);
  assert.equal(restoredCol.books[0].volume_label, '1');

  // Reimportação idempotente não duplica coleção
  importData(JSON.stringify(jsonBackup));
  assert.equal((await call('GET', '/collections')).json.filter((c) => c.title === 'Coleção do Backup').length, 1);

  // Round-trip CSV preserva posse
  db.exec(`DELETE FROM collection_items; DELETE FROM collections; DELETE FROM shelf; DELETE FROM books;`);
  importData(csvBackup);
  const shelf = (await call('GET', '/shelf?status=want')).json;
  const csvA = shelf.find((x) => x.title === 'Backup Posse A');
  const csvB = shelf.find((x) => x.title === 'Backup Posse B');
  assert.deepEqual(csvA.owned_formats, ['physical', 'pdf']);
  assert.deepEqual(csvB.owned_formats, ['audio']);
});

test('projeção offline preserva e atualiza owned_formats na estante e na página do livro', () => {
  const book = { id: 'off1', title: 'Offline', status: 'want', owned_formats: ['physical'] };
  const op = {
    op_id: 'op-own-1',
    kind: 'shelf',
    book_id: 'off1',
    book_snapshot: syncMod.bookSnapshot(book),
    payload: { owned_formats: ['physical', 'pdf'] },
  };
  const shelf = syncMod.applyPendingToPath('/shelf?status=want', [book], [op]);
  assert.deepEqual(shelf[0].owned_formats, ['physical', 'pdf']);
  assert.equal(shelf[0].status, 'want');

  const page = syncMod.applyPendingToPath('/books/off1', { book, progress: [], quotes: [] }, [op]);
  assert.deepEqual(page.book.owned_formats, ['physical', 'pdf']);
});
