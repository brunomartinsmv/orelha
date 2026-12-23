import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freePort } from './free-port.js';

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
  const port = await freePort();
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

// ---- Regressões da rodada 1 de revisão ----

test('inputs de ritmo em sheets.js e settings.js aceitam o padrão 2 min/pág. e inteiros diários', () => {
  for (const rel of ['public/app/sheets.js', 'public/app/views/settings.js']) {
    const src = readFileSync(join(import.meta.dirname, '..', rel), 'utf8');
    const mppMatch = src.match(/step="([^"]+)"\s+min="([^"]+)"\s+max="30"/);
    assert.ok(mppMatch, `campo minutes_per_page encontrado em ${rel}`);
    const step = Number(mppMatch[1]);
    const min = Number(mppMatch[2]);
    // Em HTML5, (val - min) / step precisa ser inteiro (tolerância de ponto flutuante).
    for (const val of [0.2, 1, 1.5, 2, 2.5, 3]) {
      const ratio = (val - min) / step;
      assert.ok(Math.abs(ratio - Math.round(ratio)) < 1e-6, `${val} válido em ${rel} (min=${min}, step=${step})`);
    }
    const dailyMatch = src.match(/step="([^"]+)"\s+min="5"\s+max="720"/);
    assert.ok(dailyMatch, `campo daily_minutes encontrado em ${rel}`);
    assert.equal(Number(dailyMatch[1]), 1);
  }
});

test('refreshCollection falha com 502 offline (sem usar cache antigo) e não traz volumes dispensados nem duplica provisórios', async () => {
  let failNetwork = false;
  let olAvailable = false;
  let includeVol3 = true;

  const mockFetch = async (url) => {
    if (failNetwork) throw new Error('offline');
    const s = String(url);
    if (s.includes('query.wikidata.org/sparql')) {
      const bindings = [
        {
          series: { value: 'http://www.wikidata.org/entity/Q777001' },
          seriesLabel: { value: 'Série Refresh' },
          item: { value: 'http://www.wikidata.org/entity/Q701' },
          itemLabel: { value: 'Alfa' },
          itemEn: { value: 'Alpha' },
          ordinal: { value: '1' },
          ol: { value: 'OL700001W' },
          pubYear: { value: '2020' },
          authorLabel: { value: 'Autor Refresh' },
        },
        {
          series: { value: 'http://www.wikidata.org/entity/Q777001' },
          seriesLabel: { value: 'Série Refresh' },
          item: { value: 'http://www.wikidata.org/entity/Q702' },
          itemLabel: { value: 'Beta' },
          itemEn: { value: 'Beta' },
          ordinal: { value: '2' },
          ol: { value: 'OL700002W' },
          pubYear: { value: '2021' },
          authorLabel: { value: 'Autor Refresh' },
        },
      ];
      if (includeVol3) {
        bindings.push({
          series: { value: 'http://www.wikidata.org/entity/Q777001' },
          seriesLabel: { value: 'Série Refresh' },
          item: { value: 'http://www.wikidata.org/entity/Q703' },
          itemLabel: { value: 'Gama' },
          itemEn: { value: 'Gamma' },
          ordinal: { value: '3' },
          ol: { value: 'OL700003W' },
          pubYear: { value: '2022' },
          authorLabel: { value: 'Autor Refresh' },
        });
      }
      return new Response(JSON.stringify({ results: { bindings } }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const mockOl = {
    fetchWorkDoc: async (key) => {
      if (!olAvailable) return null;
      return {
        ol_key: key,
        title: key === 'OL700003W' ? 'Gama' : key === 'OL700002W' ? 'Beta' : 'Alfa',
        title_is_pt: 1,
        original_title: null,
        subtitle: null,
        authors: ['Autor Refresh'],
        year: 2022,
        pages: 280,
        isbn: null,
        cover_id: 42,
        subjects: [],
      };
    },
    searchBooks: async () => [],
  };

  // 1) Descoberta inicial com Open Library fora do ar -> cria provisórios s_...
  const raw = await seriesApi.fetchWikidataSeriesById('Q777001', { fetchImpl: mockFetch });
  const resolved = await seriesApi.resolveSeriesBooks(raw, {
    seedBook: { authors: ['Autor Refresh'] },
    olModule: mockOl,
    upsertFromOl: lib.upsertFromOl,
    getBookRow: lib.getBookRow,
    presentBook: lib.presentBook,
    fetchImpl: mockFetch,
  });
  assert.equal(resolved.books.length, 3);
  assert.ok(resolved.books[2].id.startsWith('s_'));

  // Salva só Alfa e Gama, dispensando Beta (wd:Q702)
  const col = lib.createCollection({
    title: 'Série Refresh',
    source: 'wikidata',
    external_key: 'wd:Q777001',
    author: 'Autor Refresh',
    items: [
      { book_id: resolved.books[0].id, volume_label: '1', volume_key: resolved.books[0].volume_key },
      { book_id: resolved.books[2].id, volume_label: '3', volume_key: resolved.books[2].volume_key },
    ],
    dismissed_keys: [resolved.books[1].volume_key],
  });
  const checkedBefore = col.checked_at;

  // 2) Rede cai no refresh: mesmo com cache no api_cache, deve retornar 502 e não atualizar checked_at
  failNetwork = true;
  await assert.rejects(
    () => lib.refreshCollection(col.id, { fetchImpl: mockFetch, olModule: mockOl }),
    (err) => err.status === 502,
  );
  assert.equal(db.prepare('SELECT checked_at FROM collections WHERE id = ?').get(col.id).checked_at, checkedBefore);

  // 3) Rede e Open Library voltam: Beta continua dispensado e Gama (s_...) é promovido sem duplicar
  failNetwork = false;
  olAvailable = true;
  const refreshed = await lib.refreshCollection(col.id, { fetchImpl: mockFetch, olModule: mockOl });
  assert.equal(refreshed.added.length, 0);
  assert.equal(refreshed.collection.total, 2);
  const gama = refreshed.collection.books.find((b) => b.title === 'Gama');
  assert.equal(gama.ol_key, 'OL700003W');
  assert.equal(gama.pages, 280);

  // 4) Remover Gama com X registra em dismissed_keys; novo refresh não traz Gama de volta
  lib.removeCollectionItem(col.id, gama.id);
  const refreshedAfterRemove = await lib.refreshCollection(col.id, { fetchImpl: mockFetch, olModule: mockOl });
  assert.equal(refreshedAfterRemove.added.length, 0);
  assert.equal(refreshedAfterRemove.collection.total, 1);
});

test('série reaproveita livro local sem ol_key, exige autor compatível, preserva título não latino e não polui busca', async () => {
  // Livro local já lido sem ol_key (como importado de CSV ou "Em casa")
  const localRead = await newBook('O Livro Local', { authors: 'Clara Escritora', pages: 310 });
  await call('POST', `/books/${localRead.id}/logs`, { rating: 10, finished_on: '2025-01-10' });
  await call('PUT', `/books/${localRead.id}/shelf`, { owned_formats: ['physical'] });

  // Título não latino não pode virar string vazia no foldTitle
  assert.ok(seriesApi.foldTitle('進撃の巨人').length > 0);

  const raw = {
    title: 'Saga Local',
    source: 'wikidata',
    external_key: 'wd:Q888001',
    author: 'Clara Escritora',
    items: [
      { itemId: 'Q801', title: 'O Livro Local', enTitle: 'The Local Book', ordinal: '1', olKey: 'OL800001W', year: 2018, authors: ['Clara Escritora'], volumeKey: 'wd:Q801' },
      { itemId: 'Q802', title: 'Homônimo', enTitle: 'Homonym', ordinal: '2', olKey: null, year: 2019, authors: ['Clara Escritora'], volumeKey: 'wd:Q802' },
      { itemId: 'Q803', title: '進撃の巨人', enTitle: null, ordinal: '3', olKey: null, year: 2020, authors: ['Clara Escritora'], volumeKey: 'wd:Q803' },
    ],
  };

  const resolved = await seriesApi.resolveSeriesBooks(raw, {
    seedBook: { authors: ['Clara Escritora'] },
    olModule: {
      fetchWorkDoc: async () => null,
      // Devolve um livro de OUTRO autor com o mesmo título: precisa ser rejeitado!
      searchBooks: async () => [{
        ol_key: 'OL999999W', title: 'Homônimo', title_is_pt: 1, original_title: 'Homonym',
        subtitle: null, authors: ['Outro Autor Qualquer'], year: 1999, pages: 120, isbn: null, cover_id: null, subjects: [],
      }],
    },
    upsertFromOl: lib.upsertFromOl,
    getBookRow: lib.getBookRow,
    presentBook: lib.presentBook,
  });

  assert.equal(resolved.books.length, 3);
  // Volume 1 reaproveitou o livro local lido sem criar duplicata!
  assert.equal(resolved.books[0].id, localRead.id);
  assert.equal(resolved.books[0].status, 'read');
  assert.deepEqual(resolved.books[0].owned_formats, ['physical']);
  // Volume 2 rejeitou o homônimo de outro autor
  assert.notEqual(resolved.books[1].ol_key, 'OL999999W');
  // Volume 3 não latino foi preservado
  assert.equal(resolved.books[2].title, '進撃の巨人');

  // Provisórios sem vínculo não vazam na busca local, mas livros manuais "Só cadastrar" / favoritados / com trecho continuam buscáveis
  assert.equal(lib.searchLocal('Homônimo').length, 0);
  const manualOnly = await newBook('Livro Só Cadastrado Busca', { authors: 'Autora Manual' });
  assert.ok(lib.searchLocal('Livro Só Cadastrado Busca').some((b) => b.id === manualOnly.id));
  await call('PUT', '/favorites/1', { book_id: manualOnly.id });
  assert.ok(lib.searchLocal('Livro Só Cadastrado Busca').some((b) => b.id === manualOnly.id));
  await call('POST', `/books/${resolved.books[1].id}/quotes`, { text: 'Trecho de teste em provisório' });
  assert.ok(lib.searchLocal('Homônimo').some((b) => b.id === resolved.books[1].id));
});

test('série longa (>100 volumes) preserva a semente, modo summary não grava livros e createCollection inclui primary_book_id', async () => {
  const seed = await newBook('Semente Longa', { authors: 'Terry Teste' });
  const other = await newBook('Outro Volume', { authors: 'Terry Teste' });

  // Cria coleção omitindo primary_book_id de items -> deve incluí-lo automaticamente
  const col = lib.createCollection({
    title: 'Série Com Semente',
    items: [{ book_id: other.id, volume_label: '1' }],
    apply_shelf: { primary_book_id: seed.id, status: 'want' },
  });
  assert.ok(col.books.some((b) => b.id === seed.id), 'primary_book_id incluído em collection_items');

  // Série com 105 volumes no Wikidata mantém o volume semente (#105) dentro do recorte
  const bindings = Array.from({ length: 105 }, (_, i) => ({
    series: { value: 'http://www.wikidata.org/entity/Q555999' },
    seriesLabel: { value: 'Série Gigante' },
    item: { value: `http://www.wikidata.org/entity/Q55${String(i + 1).padStart(4, '0')}` },
    itemLabel: { value: `Vol ${i + 1}` },
    itemEn: { value: `Vol ${i + 1}` },
    ordinal: { value: String(i + 1) },
    ol: { value: `OL55${String(i + 1).padStart(4, '0')}W` },
    pubYear: { value: String(1980 + i) },
    authorLabel: { value: 'Terry Teste' },
  }));
  const seedOlKey = 'OL550105W';
  const mockFetch = async (url) => (String(url).includes('query.wikidata.org')
    ? new Response(JSON.stringify({ results: { bindings } }), { status: 200 })
    : new Response('{}', { status: 404 }));

  const raw = await seriesApi.discoverRawSeriesForBook({ ol_key: seedOlKey }, { fetchImpl: mockFetch });
  assert.equal(raw.truncated, true);
  assert.equal(raw.total_in_series, 105);
  assert.ok(raw.items.some((i) => i.olKey === seedOlKey), 'semente preservada no corte');

  // Modo summary=true em bookSeries não grava nenhum volume provisório no banco
  lib.upsertFromOl({
    ol_key: seedOlKey, title: 'Vol 105', title_is_pt: 1, original_title: null,
    subtitle: null, authors: ['Terry Teste'], year: 2084, pages: 300, isbn: null, cover_id: null, subjects: [],
  });
  db.prepare(`UPDATE books SET details_at = datetime('now') WHERE id = ?`).run(seedOlKey);
  const countBefore = db.prepare('SELECT COUNT(*) AS n FROM books').get().n;
  const summary = await lib.bookSeries(seedOlKey, { summary: true, fetchImpl: mockFetch });
  assert.equal(summary.discovered.count, 105);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM books').get().n, countBefore);
});

test('backup antigo sem owned_formats migra lista Em casa, CSV inclui só-posse e restauração respeita external_key', async () => {
  // 1) CSV inclui livro apenas com posse (status null)
  const ownedOnly = await newBook('Só Posse CSV', { owned_formats: ['physical'] });
  const csv = (await call('GET', '/export.csv')).text;
  assert.ok(csv.includes('Só Posse CSV'), 'CSV inclui livro com posse sem status');
  assert.ok((await call('GET', '/shelf?status=all')).json.some((b) => b.id === ownedOnly.id), 'shelf?status=all inclui livro só com posse');

  // 2) Backup JSON antigo (sem campo owned_formats em shelf) com lista "Em casa"
  const oldBackup = {
    app: 'orelha',
    books: [{ id: 'old_em_casa', title: 'Livro Antigo Em Casa', authors: '["Autor Antigo"]' }],
    shelf: [{ book_id: 'old_em_casa', status: 'want', liked: 0 }],
    lists: [{ id: 901, title: 'Em casa', description: 'Planilha', ranked: 0, demo: 0 }],
    list_items: [{ list_id: 901, book_id: 'old_em_casa', position: 0 }],
  };
  importData(JSON.stringify(oldBackup));
  assert.deepEqual((await call('GET', '/books/old_em_casa')).json.book.owned_formats, ['physical']);

  // 3) Duas coleções homônimas com external_key diferentes não se fundem na restauração
  const x = await newBook('Livro Col A');
  const y = await newBook('Livro Col B');
  const colBackup = {
    app: 'orelha',
    books: [
      { id: x.id, title: x.title, authors: JSON.stringify(x.authors) },
      { id: y.id, title: y.title, authors: JSON.stringify(y.authors) },
    ],
    collections: [
      { id: 501, title: 'Mesmo Nome', author: 'Autora Teste', source: 'wikidata', external_key: 'wd:Q10001', dismissed_keys: '["wd:Q999"]' },
      { id: 502, title: 'Mesmo Nome', author: 'Autora Teste', source: 'wikidata', external_key: 'wd:Q10002', dismissed_keys: '[]' },
    ],
    collection_items: [
      { collection_id: 501, book_id: x.id, position: 0, volume_label: '1', volume_key: 'wd:Q11' },
      { collection_id: 502, book_id: y.id, position: 0, volume_label: '1', volume_key: 'wd:Q22' },
    ],
  };
  importData(JSON.stringify(colBackup));
  const cols = (await call('GET', '/collections')).json.filter((c) => c.title === 'Mesmo Nome');
  assert.equal(cols.length, 2);
  assert.deepEqual(cols.find((c) => c.external_key === 'wd:Q10001').dismissed_keys, ['wd:Q999']);
});

test('preencher apenas páginas não trava user_edited e coleção preserva abandonados e livros com log', async () => {
  lib.upsertFromOl({
    ol_key: 'OL444111W', title: 'Sem Páginas OL', title_is_pt: 1, original_title: null,
    subtitle: null, authors: ['Autora'], year: 2020, pages: null, isbn: null, cover_id: null, subjects: [],
  });
  await call('PATCH', '/books/OL444111W', { pages: 240 });
  const row = db.prepare('SELECT pages, user_edited FROM books WHERE id = ?').get('OL444111W');
  assert.equal(row.pages, 240);
  assert.equal(row.user_edited, 0);

  const droppedBook = await newBook('Abandonado Na Série');
  await call('PUT', `/books/${droppedBook.id}/shelf`, { status: 'dropped' });
  const loggedNoStatus = await newBook('Com Log Sem Status');
  await call('POST', `/books/${loggedNoStatus.id}/logs`, { rating: 8 });
  db.prepare('UPDATE shelf SET status = NULL WHERE book_id = ?').run(loggedNoStatus.id);
  const seed = await newBook('Semente Série');

  const col = lib.createCollection({
    title: 'Preserva Estados',
    items: [seed.id, droppedBook.id, loggedNoStatus.id],
    apply_shelf: { primary_book_id: seed.id, status: 'want' },
  });
  const byId = new Map(col.books.map((b) => [b.id, b]));
  assert.equal(byId.get(droppedBook.id).status, 'dropped');
  assert.equal(byId.get(loggedNoStatus.id).status, null);
  assert.equal(col.read, 1);

  const wantMissing = lib.addMissingCollectionBooksToWant(col.id);
  assert.equal(wantMissing.added_count, 0);
});

test('projeção offline e confirmação atualizam /collections e /collections/:id', () => {
  const col = {
    id: 7,
    title: 'Coleção Offline',
    total: 2,
    read: 1,
    reading: 0,
    want: 0,
    owned: 0,
    books: [
      { id: 'c1', title: 'Vol 1', status: 'read', has_log: true, owned_formats: [], position: 0, volume_label: '1' },
      { id: 'c2', title: 'Vol 2', status: null, has_log: false, owned_formats: [], position: 1, volume_label: '2' },
    ],
  };
  const op = {
    op_id: 'op-col-1',
    kind: 'shelf',
    book_id: 'c2',
    book_snapshot: syncMod.bookSnapshot(col.books[1]),
    payload: { status: 'want', owned_formats: ['physical'] },
  };
  const projectedList = syncMod.applyPendingToPath('/collections', [col], [op]);
  assert.equal(projectedList[0].want, 1);
  assert.equal(projectedList[0].owned, 1);
  assert.equal(projectedList[0].books[1].status, 'want');
  assert.deepEqual(projectedList[0].books[1].owned_formats, ['physical']);

  const projectedDetail = syncMod.applyPendingToPath('/collections/7', col, [op]);
  assert.equal(projectedDetail.want, 1);
  assert.equal(projectedDetail.books[1].status, 'want');

  const confirmed = syncMod.patchDataWithConfirmed('/collections/7', col, op, {
    ...col.books[1], status: 'want', owned_formats: ['physical'],
  });
  assert.equal(confirmed.want, 1);
  assert.equal(confirmed.owned, 1);
});

// ---- Regressões da rodada 2 de revisão ----

test('volumes com mesmo prefixo ("X", "X: B", "X: C") nunca colapsam com ou sem ol_key, inclusive no refresh e em lotes > 4', async () => {
  // Cenário A: livro local COM ol_key do vol. 1, mais 5 volumes com o mesmo prefixo (testa > 4 no mapBatched)
  lib.upsertFromOl({
    ol_key: 'OL300001W', title: 'Bruma', title_is_pt: 1, original_title: 'Bruma',
    subtitle: null, authors: ['Brandon Teste'], year: 2006, pages: 540, isbn: null, cover_id: null, subjects: [],
  });
  await call('PUT', '/books/OL300001W/shelf', { status: 'read' });

  const makeDoc = (k, title, year) => ({
    ol_key: k, title, title_is_pt: 1, original_title: title, subtitle: null,
    authors: ['Brandon Teste'], year, pages: 500, isbn: null, cover_id: null, subjects: [],
  });
  const olDocs = new Map([
    ['OL300002W', makeDoc('OL300002W', 'Bruma: O Poço', 2007)],
    ['OL300003W', makeDoc('OL300003W', 'Bruma: O Herói', 2008)],
    ['OL300004W', makeDoc('OL300004W', 'Bruma: Liga da Lei', 2011)],
    ['OL300005W', makeDoc('OL300005W', 'Bruma: Sombras', 2015)],
    ['OL300006W', makeDoc('OL300006W', 'Bruma: Braçadeiras', 2016)],
  ]);
  const mockOl = { fetchWorkDoc: async (k) => olDocs.get(k) || null, searchBooks: async () => [] };

  const rawA = {
    title: 'Bruma',
    source: 'wikidata',
    external_key: 'wd:Q300000',
    author: 'Brandon Teste',
    items: [
      { itemId: 'Q301', title: 'Bruma', enTitle: 'Bruma', ordinal: '1', olKey: 'OL300001W', year: 2006, authors: ['Brandon Teste'], volumeKey: 'wd:Q301' },
      { itemId: 'Q302', title: 'Bruma: O Poço', enTitle: 'Bruma: O Poço', ordinal: '2', olKey: 'OL300002W', year: 2007, authors: ['Brandon Teste'], volumeKey: 'wd:Q302' },
      { itemId: 'Q303', title: 'Bruma: O Herói', enTitle: 'Bruma: O Herói', ordinal: '3', olKey: 'OL300003W', year: 2008, authors: ['Brandon Teste'], volumeKey: 'wd:Q303' },
      { itemId: 'Q304', title: 'Bruma: Liga da Lei', enTitle: 'Bruma: Liga da Lei', ordinal: '4', olKey: 'OL300004W', year: 2011, authors: ['Brandon Teste'], volumeKey: 'wd:Q304' },
      { itemId: 'Q305', title: 'Bruma: Sombras', enTitle: 'Bruma: Sombras', ordinal: '5', olKey: 'OL300005W', year: 2015, authors: ['Brandon Teste'], volumeKey: 'wd:Q305' },
      { itemId: 'Q306', title: 'Bruma: Braçadeiras', enTitle: 'Bruma: Braçadeiras', ordinal: '6', olKey: 'OL300006W', year: 2016, authors: ['Brandon Teste'], volumeKey: 'wd:Q306' },
    ],
  };

  const resolvedA = await seriesApi.resolveSeriesBooks(rawA, {
    seedBook: lib.presentBook(lib.getBookRow('OL300001W')),
    olModule: mockOl,
    upsertFromOl: lib.upsertFromOl,
    getBookRow: lib.getBookRow,
    presentBook: lib.presentBook,
  });
  assert.equal(resolvedA.books.length, 6);
  assert.deepEqual(resolvedA.books.map((b) => b.id), ['OL300001W', 'OL300002W', 'OL300003W', 'OL300004W', 'OL300005W', 'OL300006W']);

  // Refresh adiciona o 3º volume quando só 1 e 2 estavam na coleção (não colapsa no vol. 1)
  const colBruma = lib.createCollection({
    title: 'Bruma',
    source: 'wikidata',
    external_key: 'wd:Q300000',
    author: 'Brandon Teste',
    items: resolvedA.books.slice(0, 2).map((b) => ({ book_id: b.id, volume_label: b.volume_label, volume_key: b.volume_key })),
  });
  const mockWd = async () => new Response(JSON.stringify({
    results: {
      bindings: rawA.items.slice(0, 3).map((i) => ({
        series: { value: 'http://www.wikidata.org/entity/Q300000' },
        seriesLabel: { value: 'Bruma' },
        item: { value: `http://www.wikidata.org/entity/${i.itemId}` },
        itemLabel: { value: i.title },
        itemEn: { value: i.enTitle },
        ordinal: { value: i.ordinal },
        ol: { value: i.olKey },
        pubYear: { value: String(i.year) },
        authorLabel: { value: 'Brandon Teste' },
      })),
    },
  }), { status: 200 });
  const ref = await lib.refreshCollection(colBruma.id, { fetchImpl: mockWd, olModule: mockOl });
  assert.equal(ref.added.length, 1);
  assert.equal(ref.added[0].id, 'OL300003W');

  // Cenário B: livro manual SEM ol_key ("Saga") e vol. 3 lido ("Saga: C") não engolem os outros volumes
  const manualVol1 = await newBook('Saga', { authors: 'Autora Prefixo' });
  const manualVol3 = await newBook('Saga: C', { authors: 'Autora Prefixo' });
  await call('POST', `/books/${manualVol3.id}/logs`, { rating: 9, finished_on: '2025-02-01' });

  const rawB = {
    title: 'Saga',
    source: 'wikidata',
    external_key: 'wd:Q300009',
    author: 'Autora Prefixo',
    items: [
      { itemId: 'Q311', title: 'Saga', enTitle: 'Saga', ordinal: '1', olKey: null, year: 2010, authors: ['Autora Prefixo'], volumeKey: 'wd:Q311' },
      { itemId: 'Q312', title: 'Saga: B', enTitle: 'Saga: B', ordinal: '2', olKey: null, year: 2011, authors: ['Autora Prefixo'], volumeKey: 'wd:Q312' },
      { itemId: 'Q313', title: 'Saga: C', enTitle: 'Saga: C', ordinal: '3', olKey: null, year: 2012, authors: ['Autora Prefixo'], volumeKey: 'wd:Q313' },
    ],
  };
  const resolvedB = await seriesApi.resolveSeriesBooks(rawB, {
    seedBook: manualVol1,
    olModule: { fetchWorkDoc: async () => null, searchBooks: async () => [] },
    upsertFromOl: lib.upsertFromOl,
    getBookRow: lib.getBookRow,
    presentBook: lib.presentBook,
  });
  assert.equal(resolvedB.books.length, 3);
  assert.equal(resolvedB.books[0].id, manualVol1.id);
  assert.equal(resolvedB.books[0].volume_key, 'wd:Q311');
  assert.notEqual(resolvedB.books[1].id, manualVol1.id);
  assert.notEqual(resolvedB.books[1].id, manualVol3.id);
  assert.equal(resolvedB.books[2].id, manualVol3.id);
  assert.equal(resolvedB.books[2].volume_key, 'wd:Q313');
});

test('provisório só em inglês recebe título em português ao ser promovido, e re-salvar coleção remove desmarcados', async () => {
  const raw = {
    title: 'Série Tradução',
    source: 'wikidata',
    external_key: 'wd:Q400001',
    author: 'Autora Tradução',
    items: [
      { itemId: 'Q411', title: 'Original English', enTitle: 'Original English', ordinal: '1', olKey: 'OL411001W', year: 2021, authors: ['Autora Tradução'], volumeKey: 'wd:Q411' },
      { itemId: 'Q412', title: 'Second Book', enTitle: 'Second Book', ordinal: '2', olKey: 'OL411002W', year: 2022, authors: ['Autora Tradução'], volumeKey: 'wd:Q412' },
    ],
  };

  // Primeira resolução sem OL -> cria provisório com title_is_pt = 0
  const first = await seriesApi.resolveSeriesBooks(raw, {
    seedBook: { authors: ['Autora Tradução'] },
    olModule: { fetchWorkDoc: async () => null, searchBooks: async () => [] },
    upsertFromOl: lib.upsertFromOl,
    getBookRow: lib.getBookRow,
    presentBook: lib.presentBook,
  });
  const prov = first.books[0];
  assert.equal(db.prepare('SELECT title_is_pt FROM books WHERE id = ?').get(prov.id).title_is_pt, 0);

  // Segunda resolução com OL devolvendo tradução em português -> promove e atualiza o título!
  const second = await seriesApi.resolveSeriesBooks(raw, {
    seedBook: { authors: ['Autora Tradução'] },
    olModule: {
      fetchWorkDoc: async (k) => (k === 'OL411001W' ? {
        ol_key: k, title: 'Edição Brasileira', title_is_pt: 1, original_title: 'Original English',
        subtitle: null, authors: ['Autora Tradução'], year: 2021, pages: 310, isbn: null, cover_id: 77, subjects: [],
      } : null),
      searchBooks: async () => [],
    },
    upsertFromOl: lib.upsertFromOl,
    getBookRow: lib.getBookRow,
    presentBook: lib.presentBook,
  });
  assert.equal(second.books[0].id, prov.id);
  assert.equal(second.books[0].title, 'Edição Brasileira');

  // Salva coleção com 2 volumes, depois re-salva desmarcando o 2º -> remove o 2º de collection_items
  const saved = lib.createCollection({
    title: 'Meu Título Customizado',
    source: 'wikidata',
    external_key: 'wd:Q400001',
    items: second.books.map((b) => ({ book_id: b.id, volume_label: b.volume_label, volume_key: b.volume_key })),
  });
  assert.equal(saved.total, 2);

  const resaved = lib.createCollection({
    title: 'Meu Título Customizado',
    source: 'wikidata',
    external_key: 'wd:Q400001',
    items: [{ book_id: second.books[0].id, volume_label: '1', volume_key: 'wd:Q411' }],
    dismissed_keys: ['wd:Q412'],
  });
  assert.equal(resaved.id, saved.id);
  assert.equal(resaved.total, 1);
  assert.deepEqual(resaved.dismissed_keys, ['wd:Q412']);
});

// ---- Regressões da rodada 3 de revisão ----

test('repetir salvamento após falha na coleção não gera conflito 409 nem trava a fila de sincronização', async () => {
  const b = await newBook('Livro Retry Coleção', { pages: 250 });
  const b2 = await newBook('Outro Livro Fila', { pages: 200 });
  const store = syncMod.createMemoryStore();
  const engine = syncMod.createSyncEngine({
    store,
    transport: async ({ method, path, body }) => {
      const res = await fetch(`${base}/api${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      return syncMod.classifyHttpResponse(res, data);
    },
  });
  await engine.init();

  // Simula o fluxo do AddBookSheet: 1º salvar grava estante (synced), mas POST na coleção falha (404)
  let currentBook = b;
  const first = await engine.enqueue({
    kind: 'shelf',
    book: currentBook,
    payload: { status: 'want', owned_formats: ['physical'], on_day: '2026-12-10' },
    expected: { status: currentBook.status ?? null, current_page: currentBook.current_page ?? null },
  });
  assert.equal(first.status, 'synced');
  currentBook = first.result;
  assert.equal((await call('POST', '/collections/999999/items', { book_id: b.id })).status, 404);

  // 2º salvar com mudança de status usa `currentBook` atualizado -> não gera 409 e não trava o próximo item
  const second = await engine.enqueue({
    kind: 'shelf',
    book: currentBook,
    payload: { status: 'reading', owned_formats: ['physical'], on_day: '2026-12-10' },
    expected: { status: currentBook.status ?? null, current_page: currentBook.current_page ?? null },
  });
  assert.equal(second.status, 'synced');
  assert.equal(second.result.status, 'reading');

  // Progresso de outro livro segue normalmente sem bloqueio
  const prog = await engine.enqueue({
    kind: 'progress',
    book: b2,
    payload: { page: 50, on_day: '2026-12-10' },
    expected: { status: b2.status ?? null, current_page: b2.current_page ?? null },
  });
  assert.equal(prog.status, 'synced');
  assert.equal(engine.getState().blockedItem, null);

  // Transição reading(current_page=50) -> want -> reading propagando current_page em onSaved/handleSaved (online e offline)
  const bReading = await newBook('Livro Lendo Pagina', { pages: 300 });
  await call('POST', `/books/${bReading.id}/progress`, { page: 50, on_day: '2026-12-10' });
  let uiBook = lib.presentBook(lib.getBookRow(bReading.id));
  assert.equal(uiBook.status, 'reading');
  assert.equal(uiBook.current_page, 50);

  // Online: reading(50) -> want zera current_page no snapshot retornado por onSaved
  const toWant = await engine.enqueue({
    kind: 'shelf',
    book: uiBook,
    payload: { status: 'want', owned_formats: [], on_day: '2026-12-10' },
    expected: { status: uiBook.status ?? null, current_page: uiBook.current_page ?? null },
  });
  assert.equal(toWant.status, 'synced');
  uiBook = { ...uiBook, status: toWant.result.status, current_page: toWant.result.current_page ?? null, owned_formats: toWant.result.owned_formats };
  assert.equal(uiBook.current_page, null);

  const backToReading = await engine.enqueue({
    kind: 'shelf',
    book: uiBook,
    payload: { status: 'reading', owned_formats: [], on_day: '2026-12-10' },
    expected: { status: uiBook.status ?? null, current_page: uiBook.current_page ?? null },
  });
  assert.equal(backToReading.status, 'synced');
  assert.equal(engine.getState().blockedItem, null);

  // Offline: reading(50) -> want -> reading enfileirados em sequência drenam sem 409
  const bOffline = await newBook('Livro Offline Pagina', { pages: 300 });
  await call('POST', `/books/${bOffline.id}/progress`, { page: 50, on_day: '2026-12-10' });
  let offlineOnline = false;
  const offEngine = syncMod.createSyncEngine({
    store: syncMod.createMemoryStore(),
    transport: async ({ method, path, body }) => {
      if (!offlineOnline) return { ok: false, kind: 'transient', status: 503, message: 'offline' };
      const res = await fetch(`${base}/api${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      return syncMod.classifyHttpResponse(res, data);
    },
  });
  await offEngine.init();

  let offBook = lib.presentBook(lib.getBookRow(bOffline.id));
  const q1 = await offEngine.enqueue({
    kind: 'shelf',
    book: offBook,
    payload: { status: 'want', owned_formats: [], on_day: '2026-12-10' },
    expected: { status: offBook.status ?? null, current_page: offBook.current_page ?? null },
  });
  assert.equal(q1.status, 'queued');
  // Projeção equivalente ao AddBookSheet/handleSaved ao enfileirar
  offBook = { ...offBook, status: 'want', current_page: null, owned_formats: [] };

  const q2 = await offEngine.enqueue({
    kind: 'shelf',
    book: offBook,
    payload: { status: 'reading', owned_formats: [], on_day: '2026-12-10' },
    expected: { status: offBook.status ?? null, current_page: offBook.current_page ?? null },
  });
  assert.equal(q2.status, 'queued');

  offlineOnline = true;
  await offEngine.flush();
  assert.equal(offEngine.getState().blockedItem, null);
  assert.equal(offEngine.getState().pendingCount, 0);
  assert.equal(lib.presentBook(lib.getBookRow(bOffline.id)).status, 'reading');

  // Garante que sheets.js e search.js propagam current_page nos caminhos de salvamento
  const sheetsSrc = readFileSync(join(import.meta.dirname, '..', 'public', 'app', 'sheets.js'), 'utf8');
  const searchSrc = readFileSync(join(import.meta.dirname, '..', 'public', 'app', 'views', 'search.js'), 'utf8');
  assert.match(sheetsSrc, /current_page:\s*bookRef\.current\.current_page \?\? null/);
  assert.match(sheetsSrc, /current_page:\s*\(targetStatus === 'reading' \|\| targetStatus === 'dropped'\)/);
  assert.match(searchSrc, /current_page:\s*refreshed\.current_page \?\? null/);
});

test('chaves OL redirecionadas offline preservam livro lido, provisório substituído não duplica na coleção e títulos repetidos na OL não dão 500', async () => {
  // 1) Livro lido na estante com chave OL redirecionada (OL257939W) enquanto Wikidata aponta para OL1955946W com OL offline
  lib.upsertFromOl({
    ol_key: 'OL257939W', title: 'A Clash of Kings', title_is_pt: 0, original_title: null,
    subtitle: null, authors: ['George R. R. Martin'], year: 1998, pages: 768, isbn: null, cover_id: null, subjects: [],
  });
  await call('POST', '/books/OL257939W/logs', { rating: 10, finished_on: '2024-03-01' });

  const rawRedirect = {
    title: 'Gelo e Fogo',
    source: 'wikidata',
    external_key: 'wd:Q45875',
    author: 'George R. R. Martin',
    items: [
      { itemId: 'Q185662', title: 'A Game of Thrones', enTitle: 'A Game of Thrones', ordinal: '1', olKey: 'OL257943W', olKeys: ['OL257943W'], year: 1996, authors: ['George R. R. Martin'], volumeKey: 'wd:Q185662' },
      { itemId: 'Q300370', title: 'A Clash of Kings', enTitle: 'A Clash of Kings', ordinal: '2', olKey: 'OL1955946W', olKeys: ['OL1955946W'], year: 1998, authors: ['George R. R. Martin'], volumeKey: 'wd:Q300370' },
    ],
  };
  const resolvedOffline = await seriesApi.resolveSeriesBooks(rawRedirect, {
    seedBook: lib.presentBook(lib.getBookRow('OL257939W')),
    olModule: { fetchWorkDoc: async () => null, searchBooks: async () => [] },
    upsertFromOl: lib.upsertFromOl,
    getBookRow: lib.getBookRow,
    presentBook: lib.presentBook,
  });
  assert.equal(resolvedOffline.books.length, 2);
  assert.equal(resolvedOffline.books[1].id, 'OL257939W');
  assert.equal(resolvedOffline.books[1].status, 'read');

  // 2) Re-salvar coleção substituindo provisório s_... por obra real com mesmo volume_key não duplica o volume
  const provBook = await newBook('Vol Provisório', { authors: 'Autora Dup' });
  const realBook = await newBook('Vol Real', { authors: 'Autora Dup' });
  const col1 = lib.createCollection({
    title: 'Coleção Sem Duplicata',
    source: 'wikidata',
    external_key: 'wd:Q919191',
    items: [
      { book_id: resolvedOffline.books[0].id, volume_label: '1', volume_key: 'wd:Q911' },
      { book_id: provBook.id, volume_label: '2', volume_key: 'wd:Q912' },
    ],
  });
  assert.equal(col1.total, 2);

  const col2 = lib.createCollection({
    title: 'Coleção Sem Duplicata',
    source: 'wikidata',
    external_key: 'wd:Q919191',
    items: [
      { book_id: resolvedOffline.books[0].id, volume_label: '1', volume_key: 'wd:Q911' },
      { book_id: realBook.id, volume_label: '2', volume_key: 'wd:Q912' },
    ],
  });
  assert.equal(col2.id, col1.id);
  assert.equal(col2.total, 2);
  assert.ok(col2.books.some((x) => x.id === realBook.id));
  assert.ok(!col2.books.some((x) => x.id === provBook.id));

  // 2b) Se o volume salvo já foi lido e tem rótulo personalizado, re-salvar com obra não lida preserva o lido e o rótulo
  await call('POST', `/books/${realBook.id}/logs`, { rating: 8, finished_on: '2025-05-01' });
  db.prepare('UPDATE collection_items SET volume_label = ? WHERE collection_id = ? AND book_id = ?')
    .run('Dois (custom)', col2.id, realBook.id);
  const unreadAlt = await newBook('Vol Cache Não Lido', { authors: 'Autora Dup' });
  const col3 = lib.createCollection({
    title: 'Coleção Sem Duplicata',
    source: 'wikidata',
    external_key: 'wd:Q919191',
    items: [
      { book_id: resolvedOffline.books[0].id, volume_label: '1', volume_key: 'wd:Q911' },
      { book_id: unreadAlt.id, volume_label: '2', volume_key: 'wd:Q912' },
    ],
    apply_shelf: { primary_book_id: resolvedOffline.books[0].id, status: 'want', collection_status: 'want' },
  });
  assert.equal(col3.total, 2);
  assert.equal(col3.read, 1);
  const kept = col3.books.find((x) => x.id === realBook.id);
  assert.ok(kept, 'volume lido preservado na coleção');
  assert.equal(kept.volume_label, 'Dois (custom)');
  assert.equal(lib.presentBook(lib.getBookRow(unreadAlt.id)).status, null, 'obra não lida não entrou em Quero ler por engano');

  // 2c) Quando a duplicata não lida B É o primary_book_id, o livro A com histórico fica intacto na estante e B recebe a escolha sem 409
  const readingA = await newBook('Vol Lendo A', { authors: 'Autora Prim', pages: 300 });
  await call('POST', `/books/${readingA.id}/progress`, { page: 120, on_day: '2026-12-10' });
  await call('PUT', `/books/${readingA.id}/shelf`, { owned_formats: ['physical'] });
  const unreadB = await newBook('Vol Duplicata B', { authors: 'Autora Prim', pages: 300 });
  const colPrim1 = lib.createCollection({
    title: 'Coleção Primário Duplicado',
    source: 'wikidata',
    external_key: 'wd:Q929292',
    items: [
      { book_id: resolvedOffline.books[0].id, volume_label: '1', volume_key: 'wd:Q921' },
      { book_id: readingA.id, volume_label: '2', volume_key: 'wd:Q922' },
    ],
  });
  const colPrim2 = lib.createCollection({
    title: 'Coleção Primário Duplicado',
    source: 'wikidata',
    external_key: 'wd:Q929292',
    items: [
      { book_id: resolvedOffline.books[0].id, volume_label: '1', volume_key: 'wd:Q921' },
      { book_id: unreadB.id, volume_label: '2', volume_key: 'wd:Q922' },
    ],
    apply_shelf: { primary_book_id: unreadB.id, status: 'want', collection_status: 'want', owned_formats: [] },
  });
  assert.equal(colPrim2.id, colPrim1.id);
  const afterA = lib.presentBook(lib.getBookRow(readingA.id));
  assert.equal(afterA.status, 'reading');
  assert.equal(afterA.current_page, 120);
  assert.deepEqual(afterA.owned_formats, ['physical']);
  const afterB = lib.presentBook(lib.getBookRow(unreadB.id));
  assert.equal(afterB.status, 'want');
  assert.ok(colPrim2.books.some((x) => x.id === unreadB.id));
  // Próximo ajuste em B usando o estado retornado pela coleção não gera 409
  const nextB = await call('PUT', `/books/${unreadB.id}/shelf`, {
    status: 'reading',
    owned_formats: ['ebook'],
    expected: { status: afterB.status, current_page: afterB.current_page ?? null },
  });
  assert.equal(nextB.status, 200);
  assert.equal(nextB.json.status, 'reading');

  // 3) Série da Open Library com dois volumes de mesmo título sem resposta de fetchWorkDoc não falha com UNIQUE constraint
  // e provisórios de série OL ficam ocultos enquanto sem vínculo, mas aparecem na busca local quando entram na estante
  const rawSameTitleOl = {
    title: 'Série OL Repetida',
    source: 'openlibrary',
    external_key: 'ol:OL77777L',
    author: 'Autora Repetida',
    items: [
      { title: 'Mesmo Título OL Único', enTitle: 'Mesmo Título OL Único', ordinal: '1', olKey: 'OL666001W', volumeKey: 'ol:OL666001W', year: null, authors: [] },
      { title: 'Mesmo Título OL Único', enTitle: 'Mesmo Título OL Único', ordinal: '2', olKey: 'OL666002W', volumeKey: 'ol:OL666002W', year: null, authors: [] },
    ],
  };
  const resolvedSame = await seriesApi.resolveSeriesBooks(rawSameTitleOl, {
    seedBook: { authors: ['Autora Repetida'] },
    olModule: { fetchWorkDoc: async () => null, searchBooks: async () => [] },
    upsertFromOl: lib.upsertFromOl,
    getBookRow: lib.getBookRow,
    presentBook: lib.presentBook,
  });
  assert.equal(resolvedSame.books.length, 2);
  assert.notEqual(resolvedSame.books[0].id, resolvedSame.books[1].id);
  assert.equal(lib.searchLocal('Mesmo Título OL Único').length, 0);
  await call('PUT', `/books/${resolvedSame.books[0].id}/shelf`, { status: 'want' });
  assert.ok(lib.searchLocal('Mesmo Título OL Único').some((x) => x.id === resolvedSame.books[0].id));
});
