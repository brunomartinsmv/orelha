import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'orelha-bf-'));
process.env.ORELHA_DATA_DIR = dir;
process.env.ORELHA_NO_ENRICH = '1';

const { db } = await import('../server/db.js');
const { parseCsv, importCsv, importOrelhaJson, enrichImported } = await import('../server/importers.js');
const { upsertFromOl, getBookRow, presentBook } = await import('../server/library.js');
const seriesApi = await import('../server/series.js');
const rec = await import('../server/recommend.js');
const { extractQuotes, dailyQuote } = await import('../server/quotations.js');
const { isbn10To13, isbnCanonicalKey, safeOlWorkKey } = await import('../server/text.js');

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function resetDb() {
  db.exec(`
    DELETE FROM favorites; DELETE FROM list_items; DELETE FROM lists;
    DELETE FROM collection_items; DELETE FROM collections;
    DELETE FROM quotes; DELETE FROM progress; DELETE FROM drops;
    DELETE FROM loans; DELETE FROM logs; DELETE FROM shelf;
    DELETE FROM books; DELETE FROM api_cache;
  `);
}

function withFetch(t, impl) {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  t.after(() => {
    globalThis.fetch = original;
  });
}

test('normalização não-latina preserva recomendações, sameAuthor e citações', () => {
  const crime = {
    id: 'b1',
    ol_key: 'OL1W',
    title: 'Crime e Castigo',
    original_title: 'Преступление и наказание',
    authors: ['Фёдор Достоевский'],
    subjects: ['Russian literature'],
    rating: 10,
    status: 'read',
  };
  const shelf = rec.shelfIndex([crime]);
  assert.ok(!shelf.titles.has(''));
  assert.ok(!shelf.stems.has(''));
  assert.ok(!shelf.authors.has(''));

  const karamazov = {
    ol_key: 'OL2W',
    title: 'Os Irmãos Karamázov',
    original_title: 'Братья Карамазовы',
    title_is_pt: 1,
    authors: ['Фёдор Достоевский'],
    cover_id: 10,
    signals: { avg: 4.5, count: 100, log: 1000, subjects: ['Russian literature'] },
  };
  const murakami = {
    ol_key: 'OL3W',
    title: 'Kafka à Beira-Mar',
    original_title: '海辺のカフカ',
    title_is_pt: 1,
    authors: ['村上春樹'],
    cover_id: 11,
    signals: { avg: 4.3, count: 100, log: 1000, subjects: ['Magic realism'] },
  };
  assert.equal(rec.isWorthShowing(karamazov, shelf), true);
  assert.equal(rec.isWorthShowing(murakami, shelf), true);
  assert.equal(rec.sameAuthor('村上春樹', '太宰治'), false);
  assert.equal(rec.sameAuthor('村上春樹', '村上春樹'), true);

  // quotations.js não casa cabeçalho vazio quando o livro tem original_title não-latino.
  const authorPage = {
    title: 'Haruki Murakami',
    text: 'Biografia.\n== !!! ==\n* "Frase que não pertence à obra."\n== ノルウェイの森 ==\n* "Frase legítima da obra em japonês."',
  };
  const quotes = extractQuotes(authorPage, {
    title: 'Norwegian Wood',
    original_title: 'ノルウェイの森',
    authors: ['Haruki Murakami'],
  });
  assert.deepEqual(quotes.map((q) => q.text), ['Frase legítima da obra em japonês.']);
});

test('StoryGraph trata múltiplas releituras em "Dates Read" e intervalos ISO com hífen', () => {
  resetDb();
  const csv = [
    'Title,Authors,ISBN/UID,Format,Read Status,Last Date Read,Dates Read,Read Count,Star Rating,Review',
    'Duna,Frank Herbert,9780441172719,paperback,read,2024/01/30,"2022/05/01-2022/05/10, 2024/01/02-2024/01/30",2,4.5,Relido com gosto',
    'Solaris,Stanislaw Lem,9788576573500,paperback,read,2025-02-20,2025-02-01 - 2025-02-20,1,4.0,Clássico',
  ].join('\n');

  const first = importCsv(csv);
  assert.equal(first.format, 'StoryGraph');
  assert.equal(first.books_added, 2);
  assert.equal(first.logs_added, 3);

  const dune = db.prepare('SELECT id FROM books WHERE title = ?').get('Duna');
  const duneLogs = db.prepare('SELECT started_on, finished_on, rating, review, reread FROM logs WHERE book_id = ? ORDER BY finished_on').all(dune.id).map((r) => ({ ...r }));
  assert.deepEqual(duneLogs, [
    { started_on: '2022-05-01', finished_on: '2022-05-10', rating: null, review: null, reread: 0 },
    { started_on: '2024-01-02', finished_on: '2024-01-30', rating: 9, review: 'Relido com gosto', reread: 1 },
  ]);

  const solaris = db.prepare('SELECT id FROM books WHERE title = ?').get('Solaris');
  const solarisLog = { ...db.prepare('SELECT started_on, finished_on FROM logs WHERE book_id = ?').get(solaris.id) };
  assert.deepEqual(solarisLog, { started_on: '2025-02-01', finished_on: '2025-02-20' });

  // Reimportação é idempotente.
  const second = importCsv(csv);
  assert.equal(second.books_added, 0);
  assert.equal(second.logs_added, 0);
});

test('deduplicação ISBN-10 <-> ISBN-13, promoção de status, guarda de drops e parseCsv CR-only/aspas', () => {
  assert.equal(isbn10To13('0441172717'), '9780441172719');
  assert.equal(isbnCanonicalKey('0441172717'), isbnCanonicalKey('9780441172719'));

  // parseCsv aceita CR-only e aspas literais no meio de célula não-aspada.
  const crRows = parseCsv('Title,Author\rO "Grande" Livro,Autora A\rSegundo Livro,Autora B\r');
  assert.deepEqual(crRows, [
    { Title: 'O "Grande" Livro', Author: 'Autora A' },
    { Title: 'Segundo Livro', Author: 'Autora B' },
  ]);

  resetDb();
  // Livro inserido com ISBN-10 em want -> importar CSV com ISBN-13 equivalente e status read deduplica e promove.
  importCsv('Title,Author,ISBN,Bookshelves\nDuna,Frank Herbert,0441172717,quero-ler\n');
  const afterRead = importCsv('Title,Author,ISBN13,Bookshelves,Date Read,My Rating\nDuna,Frank Herbert,9780441172719,read,2025/04/10,5\n');
  assert.equal(afterRead.books_added, 0);
  assert.equal(afterRead.logs_added, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM books').get().n, 1);
  const shelfAfterRead = db.prepare('SELECT status FROM shelf').get();
  assert.equal(shelfAfterRead.status, 'read');

  // Importar linha dropped para livro já marcado como read não insere em drops.
  importCsv('Title,Author,ISBN13,Bookshelves\nDuna,Frank Herbert,9780441172719,abandonei\n');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM drops').get().n, 0);

  // importOrelhaJson descarta ol_key inválida e deduplica ISBN-10 <-> ISBN-13.
  assert.equal(safeOlWorkKey('../hack'), null);
  assert.equal(safeOlWorkKey('OL999W'), 'OL999W');
  const jsonRes = importOrelhaJson({
    app: 'orelha',
    books: [
      { id: 'ext_1', title: 'Duna', authors: ['Frank Herbert'], isbn: '9780441172719', ol_key: '../traversal' },
      { id: 'ext_2', title: 'Novo Seguro', authors: ['Autora'], ol_key: '../../evil' },
    ],
  });
  assert.equal(jsonRes.books_added, 1);
  const novo = db.prepare('SELECT ol_key FROM books WHERE title = ?').get('Novo Seguro');
  assert.equal(novo.ol_key, null);
});

test('enrichImported valida título/autor, aproveita BrasilAPI e protege ol_key em user_edited = 1', async (t) => {
  resetDb();
  // 1) Livro sem ISBN cujo melhor resultado na OL é outra obra -> NÃO deve vincular ol_key errada.
  db.prepare(`INSERT INTO books (id, title, authors, source) VALUES ('imp_wrong', 'Contos do Interior', '["Autora Nacional"]', 'import')`).run();
  // 2) Livro com ISBN encontrado apenas na BrasilAPI (ol_key: null) -> deve preencher pages/year/description/subjects.
  db.prepare(`INSERT INTO books (id, title, authors, isbn, source) VALUES ('imp_br', 'Livro Nacional', '["Escritora BR"]', '9788535902778', 'import')`).run();
  // 3) Livro editado pelo usuário (user_edited = 1) com match válido -> preenche cover_id sem sobrescrever ol_key nem subjects.
  db.prepare(`INSERT INTO books (id, title, authors, subjects, source, user_edited) VALUES ('imp_ed', 'Obra Editada', '["Fulana de Tal"]', '["Terror"]', 'import', 1)`).run();

  withFetch(t, async (url) => {
    const u = String(url);
    if (u.includes('brasilapi.com.br/api/isbn/v1/9788535902778')) {
      return new Response(JSON.stringify({
        title: 'Livro Nacional',
        authors: ['Escritora BR'],
        year: 2022,
        page_count: 312,
        subjects: ['Fiction', 'Literatura brasileira'],
        synopsis: 'Sinopse vinda da BrasilAPI.',
      }), { status: 200 });
    }
    if (u.includes('isbn%3A9788535902778')) {
      return new Response(JSON.stringify({ docs: [] }), { status: 200 });
    }
    if (u.includes('Contos+do+Interior')) {
      return new Response(JSON.stringify({
        docs: [{ key: '/works/OL99991W', title: 'Completely Unrelated Book', author_name: ['Other Person'], cover_i: 111 }],
      }), { status: 200 });
    }
    if (u.includes('Obra+Editada')) {
      return new Response(JSON.stringify({
        docs: [{ key: '/works/OL99992W', title: 'Obra Editada', author_name: ['Fulana de Tal'], cover_i: 222, subject: ['Fantasy'] }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ docs: [] }), { status: 200 });
  });

  delete process.env.ORELHA_NO_ENRICH;
  try {
    await enrichImported({ delayMs: 0 });
  } finally {
    process.env.ORELHA_NO_ENRICH = '1';
  }

  const wrong = db.prepare('SELECT ol_key, cover_id, details_at FROM books WHERE id = ?').get('imp_wrong');
  assert.equal(wrong.ol_key, null);
  assert.equal(wrong.cover_id, null);
  assert.ok(wrong.details_at);

  const br = db.prepare('SELECT ol_key, pages, year, description, subjects, details_at FROM books WHERE id = ?').get('imp_br');
  assert.equal(br.ol_key, null);
  assert.equal(br.pages, 312);
  assert.equal(br.year, 2022);
  assert.equal(br.description, 'Sinopse vinda da BrasilAPI.');
  assert.deepEqual(JSON.parse(br.subjects), ['Literatura brasileira']);
  assert.ok(br.details_at);

  const ed = db.prepare('SELECT ol_key, cover_id, subjects, details_at FROM books WHERE id = ?').get('imp_ed');
  assert.equal(ed.ol_key, null);
  assert.equal(ed.cover_id, 222);
  assert.deepEqual(JSON.parse(ed.subjects), ['Terror']);
  assert.ok(ed.details_at);
});

test('series.js: authorsMatch trata nomes invertidos e sufixos, e reaproveita cache /works/:id.json', async () => {
  assert.equal(seriesApi.authorsMatch(['Márquez, Gabriel García'], ['Gabriel García Márquez']), true);
  assert.equal(seriesApi.authorsMatch(['Itamar Vieira Júnior'], ['Itamar Vieira Junior']), true);
  assert.equal(seriesApi.authorsMatch(['José Carlos Júnior'], ['Itamar Vieira Junior']), false);
  assert.equal(seriesApi.authorsMatch(['Martin Luther King, Jr.'], ['Stephen King']), false);
  assert.equal(seriesApi.authorsMatch(['Tolkien, J.R.R.'], ['John Ronald Reuel Tolkien']), true);

  resetDb();
  // Pré-popula api_cache na chave compartilhada com openlibrary.js (sem prefixo series:).
  const workUrl = 'https://openlibrary.org/works/OL700W.json';
  db.prepare('INSERT INTO api_cache (key, value, expires_at) VALUES (?, ?, ?)').run(
    workUrl,
    JSON.stringify({ title: 'Livro 1', series: [{ series: { key: '/series/OL700L' } }] }),
    Date.now() + 86_400_000,
  );

  const fetchedUrls = [];
  const mockFetch = async (url) => {
    const s = String(url);
    fetchedUrls.push(s);
    if (s.endsWith('/series/OL700L.json')) return new Response(JSON.stringify({ name: 'Trilogia Teste' }), { status: 200 });
    if (s.endsWith('/series/OL700L/seeds.json')) {
      return new Response(JSON.stringify({
        entries: [
          { url: '/works/OL700W', title: 'Livro 1' },
          { url: '/works/OL701W', title: 'Livro 2' },
        ],
      }), { status: 200 });
    }
    return new Response('', { status: 404 });
  };

  const found = await seriesApi.fetchOpenLibrarySeriesByWork('OL700W', { fetchImpl: mockFetch });
  assert.equal(found.title, 'Trilogia Teste');
  assert.ok(!fetchedUrls.includes(workUrl), 'não deveria buscar /works/OL700W.json novamente');

  // resolveSeriesBooks casa livro local via índice único (incluindo ISBN-10 <-> ISBN-13).
  db.prepare(`INSERT INTO books (id, title, authors, isbn, source) VALUES ('loc_1', 'Livro 1', '["Autora Série"]', '0441172717', 'manual')`).run();
  db.prepare(`INSERT INTO shelf (book_id, status) VALUES ('loc_1', 'read')`).run();
  const resolved = await seriesApi.resolveSeriesBooks(found, {
    seedBook: { id: 'loc_1', authors: ['Autora Série'] },
    olModule: {
      fetchWorkDoc: async (k) => ({
        ol_key: k,
        title: k === 'OL700W' ? 'Livro 1' : 'Livro 2',
        title_is_pt: 1,
        original_title: null,
        subtitle: null,
        authors: ['Autora Série'],
        year: 2020,
        pages: 200,
        isbn: k === 'OL700W' ? '9780441172719' : null,
        cover_id: 50,
        subjects: [],
      }),
    },
    upsertFromOl,
    getBookRow,
    presentBook,
    batchDelayMs: 0,
  });
  assert.equal(resolved.books[0].id, 'loc_1');
  assert.equal(resolved.books.length, 2);
});

test('recommend.js evita falsos positivos de gênero/stem e deduplica gêneros antes do corte em pickSeeds', () => {
  // "Terrorism" não vira Terror; "Brazil -- History" não vira Literatura brasileira.
  assert.deepEqual(rec.genresOf(['Terrorism', 'War on Terror', 'Reign of Terror']), []);
  assert.deepEqual(rec.genresOf(['Brazil -- History', 'Brazilian cooking']), []);
  assert.deepEqual(rec.genresOf(['Terror']), ['horror']);
  assert.deepEqual(rec.genresOf(['Literatura brasileira']), ['brazilian']);
  assert.equal(rec.belongsTo(['Fantasy'], 'desconhecido'), false);

  // Stem curto de 1 palavra na estante não bloqueia obra sem relação de outro autor.
  const shelf = rec.shelfIndex([
    { id: 'c1', title: 'A Cidade', authors: ['Autora A'] },
    { id: 'c2', title: 'Fundação', authors: ['Isaac Asimov'] },
  ]);
  const unrelated1 = { ol_key: 'OL10W', title: 'Cidade de Deus', authors: ['Paulo Lins'], cover_id: 1, signals: { avg: 4.5, count: 50, log: 500, subjects: [] } };
  const unrelated2 = { ol_key: 'OL11W', title: 'A Fundação do Império Romano', authors: ['Historiador X'], cover_id: 2, signals: { avg: 4.2, count: 50, log: 500, subjects: [] } };
  assert.equal(rec.isWorthShowing(unrelated1, shelf), true);
  assert.equal(rec.isWorthShowing(unrelated2, shelf), true);

  // pickSeeds: 10 livros nota 5 de um único gênero não escondem outros gêneros; livros dropped são excluídos.
  const manyBrazilian = Array.from({ length: 10 }, (_, i) => ({
    id: `br_${i}`,
    title: `Brasil ${String(i).padStart(2, '0')}`,
    subjects: ['Literatura brasileira'],
    rating: 10,
    status: 'read',
  }));
  const books = [
    ...manyBrazilian,
    { id: 'sf_1', title: 'Duna', subjects: ['Science fiction'], rating: 8, status: 'read' },
    { id: 'fa_1', title: 'O Hobbit', subjects: ['Fantasy'], rating: 8, status: 'read' },
    { id: 'dr_1', title: 'Abandonado Nota Alta', subjects: ['Poetry'], rating: 10, status: 'dropped' },
  ];
  const seeds = rec.pickSeeds(books, { day: 0, count: 3 });
  assert.equal(seeds.length, 3);
  assert.equal(new Set(seeds.map((s) => s.genres[0])).size, 3);
  assert.ok(!seeds.some((s) => s.id === 'dr_1'));
});

test('quotations.js trata continue sem cache negativo, protege "|", limpa <br>/<i>, evita regex gananciosa e não trava /home', async () => {
  resetDb();
  // 1) <br>, <i> e aspas na atribuição.
  const page = {
    title: 'Memórias Póstumas',
    text: [
      'Romance de [[Machado de Assis]].',
      '* "Ao vencedor,<br/> as <i>batatas</i>."',
      '* "A vida é curta." — Machado de Assis, em "Memórias Póstumas"',
    ].join('\n'),
  };
  const extracted = extractQuotes(page, { title: 'Memórias Póstumas', authors: ['Machado de Assis'] });
  assert.deepEqual(extracted.map((q) => q.text), [
    'Ao vencedor, as batatas.',
    'A vida é curta.',
  ]);

  // 2) Resposta truncada com `continue` não grava cache negativo de 7 dias para página omitida.
  const now = Date.UTC(2026, 11, 1);
  const bookA = { id: 'qa', title: 'Obra A', authors: ['Autor A'], status: 'reading' };
  const bookPipe = { id: 'qp', title: 'Obra | Com Pipe', authors: ['Autor B'], status: 'reading' };
  const seenTitles = [];
  await dailyQuote([bookA, bookPipe], {
    now,
    fetchImpl: async (url) => {
      const titlesParam = url.searchParams.get('titles');
      seenTitles.push(titlesParam);
      assert.ok(!titlesParam.includes('Com Pipe'), 'título com "|" não pode ir para o lote');
      return new Response(JSON.stringify({
        continue: { rvcontinue: '123|456' },
        query: {
          pages: [
            { title: 'Obra A' }, // existe, mas revisions truncada por continue!
            { title: 'Autor A', missing: true },
            { title: 'Autor B', missing: true },
          ],
        },
      }), { status: 200 });
    },
  });
  assert.equal(db.prepare('SELECT value FROM api_cache WHERE key = ?').get('wikiquote:page:v1:Obra A'), undefined);
  assert.equal(db.prepare('SELECT value FROM api_cache WHERE key = ?').get('wikiquote:page:v1:Autor A').value, 'null');

  // 3) Fetch lento não bloqueia além de waitMs, mas popula api_cache em segundo plano.
  const slowBook = { id: 'qs', title: 'Obra Lenta', authors: ['Autora Lenta'], status: 'reading' };
  let finishSlow;
  const slowDone = new Promise((resolve) => { finishSlow = resolve; });
  const t0 = Date.now();
  const immediate = await dailyQuote([slowBook], {
    now: now + 10_000,
    waitMs: 30,
    fetchImpl: async () => {
      await new Promise((r) => setTimeout(r, 120));
      finishSlow();
      return new Response(JSON.stringify({
        query: {
          pages: [
            { title: 'Obra Lenta', revisions: [{ slots: { main: { content: 'De Autora Lenta.\n* "Citação chegou em segundo plano."' } } }] },
            { title: 'Autora Lenta', missing: true },
          ],
        },
      }), { status: 200 });
    },
  });
  const elapsed = Date.now() - t0;
  assert.equal(immediate, null);
  assert.ok(elapsed < 100, `esperava retorno rápido (<100ms), levou ${elapsed}ms`);

  await slowDone;
  await new Promise((r) => setTimeout(r, 20));
  const cachedQuote = await dailyQuote([slowBook], {
    now: now + 10_000,
    fetchImpl: () => assert.fail('deveria ler do cache preenchido em segundo plano'),
  });
  assert.equal(cachedQuote?.text, 'Citação chegou em segundo plano.');
});
