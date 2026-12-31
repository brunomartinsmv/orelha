import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApiCaller } from './api-caller.js';
import { freePort } from './free-port.js';

const dir = mkdtempSync(join(tmpdir(), 'orelha-comics-'));
process.env.ORELHA_DATA_DIR = dir;
process.env.ORELHA_NO_ENRICH = '1';
process.env.ORELHA_NO_QUOTES = '1';

const { db } = await import('../server/db.js');
const { createApp } = await import('../server/app.js');
const lib = await import('../server/library.js');
const ol = await import('../server/openlibrary.js');
const { parseComicQuery, resetGcdCooldown, resolveComicSearchNames, searchGcdSeries } = await import('../server/comics-catalog.js');
const { extractCollects } = await import('../server/applebooks.js');
const { parseCblReadingList, parseReadingOrderText } = await import('../server/comic-guides.js');
const sync = await import('../public/app/sync.js');

let server;
let call;
let serverOrigin;
let mockFetch = null;
const realFetch = globalThis.fetch;

before(async () => {
  const port = await freePort();
  serverOrigin = `http://127.0.0.1:${port}`;
  server = createApp(
    { port, publicPort: 8443, tailnetHost: 'mac.example.ts.net', allowedDevices: { mac: ['100.64.0.10'] } },
    {
      fetchImpl: (url, opts) => (mockFetch ? mockFetch(url, opts) : Promise.reject(new Error(`Rede inesperada: ${url}`))),
    },
  );
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  call = createApiCaller(`${serverOrigin}/api`);
});

after(() => {
  globalThis.fetch = realFetch;
  server.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  mockFetch = null;
  globalThis.fetch = realFetch;
  resetGcdCooldown();
  db.exec(`
    DELETE FROM reading_guide_items;
    DELETE FROM reading_guides;
    DELETE FROM favorites;
    DELETE FROM collection_items;
    DELETE FROM collections;
    DELETE FROM list_items;
    DELETE FROM lists;
    DELETE FROM quotes;
    DELETE FROM progress;
    DELETE FROM drops;
    DELETE FROM loans;
    DELETE FROM logs;
    DELETE FROM shelf;
    DELETE FROM books;
    DELETE FROM api_cache;
    DELETE FROM settings;
  `);
});

test('modo quadrinhos vem desligado, ativa em Ajustes e valida opção', async () => {
  const p0 = (await call('GET', '/profile')).json;
  assert.equal(p0.comic_mode, false);
  assert.equal(p0.comic_counts, undefined);

  const h0 = (await call('GET', '/home')).json;
  assert.equal(h0.comic_mode, false);
  assert.equal(h0.comics, null);

  const invalid = await call('PUT', '/settings', { comic_mode: 'sim' });
  assert.equal(invalid.status, 400);

  const on = (await call('PUT', '/settings', { comic_mode: true })).json;
  assert.equal(on.comic_mode, true);
  assert.deepEqual(on.comic_counts, {
    comics_read: 0,
    comics_reading: 0,
    comics_want: 0,
    guides: 0,
    guide_issues_read: 0,
  });

  const off = (await call('PUT', '/settings', { comic_mode: false })).json;
  assert.equal(off.comic_mode, false);
});

test('encadernados somam em livros lidos, meta e números enquanto edições avulsas ficam só em quadrinhos e diário', async () => {
  await call('PUT', '/settings', { comic_mode: true, goal: 12 });
  const currentYear = new Date().getFullYear();

  const book = (await call('POST', '/books', {
    title: 'Dom Casmurro',
    authors: 'Machado de Assis',
    pages: 256,
    status: 'want',
  })).json;
  await call('POST', `/books/${book.id}/logs`, { finished_on: `${currentYear}-05-10`, rating: 10 });

  const comic = (await call('POST', '/books', {
    title: 'S.H.I.E.L.D.: Architects of Forever',
    media_type: 'comic',
    comic_format: 'tpb',
    publisher: 'Marvel',
    series_name: 'S.H.I.E.L.D.',
    series_year: 2010,
    issue_number: '#1-6',
    issues_count: 6,
    collects: 'S.H.I.E.L.D. (2010) #1-6',
    credits: { writer: 'Jonathan Hickman', artist: 'Dustin Weaver', colorist: 'Christina Strain' },
    characters: 'Leonardo da Vinci, Isaac Newton, Howard Stark',
    universe: 'Universo 616',
    pages: 192,
    year: 2011,
    status: 'reading',
    owned_formats: ['cbz', 'subscription'],
  })).json;

  const singleIssue = (await call('POST', '/books', {
    title: 'Secret Wars (2015) #1',
    media_type: 'comic',
    comic_format: 'issue',
    publisher: 'Marvel',
    series_name: 'Secret Wars',
    series_year: 2015,
    issue_number: '#1',
    issues_count: 1,
    pages: 24,
    year: 2015,
    status: 'want',
  })).json;

  assert.equal(comic.media_type, 'comic');
  assert.equal(comic.publisher, 'Marvel');
  assert.deepEqual(comic.authors, ['Jonathan Hickman', 'Dustin Weaver']);
  assert.deepEqual(comic.owned_formats, ['cbz', 'subscription']);

  // Atualiza progresso por edição e valida limite.
  const badIssue = await call('PATCH', `/books/${comic.id}`, { current_issue: 9 });
  assert.equal(badIssue.status, 400);
  const okIssue = (await call('PATCH', `/books/${comic.id}`, { current_issue: 3 })).json;
  assert.equal(okIssue.current_issue, 3);

  // Na tela inicial, HQ em leitura vai para `comics.reading` e não para `reading` de livros.
  const home = (await call('GET', '/home')).json;
  assert.equal(home.reading.length, 0);
  assert.equal(home.comics.reading.length, 1);
  assert.equal(home.comics.reading[0].id, comic.id);

  // Concluir o encadernado (tpb) soma em livros lidos, páginas, meta e Números; edição avulsa (issue) soma páginas em Você/Números sem entrar em livros lidos nem na meta.
  const comicLog = await call('POST', `/books/${comic.id}/logs`, { started_on: `${currentYear}-05-01`, finished_on: `${currentYear}-05-12`, rating: 9 });
  assert.equal(comicLog.status, 200);
  const issueLog = await call('POST', `/books/${singleIssue.id}/logs`, { finished_on: `${currentYear}-05-13`, rating: 8 });
  assert.equal(issueLog.status, 200);

  const profile = (await call('GET', '/profile')).json;
  assert.equal(profile.counts.books, 2);
  assert.equal(profile.counts.pages, 472);
  assert.equal(profile.goal.done, 2);
  assert.equal(profile.comic_counts.comics_read, 2);

  // Estante de livros continua estritamente só livros.
  const bookShelf = (await call('GET', '/shelf?status=all')).json;
  assert.deepEqual(bookShelf.map((b) => b.id), [book.id]);

  const comicShelf = (await call('GET', '/comics/shelf?status=all&publisher=Marvel&character=Howard%20Stark')).json;
  assert.deepEqual(comicShelf.map((b) => b.id), [comic.id]);

  const bookStats = (await call('GET', `/stats?year=${currentYear}`)).json;
  assert.equal(bookStats.books, 2);
  assert.equal(bookStats.pages, 472);
  assert.equal(bookStats.months[4].books, 2);
  assert.equal(bookStats.months[4].pages, 472);
  assert.equal(bookStats.shortest.id, comic.id);
  assert.equal(bookStats.stack.some((b) => b.id === singleIssue.id), false);

  const comicStats = (await call('GET', `/comics/stats?year=${currentYear}`)).json;
  assert.equal(comicStats.comics_finished, 2);
  assert.equal(comicStats.total_issues, 7);
  assert.equal(comicStats.pages, 216);
  assert.equal(comicStats.publishers[0].label, 'Marvel');

  // Com modo quadrinhos ligado, o Diário (histórico) mostra e conta livros e quadrinhos; ?media=book filtra só livros.
  const fullDiary = (await call('GET', `/diary?year=${currentYear}`)).json;
  assert.equal(fullDiary.entries.length, 3);
  assert.deepEqual(fullDiary.entries.map((e) => e.book.id), [singleIssue.id, comic.id, book.id]);
  const bookOnlyDiary = (await call('GET', `/diary?year=${currentYear}&media=book`)).json;
  assert.equal(bookOnlyDiary.entries.length, 1);
  assert.equal(bookOnlyDiary.entries[0].book.id, book.id);

  // Ao desligar o modo quadrinhos, livros lidos, meta e números voltam a contar apenas livros.
  await call('PUT', '/settings', { comic_mode: false });
  const profileOff = (await call('GET', '/profile')).json;
  assert.equal(profileOff.counts.books, 1);
  assert.equal(profileOff.counts.pages, 256);
  assert.equal(profileOff.goal.done, 1);
  const bookStatsOff = (await call('GET', `/stats?year=${currentYear}`)).json;
  assert.equal(bookStatsOff.books, 1);
  assert.equal(bookStatsOff.pages, 256);
});

test('livro existente pode ser convertido para quadrinho via PATCH', async () => {
  const existing = (await call('POST', '/books', {
    title: 'S. H. I. E. L. D.',
    authors: 'Jonathan Hickman',
    pages: 192,
    status: 'want',
  })).json;
  assert.equal(existing.media_type, 'book');

  const updated = (await call('PATCH', `/books/${existing.id}`, {
    media_type: 'comic',
    comic_format: 'tpb',
    publisher: 'Marvel',
    characters: ['Leonardo da Vinci', 'Galactus'],
  })).json;
  assert.equal(updated.media_type, 'comic');
  assert.equal(updated.comic_format, 'tpb');
  assert.equal(updated.publisher, 'Marvel');
  assert.deepEqual(updated.characters, ['Leonardo da Vinci', 'Galactus']);

  assert.equal((await call('GET', '/shelf?status=all')).json.length, 0);
  assert.equal((await call('GET', '/comics/shelf?status=all')).json.length, 1);
});

test('guias prontos (Guerras Secretas, Doutor Destino e X-Men) instalam sem duplicar e acompanham progresso', async () => {
  await call('PUT', '/settings', { comic_mode: true });
  const presets = (await call('GET', '/comics/presets')).json;
  assert.equal(presets.presets.length, 3);
  assert.ok(presets.glossary.length >= 5);

  const sw = (await call('POST', '/comics/guides/preset/hickman-secret-wars')).json;
  assert.equal(sw.slug, 'hickman-secret-wars');
  assert.equal(sw.arcs.length, 9);
  assert.equal(sw.arcs[0].name, 'S.H.I.E.L.D.');
  assert.equal(sw.arcs[8].name, 'Secret Wars');
  assert.equal(sw.next_item.series_name, 'S.H.I.E.L.D.');
  assert.equal(sw.next_item.issue_number, '1');
  assert.ok(sw.optional_count > 20, 'Guerras Secretas preserva as edições opcionais marcadas com *');

  // Reinstalar o mesmo preset é idempotente.
  const swAgain = (await call('POST', '/comics/guides/preset/hickman-secret-wars')).json;
  assert.equal(swAgain.id, sw.id);

  // Marca primeira edição como lida.
  const afterFirst = (await call('PATCH', `/comics/guides/${sw.id}/items/${sw.items[0].id}`, { read: true })).json;
  assert.equal(afterFirst.read, 1);
  assert.equal(afterFirst.next_item.issue_number, '2');

  // Marca o arco S.H.I.E.L.D. inteiro em lote.
  const afterArc = (await call('POST', `/comics/guides/${sw.id}/items/batch`, { arc: 'S.H.I.E.L.D.', read: true })).json;
  assert.equal(afterArc.read, 13);
  assert.equal(afterArc.next_item.arc, 'Secret Warriors');
  assert.equal(afterArc.next_item.optional, false, 'next_item prioriza a próxima edição essencial');

  // Estatísticas de quadrinhos refletem as 13 edições lidas no guia.
  const stats = (await call('GET', '/comics/stats?year=all')).json;
  assert.equal(stats.guide_issues_read, 13);
  assert.equal(stats.total_issues, 13);

  // Instala também Doutor Destino e X-Men.
  const doom = (await call('POST', '/comics/guides/preset/doctor-doom-essentials')).json;
  const xmen = (await call('POST', '/comics/guides/preset/xmen-starter')).json;
  assert.ok(doom.total >= 10);
  assert.ok(xmen.items.some((i) => i.series_name === 'House of X') && xmen.items.some((i) => i.series_name === 'Powers of X'));
});

test('parsers de texto e .cbl criam guias de leitura corretamente', async () => {
  const parsed = parseReadingOrderText(`
    # Arco: Avengers World
    Avengers (2012) #1-3
    New Avengers (2013) #1-2
    Mighty Avengers (2007) #13, 18* | Não escrito por Hickman
  `);
  assert.equal(parsed.truncated, false);
  assert.equal(parsed.items.length, 7);
  assert.equal(parsed.items[0].arc, 'Avengers World');
  assert.equal(parsed.items[0].series_name, 'Avengers');
  assert.equal(parsed.items[0].series_year, 2012);
  assert.equal(parsed.items[0].issue_number, '1');
  assert.equal(parsed.items[5].optional, true);
  assert.equal(parsed.items[5].issue_number, '13');
  assert.equal(parsed.items[6].issue_number, '18');
  assert.equal(parsed.items[6].note, 'Não escrito por Hickman');

  const cbl = parseCblReadingList(`<?xml version="1.0"?>
    <ReadingList>
      <Name>Doctor Doom &amp; Fantastic Four</Name>
      <Books>
        <Book Series="Books of Doom" Number="1" Volume="2005" Year="2005" />
        <Book Series="Books of Doom" Number="2" Volume="2005" Year="2005" />
      </Books>
    </ReadingList>
  `);
  assert.equal(cbl.title, 'Doctor Doom & Fantastic Four');
  assert.equal(cbl.truncated, false);
  assert.equal(cbl.items.length, 2);
  assert.equal(cbl.items[1].series_year, 2005);

  const created = (await call('POST', '/comics/guides', {
    cbl_xml: `<ReadingList><Name>Teste CBL</Name><Books><Book Series="Secret Wars" Number="1" Volume="2015"/></Books></ReadingList>`,
  })).json;
  assert.equal(created.title, 'Teste CBL');
  assert.equal(created.source, 'cbl');
  assert.equal(created.total, 1);

  const appended = (await call('PATCH', `/comics/guides/${created.id}`, {
    append_text: 'Secret Wars (2015) #2-3',
  })).json;
  assert.equal(appended.total, 3);
});

test('busca na Open Library com sigla pontuada (s.h.i.e.l.d.) não injeta clássicos irrelevantes em português', async () => {
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.startsWith('https://itunes.apple.com/')) return Response.json({ results: [] });
    const q = new URL(s).searchParams.get('q');
    if (q.includes('language:por')) {
      return Response.json({
        docs: [
          { key: '/works/OL1W', title: 'A Eneida', author_name: ['Virgílio'], editions: { docs: [{ title: 'A Eneida', language: ['por'] }] } },
          { key: '/works/OL2W', title: 'Odisseia', author_name: ['Homero'], editions: { docs: [{ title: 'Odisseia', language: ['por'] }] } },
        ],
      });
    }
    return Response.json({
      docs: [
        { key: '/works/OL20442261W', title: 'S. H. I. E. L. D.', author_name: ['Jonathan Hickman'], first_publish_year: 2011 },
        { key: '/works/OL19978927W', title: 'Deadpool', author_name: ['Gerry Duggan'], first_publish_year: 2014 },
      ],
    });
  };
  const results = await ol.searchBooks('s.h.i.e.l.d.');
  assert.deepEqual(results.map((d) => d.title), ['S. H. I. E. L. D.', 'Deadpool']);
});

test('catálogo de quadrinhos consulta GCD e Apple Books Comics e importa série como guia ou HQ', async () => {
  assert.deepEqual(parseComicQuery('Avengers (2012) #14'), { name: 'Avengers', year: 2012, issue: '14' });

  const gcdHandler = async (url, opts) => {
    const s = String(url);
    if (s.startsWith('http://127.0.0.1:')) return realFetch(url, opts);
    if (s.includes('comics.org/api/series/name/S.H.I.E.L.D.')) {
      return Response.json({
        results: [{
          api_url: 'https://www.comics.org/api/series/46774/?format=json',
          name: 'S.H.I.E.L.D.',
          country: 'us',
          language: 'en',
          year_began: 2010,
          year_ended: 2011,
          publishing_format: 'limited series',
          publisher: 'https://www.comics.org/api/publisher/78/?format=json',
          issue_descriptors: ['1 [Cover A]', '1 [Variant]', '2 [Cover A]'],
          active_issues: ['a', 'b', 'c'],
        }],
      });
    }
    if (s.includes('comics.org/api/series/46774/overview/')) {
      return Response.json({
        count: 2,
        next: null,
        results: [
          {
            issue_id: 744694,
            number: '1',
            publication_date: 'June 2010',
            key_date: '2010-06-00',
            longest_story: {
              title: 'Chapter One',
              page_count: '34.000',
              script: 'Jonathan Hickman',
              pencils: 'Dustin Weaver',
              inks: 'Dustin Weaver',
              colors: 'Christina Strain',
              characters: 'Leonid; Leonardo da Vinci; Howard Stark',
              synopsis: 'Leonid entra na irmandade.',
            },
          },
          {
            issue_id: 760887,
            number: '2',
            publication_date: 'August 2010',
            key_date: '2010-08-00',
            longest_story: {
              title: 'Chapter Two',
              page_count: '24.000',
              script: 'Jonathan Hickman',
              pencils: 'Dustin Weaver',
              inks: 'Dustin Weaver',
              colors: 'Christina Strain',
              characters: 'Isaac Newton; Leonid',
              synopsis: 'Newton revela seu plano.',
            },
          },
        ],
      });
    }
    if (s.includes('comics.org/api/series/46774/')) {
      return Response.json({
        api_url: 'https://www.comics.org/api/series/46774/?format=json',
        name: 'S.H.I.E.L.D.',
        country: 'us',
        language: 'en',
        year_began: 2010,
        year_ended: 2011,
        publishing_format: 'limited series',
        publisher: 'https://www.comics.org/api/publisher/78/?format=json',
      });
    }
    if (s.startsWith('https://itunes.apple.com/')) {
      const isUs = s.includes('country=us');
      return Response.json({
        results: isUs ? [{
          kind: 'ebook',
          trackId: 1411043560,
          trackName: 'S.H.I.E.L.D. By Hickman & Weaver',
          artistName: 'Jonathan Hickman',
          releaseDate: '2018-07-25T07:00:00Z',
          genres: ['Graphic Novels', 'Books', 'Comics & Graphic Novels'],
          description: 'Collects S.H.I.E.L.D. (2011) #1-4, #5-6. A Marvel modern classic.',
        }] : [],
      });
    }
    if (s.startsWith('https://openlibrary.org/')) {
      return Response.json({ docs: [] });
    }
    return new Response('{}', { status: 404 });
  };
  mockFetch = gcdHandler;
  globalThis.fetch = gcdHandler;

  const found = (await call('GET', '/comics/search?q=S.H.I.E.L.D.')).json;
  assert.equal(found.series.length, 1);
  assert.equal(found.series[0].publisher, 'Marvel');
  assert.equal(found.series[0].issues_count, 2, 'conta apenas edições base sem duplicar variantes');
  assert.equal(found.collected.length, 1);
  assert.equal(found.collected[0].id, 'ap_us_1411043560');
  assert.equal(found.collected[0].media_type, 'comic');
  assert.equal(found.collected[0].publisher, 'Marvel');
  assert.ok(found.collected[0].collects.includes('S.H.I.E.L.D. (2011) #1-4'));

  // Importa série como guia de leitura.
  const guide = (await call('POST', '/comics/from-gcd', { gcd_series_id: 46774, mode: 'guide' })).json;
  assert.equal(guide.source, 'gcd');
  assert.equal(guide.total, 2);
  assert.equal(guide.items[0].title, 'Chapter One');

  // Importa série como HQ na estante (idempotente).
  const comic = (await call('POST', '/comics/from-gcd', { gcd_series_id: 46774, mode: 'book' })).json;
  assert.equal(comic.id, 'gcd_s_46774');
  assert.equal(comic.pages, 58);
  assert.deepEqual(comic.credits.writer, ['Jonathan Hickman']);
  assert.deepEqual(comic.credits.artist, ['Dustin Weaver']);
  const comicAgain = (await call('POST', '/comics/from-gcd', { gcd_series_id: 46774, mode: 'book' })).json;
  assert.equal(comicAgain.id, comic.id);
});

test('backup JSON exporta e restaura quadrinhos, guias de leitura e comic_mode de forma idempotente', async () => {
  await call('PUT', '/settings', { comic_mode: true });
  await call('POST', '/books', {
    title: 'Books of Doom',
    media_type: 'comic',
    comic_format: 'tpb',
    publisher: 'Marvel',
    credits: { writer: 'Ed Brubaker', artist: 'Pablo Raimondi' },
    characters: ['Doutor Destino'],
    issues_count: 6,
    current_issue: 2,
    status: 'reading',
    owned_formats: ['cbz'],
  });
  const guide = (await call('POST', '/comics/guides/preset/doctor-doom-essentials')).json;
  await call('PATCH', `/comics/guides/${guide.id}/items/${guide.items[0].id}`, { read: true, read_at: '2026-06-15' });

  const exported = (await call('GET', '/export.json')).json;
  assert.equal(exported.settings.comic_mode, '1');
  assert.equal(exported.reading_guides.length, 1);
  assert.ok(exported.reading_guide_items.some((i) => i.read_at === '2026-06-15'));

  // Reimporta no mesmo banco: não duplica nada.
  const reimp = await call('POST', '/import', exported);
  assert.equal(reimp.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reading_guides').get().n, 1);

  // Limpa tudo e restaura do backup.
  db.exec('DELETE FROM reading_guide_items; DELETE FROM reading_guides; DELETE FROM shelf; DELETE FROM books; DELETE FROM settings;');
  const restored = await call('POST', '/import', exported);
  assert.equal(restored.status, 200);
  assert.equal((await call('GET', '/profile')).json.comic_mode, true);
  const restoredShelf = (await call('GET', '/comics/shelf?status=all')).json;
  assert.equal(restoredShelf.length, 1);
  assert.equal(restoredShelf[0].publisher, 'Marvel');
  assert.equal(restoredShelf[0].current_issue, 2);
  assert.deepEqual(restoredShelf[0].owned_formats, ['cbz']);
  const restoredGuides = (await call('GET', '/comics/guides')).json;
  assert.equal(restoredGuides.length, 1);
  assert.equal(restoredGuides[0].read, 1);
});

test('migração v3 -> v4 adiciona colunas de quadrinhos e tabelas de guias sem perder livros existentes', () => {
  const migDir = mkdtempSync(join(tmpdir(), 'orelha-mig-v4-'));
  try {
    const legacy = new DatabaseSync(join(migDir, 'orelha.sqlite'));
    legacy.exec(`
      CREATE TABLE books (
        id TEXT PRIMARY KEY, ol_key TEXT UNIQUE, title TEXT NOT NULL, title_is_pt INTEGER NOT NULL DEFAULT 0,
        original_title TEXT, subtitle TEXT, authors TEXT NOT NULL DEFAULT '[]', year INTEGER, pages INTEGER,
        isbn TEXT, cover_id INTEGER, cover_isbn TEXT, cover_file TEXT, color TEXT, description TEXT,
        subjects TEXT NOT NULL DEFAULT '[]', source TEXT NOT NULL DEFAULT 'openlibrary',
        user_edited INTEGER NOT NULL DEFAULT 0, details_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE shelf (
        book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
        status TEXT, liked INTEGER NOT NULL DEFAULT 0, current_page INTEGER, started_on TEXT,
        owned_formats TEXT NOT NULL DEFAULT '[]', demo INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO books (id, title, authors) VALUES ('b1', 'Grande Sertão: Veredas', '["Guimarães Rosa"]');
      INSERT INTO shelf (book_id, status) VALUES ('b1', 'read');
      PRAGMA user_version = 3;
    `);
    legacy.close();

    const script = `
      import assert from 'node:assert/strict';
      const { db } = await import('./server/db.js');
      const lib = await import('./server/library.js');
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 6);
      const book = lib.getBookRow('b1');
      assert.equal(book.media_type, 'book');
      const guide = lib.installPresetGuide('hickman-secret-wars');
      assert.equal(guide.arcs.length, 9);
      db.close();
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: join(import.meta.dirname, '..'),
      env: { ...process.env, ORELHA_DATA_DIR: migDir, ORELHA_NO_ENRICH: '1', ORELHA_NO_QUOTES: '1' },
      stdio: 'pipe',
    });
  } finally {
    rmSync(migDir, { recursive: true, force: true });
  }
});

test('cache de busca atualiza media_type sem corromper obras já na estante (#1)', async () => {
  await call('PUT', '/settings', { comic_mode: true });
  const sharedFetch = async (url, opts) => {
    const s = String(url);
    if (s.startsWith('http://127.0.0.1:')) return realFetch(url, opts);
    if (s.includes('itunes.apple.com')) {
      return Response.json({
        results: [{
          kind: 'ebook',
          trackId: 9001,
          trackName: 'Watchmen',
          artistName: 'Alan Moore',
          releaseDate: '2019-01-01T00:00:00Z',
          genres: ['Comics & Graphic Novels', 'Books'],
          description: 'A DC classic.',
        }],
      });
    }
    if (s.includes('openlibrary.org')) {
      return Response.json({
        docs: [{
          key: '/works/OL9001W',
          title: 'Watchmen',
          author_name: ['Alan Moore'],
          first_publish_year: 1986,
        }],
      });
    }
    return new Response('{}', { status: 404 });
  };
  mockFetch = sharedFetch;
  globalThis.fetch = sharedFetch;

  // 1) Busca de HQ grava linha de cache como comic.
  const comicRes = (await call('GET', '/comics/search?q=Watchmen&gcd=0')).json;
  assert.ok(comicRes.collected.some((b) => b.media_type === 'comic'));

  // 2) Busca de livros encontra a mesma obra (ainda só cache) e ajusta para book.
  const bookRes = (await call('GET', '/search?q=Watchmen')).json;
  const bookHit = bookRes.find((b) => b.title === 'Watchmen');
  assert.ok(bookHit);
  assert.equal(bookHit.media_type, 'book');

  // 3) Usuário coloca Watchmen na estante de livros; nova busca de HQ não pode roubar o tipo.
  await call('PUT', `/books/${bookHit.id}/shelf`, { status: 'want' });
  await call('GET', '/comics/search?q=Watchmen&gcd=0');
  const stored = lib.getBookRow(bookHit.id);
  assert.equal(stored.media_type, 'book');
  assert.equal((await call('GET', '/shelf?status=want')).json.length, 1);
});

test('marcar arco em lote preserva datas de leitura anteriores (#2)', async () => {
  const sw = (await call('POST', '/comics/guides/preset/hickman-secret-wars')).json;
  const first = sw.items[0];
  await call('PATCH', `/comics/guides/${sw.id}/items/${first.id}`, { read_at: '2024-01-02' });

  const afterArc = (await call('POST', `/comics/guides/${sw.id}/items/batch`, {
    arc: 'S.H.I.E.L.D.',
    read: true,
    read_at: '2026-12-25',
  })).json;
  assert.equal(afterArc.items[0].read_at, '2024-01-02');
  assert.equal(afterArc.items[1].read_at, '2026-12-25');

  // Também preserva no lote por item_ids.
  const itemA = sw.items[14];
  const itemB = sw.items[15];
  await call('PATCH', `/comics/guides/${sw.id}/items/${itemA.id}`, { read_at: '2024-03-10' });
  const afterIds = (await call('POST', `/comics/guides/${sw.id}/items/batch`, {
    item_ids: [itemA.id, itemB.id],
    read: true,
    read_at: '2026-12-25',
  })).json;
  assert.equal(afterIds.items.find((i) => i.id === itemA.id).read_at, '2024-03-10');
  assert.equal(afterIds.items.find((i) => i.id === itemB.id).read_at, '2026-12-25');
});

test('projeção offline soma encadernados em livros lidos/meta e mantém edições avulsas isoladas (#3)', () => {
  const comic = {
    id: 'c1',
    title: 'Secret Wars',
    authors: ['Jonathan Hickman'],
    pages: 312,
    media_type: 'comic',
    comic_format: 'tpb',
    publisher: 'Marvel',
    status: 'want',
    owned_formats: ['cbz'],
  };
  const issue = {
    id: 'c2',
    title: 'Secret Wars (2015) #1',
    authors: ['Jonathan Hickman'],
    pages: 24,
    media_type: 'comic',
    comic_format: 'issue',
    publisher: 'Marvel',
    status: 'want',
    owned_formats: ['subscription'],
  };
  const snap = sync.bookSnapshot(comic);
  const issueSnap = sync.bookSnapshot(issue);
  assert.equal(snap.media_type, 'comic');
  assert.equal(snap.comic_format, 'tpb');
  assert.equal(issueSnap.comic_format, 'issue');

  const shelfOp = {
    op_id: 'op-1',
    kind: 'shelf',
    book_id: 'c1',
    book_snapshot: snap,
    payload: { status: 'reading', on_day: '2026-06-10' },
    expected: { status: 'want' },
  };
  const logOp = {
    op_id: 'op-2',
    kind: 'log',
    book_id: 'c1',
    book_snapshot: { ...snap, status: 'reading' },
    payload: { finished_on: '2026-06-15', rating: 10 },
    meta: { had_log: false },
    created_at: '2026-06-15 10:00:00',
  };
  const issueLogOp = {
    op_id: 'op-2b',
    kind: 'log',
    book_id: 'c2',
    book_snapshot: issueSnap,
    payload: { finished_on: '2026-06-16', rating: 9 },
    meta: { had_log: false },
    created_at: '2026-06-16 10:00:00',
  };
  const quoteOp = {
    op_id: 'op-3',
    kind: 'quote',
    book_id: 'c1',
    book_snapshot: snap,
    payload: { text: 'Everything dies.', page: 12 },
    created_at: '2026-06-15 10:01:00',
  };

  // Home: HQ em leitura entra em comics.reading, não em reading/recent; concluir TPB soma na meta, edição avulsa não.
  const home0 = {
    has_books: false,
    reading: [],
    recent: [],
    goal: { year: 2026, target: 12, done: 2 },
    comics: { reading: [], guides: [] },
  };
  const homeReading = sync.applyPendingToPath('/home', home0, [shelfOp]);
  assert.equal(homeReading.reading.length, 0);
  assert.equal(homeReading.has_books, false);
  assert.equal(homeReading.comics.reading.length, 1);
  assert.equal(homeReading.comics.reading[0].id, 'c1');

  const homeLoggedTpb = sync.applyPendingToPath('/home', homeReading, [logOp]);
  assert.equal(homeLoggedTpb.reading.length, 0);
  assert.equal(homeLoggedTpb.recent.length, 0);
  assert.equal(homeLoggedTpb.goal.done, 3);
  assert.equal(homeLoggedTpb.comics.reading.length, 0);

  const homeLoggedIssue = sync.applyPendingToPath('/home', home0, [issueLogOp]);
  assert.equal(homeLoggedIssue.goal.done, 2);

  // Estante de livros ignora HQ; estante de HQs projeta encadernado mas mantém edição avulsa fora.
  assert.equal(sync.applyPendingToPath('/shelf?status=all', [], [shelfOp]).length, 0);
  const comicShelf = sync.applyPendingToPath('/comics/shelf?status=all', [], [shelfOp]);
  assert.equal(comicShelf.length, 1);
  assert.equal(comicShelf[0].status, 'reading');
  assert.equal(sync.applyPendingToPath('/comics/shelf?status=all', [], [issueLogOp]).length, 0);
  assert.equal(
    sync.patchDataWithConfirmed('/comics/shelf?status=all', [], issueLogOp, { id: 10, finished_on: '2026-06-16', book: { ...issue, status: 'read' } }).length,
    0,
  );

  // Diário e calendário projetam quadrinhos lidos no histórico.
  const diary0 = { years: [2026], entries: [] };
  const diaryProjected = sync.applyPendingToPath('/diary?year=2026', diary0, [logOp, issueLogOp]);
  assert.equal(diaryProjected.entries.length, 2);
  assert.deepEqual(diaryProjected.entries.map((e) => e.book.id), ['c2', 'c1']);
  const cal0 = { month: '2026-06', progress_days: [], finishes: [] };
  const calProjected = sync.applyPendingToPath('/diary/calendar?month=2026-06', cal0, [logOp]);
  assert.equal(calProjected.finishes.length, 1);
  assert.equal(calProjected.finishes[0].book.id, 'c1');

  // Perfil: edição avulsa soma páginas sem mexer em livros lidos nem meta; TPB soma books, pages e goal mantendo want/reading/quotes intocados.
  const profile0 = {
    comic_mode: true,
    counts: { books: 5, want: 3, reading: 1, quotes: 2, pages: 1200 },
    comic_counts: { comics_read: 0, comics_reading: 0, comics_want: 2, guides: 0, guide_issues_read: 0 },
    goal: { year: 2026, target: 12, done: 2 },
    favorites: [null, null, null, null],
  };
  const profileIssueOnly = sync.applyPendingToPath('/profile', profile0, [issueLogOp]);
  assert.equal(profileIssueOnly.counts.books, 5);
  assert.equal(profileIssueOnly.counts.pages, 1224);
  assert.equal(profileIssueOnly.counts.want, 3);
  assert.equal(profileIssueOnly.counts.reading, 1);
  assert.equal(profileIssueOnly.counts.quotes, 2);
  assert.equal(profileIssueOnly.goal.done, 2);
  assert.equal(profileIssueOnly.comic_counts.comics_read, 1);
  assert.equal(profileIssueOnly.comic_counts.comics_want, 1);

  const profilePending = sync.applyPendingToPath('/profile', profile0, [shelfOp, logOp, issueLogOp, quoteOp]);
  assert.equal(profilePending.counts.books, 6);
  assert.equal(profilePending.counts.pages, 1536);
  assert.equal(profilePending.counts.want, 3);
  assert.equal(profilePending.counts.reading, 1);
  assert.equal(profilePending.counts.quotes, 2);
  assert.equal(profilePending.goal.done, 3);
  assert.equal(profilePending.comic_counts.comics_read, 2);
  assert.equal(profilePending.comic_counts.comics_want, 0);
  assert.equal(profilePending.comic_counts.comics_reading, 0);

  // Com comic_mode desligado, nem TPB nem edição avulsa alteram books/pages/goal na projeção.
  const profileOff = sync.applyPendingToPath('/profile', { ...profile0, comic_mode: false }, [logOp, issueLogOp]);
  assert.deepEqual(profileOff.counts, profile0.counts);
  assert.equal(profileOff.goal.done, 2);

  // Releitura (status read -> reading em TPB já com log) não desconta books nem comics_read.
  const rereadOp = {
    op_id: 'op-4',
    kind: 'shelf',
    book_id: 'c1',
    book_snapshot: { ...snap, status: 'read', last_finished: '2026-06-15' },
    payload: { status: 'reading', on_day: '2026-07-01' },
    expected: { status: 'read' },
  };
  const profileReread = sync.applyPendingToPath('/profile', profilePending, [rereadOp]);
  assert.equal(profileReread.counts.books, 6);
  assert.equal(profileReread.comic_counts.comics_read, 2);
  assert.equal(profileReread.comic_counts.comics_reading, 1);

  // Confirmação online também respeita as regras.
  const homeConfirmed = sync.patchDataWithConfirmed('/home', home0, shelfOp, { ...comic, status: 'reading' });
  assert.equal(homeConfirmed.reading.length, 0);
  assert.equal(homeConfirmed.comics.reading.length, 1);
  const homeLogConfirmed = sync.patchDataWithConfirmed('/home', homeConfirmed, logOp, { id: 9, finished_on: '2026-06-15', book: { ...comic, status: 'read' } });
  assert.equal(homeLogConfirmed.goal.done, 3);

  assert.ok(sync.affectedPathsForOp(shelfOp).includes('/comics/shelf?status=all'));
  assert.ok(sync.affectedPathsForOp(logOp).includes('/stats'));
  assert.ok(sync.affectedPathsForOp(logOp).includes('/stats?year=2026'));
  assert.ok(sync.affectedPathsForOp(issueLogOp).includes('/stats'));
  assert.ok(sync.affectedPathsForOp(issueLogOp).includes('/stats?year=2026'));
  assert.ok(sync.affectedPathsForOp(issueLogOp).includes('/shelf?status=all'));
  assert.ok(sync.affectedPathsForOp(issueLogOp).includes('/comics/guides'));
});

test('restauração JSON não mescla HQ em livro homônimo e preserva colunas de HQ sobre cache (#4)', async () => {
  await call('PUT', '/settings', { comic_mode: true });
  const comic = (await call('POST', '/books', {
    title: 'Watchmen',
    authors: 'Alan Moore',
    media_type: 'comic',
    comic_format: 'hardcover',
    publisher: 'DC',
    characters: ['Rorschach', 'Dr. Manhattan'],
    status: 'want',
  })).json;
  const exported = (await call('GET', '/export.json')).json;

  // Banco destino já tem um LIVRO chamado Watchmen do mesmo autor.
  db.exec('DELETE FROM shelf; DELETE FROM books;');
  await call('POST', '/books', { title: 'Watchmen', authors: 'Alan Moore', status: 'read' });
  await call('POST', '/import', exported);
  assert.equal((await call('GET', '/shelf?status=all')).json.length, 1);
  const comics = (await call('GET', '/comics/shelf?status=all')).json;
  assert.equal(comics.length, 1);
  assert.equal(comics[0].publisher, 'DC');

  // Restaura uma HQ editada sobre linha de cache (mesmo id) gravada como livro.
  db.exec('DELETE FROM shelf; DELETE FROM books;');
  db.prepare(`INSERT INTO books (id, title, authors, media_type, user_edited) VALUES (?, 'Watchmen', '["Alan Moore"]', 'book', 0)`).run(comic.id);
  await call('POST', '/import', exported);
  const restored = lib.getBookRow(comic.id);
  assert.equal(restored.media_type, 'comic');
  assert.equal(restored.publisher, 'DC');
  assert.equal(restored.comic_format, 'hardcover');
  assert.deepEqual(JSON.parse(restored.characters), ['Rorschach', 'Dr. Manhattan']);
});

test('exportação e reimportação CSV preservam cbz, subscription e Tipo de obra (#5)', async () => {
  await call('PUT', '/settings', { comic_mode: true });
  await call('POST', '/books', {
    title: 'Books of Doom',
    authors: 'Ed Brubaker',
    media_type: 'comic',
    comic_format: 'tpb',
    publisher: 'Marvel',
    status: 'read',
    owned_formats: ['physical', 'cbz', 'subscription'],
  });
  const csvRes = await call('GET', '/export.csv');
  assert.equal(csvRes.status, 200);
  assert.ok(csvRes.text.includes('Tipo de obra'));
  assert.ok(csvRes.text.includes('Quadrinho'));
  assert.ok(csvRes.text.includes('cbz'));
  assert.ok(csvRes.text.includes('subscription'));

  // Reimporta num banco vazio: volta como quadrinho, com os 3 formatos de posse, fora da estante de livros.
  db.exec('DELETE FROM logs; DELETE FROM shelf; DELETE FROM books;');
  const imp = await call('POST', '/import', csvRes.text);
  assert.equal(imp.status, 200);
  assert.equal((await call('GET', '/shelf?status=all')).json.length, 0);
  const comics = (await call('GET', '/comics/shelf?status=all')).json;
  assert.equal(comics.length, 1);
  assert.equal(comics[0].media_type, 'comic');
  assert.deepEqual([...comics[0].owned_formats].sort(), ['cbz', 'physical', 'subscription']);
});

test('GCD trata Spider-Man 2099, fallback de dois-pontos/ano, paginação, sem fetch de editora e 429 (#6, #7, #20)', async () => {
  assert.deepEqual(parseComicQuery('Spider-Man 2099'), { name: 'Spider-Man 2099', year: null, issue: null });
  assert.deepEqual(parseComicQuery('Spider-Man 2099 (1992)'), { name: 'Spider-Man 2099', year: 1992, issue: null });

  const requestedUrls = [];
  const fakeGcdFetch = async (url) => {
    const s = String(url);
    requestedUrls.push(s);
    if (s.includes('/publisher/')) {
      throw new Error('searchGcdSeries não deve consultar /publisher/ na busca');
    }
    if (s.includes('/series/name/Books%20of%20Doom/year/2005/')) {
      return Response.json({ count: 0, next: null, results: [] });
    }
    if (s.includes('/series/name/Books%20of%20Doom/?format=json')) {
      return Response.json({
        count: 1,
        next: null,
        results: [{
          api_url: 'https://www.comics.org/api/series/18000/?format=json',
          name: 'Books of Doom',
          country: 'us',
          language: 'en',
          year_began: 2006,
          publishing_format: 'limited series',
          publisher: 'https://www.comics.org/api/publisher/78/?format=json',
          issue_descriptors: ['1', '2', '3', '4', '5', '6'],
        }],
      });
    }
    if (s.includes('/series/name/Ultimate%20Comics%3A%20Ultimates/year/2011/')) {
      return Response.json({ count: 0, next: null, results: [] });
    }
    if (s.includes('/series/name/Ultimate%20Comics%20Ultimates/?format=json')) {
      return Response.json({
        count: 1,
        next: null,
        results: [{
          api_url: 'https://www.comics.org/api/series/55000/?format=json',
          name: 'Ultimate Comics Ultimates',
          country: 'us',
          language: 'en',
          year_began: 2011,
          publishing_format: 'ongoing series',
          publisher: 'https://www.comics.org/api/publisher/78/?format=json',
          issue_descriptors: ['1', '2'],
        }],
      });
    }
    if (s.includes('/series/name/Avengers/year/2012/?format=json') && !s.includes('page=2')) {
      return Response.json({
        count: 2,
        next: 'https://www.comics.org/api/series/name/Avengers/year/2012/?format=json&page=2',
        results: [{
          api_url: 'https://www.comics.org/api/series/99001/?format=json',
          name: 'Avengers',
          country: 'ca',
          language: 'fr',
          year_began: 2012,
          publishing_format: 'ongoing',
          publisher: 'https://www.comics.org/api/publisher/99999/?format=json',
          issue_descriptors: ['1'],
        }],
      });
    }
    if (s.includes('page=2')) {
      return Response.json({
        count: 2,
        next: null,
        results: [{
          api_url: 'https://www.comics.org/api/series/99002/?format=json',
          name: 'Avengers',
          country: 'us',
          language: 'en',
          year_began: 2012,
          publishing_format: 'ongoing series',
          publisher: 'https://www.comics.org/api/publisher/78/?format=json',
          issue_descriptors: ['1', '2', '3'],
        }],
      });
    }
    return new Response('{}', { status: 404 });
  };

  const doom = await searchGcdSeries('Books of Doom 2005', { fetchImpl: fakeGcdFetch });
  assert.equal(doom.length, 1);
  assert.equal(doom[0].year_began, 2006);

  const ult = await searchGcdSeries('Ultimate Comics: Ultimates 2011', { fetchImpl: fakeGcdFetch });
  assert.equal(ult.length, 1);
  assert.equal(ult[0].name, 'Ultimate Comics Ultimates');

  const av = await searchGcdSeries('Avengers 2012', { fetchImpl: fakeGcdFetch });
  assert.equal(av[0].gcd_series_id, 99002);
  assert.equal(av[0].country, 'us');
  assert.ok(!requestedUrls.some((u) => u.includes('/publisher/')));

  // 429 do GCD: busca devolve gcd_warning (sem virar vazio silencioso) e série responde 503.
  let gcdHits = 0;
  const rateLimitFetch = async (url, opts) => {
    const s = String(url);
    if (s.startsWith('http://127.0.0.1:')) return realFetch(url, opts);
    if (s.includes('comics.org/api/')) {
      gcdHits++;
      return new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '1200' } });
    }
    if (s.includes('itunes.apple.com')) return Response.json({ results: [] });
    if (s.includes('openlibrary.org')) return Response.json({ docs: [] });
    return new Response('{}', { status: 404 });
  };
  mockFetch = rateLimitFetch;
  globalThis.fetch = rateLimitFetch;

  // gcd=0 nem encosta no GCD.
  const skipGcd = (await call('GET', '/comics/search?q=Batman&gcd=0')).json;
  assert.equal(gcdHits, 0);
  assert.equal(skipGcd.gcd_warning, undefined);

  // gcd=1 dispara 429, ativa cooldown e devolve aviso claro.
  const hit429 = (await call('GET', '/comics/search?q=Batman&gcd=1')).json;
  assert.equal(gcdHits, 1);
  assert.ok(hit429.gcd_warning && hit429.gcd_warning.includes('Grand Comics Database'));

  // Durante o cooldown, abrir série devolve 503 sem fazer nova requisição ao GCD.
  const series503 = await call('GET', '/comics/gcd/series/46774');
  assert.equal(series503.status, 503);
  assert.equal(gcdHits, 1);
});

test('parsers resistem a entradas hostis sem travar nem lançar 500 e sinalizam truncamento (#8, #23)', async () => {
  const t0 = Date.now();
  const hostileCbl = `${'<Book Series="A" '.repeat(30_000)}${'<Name>'.repeat(10_000)}&#99999999;&#xD800;`;
  const cbl = parseCblReadingList(hostileCbl);
  assert.ok(Date.now() - t0 < 500, 'parser .cbl linear deve responder em poucos milissegundos');
  assert.equal(cbl.items.length, 0);

  const validInvalidEntity = parseCblReadingList('<ReadingList><Name>A &amp; B &#99999999;</Name><Books><Book Series="X-Men" Number="1"/></Books></ReadingList>');
  assert.equal(validInvalidEntity.title, 'A & B &#99999999;');
  assert.equal(validInvalidEntity.items.length, 1);

  const t1 = Date.now();
  const hugeRanges = `Avengers (2012) #${'1-250,'.repeat(500)}`;
  const textRes = parseReadingOrderText(hugeRanges);
  assert.ok(Date.now() - t1 < 500);
  assert.equal(textRes.items.length, 600);
  assert.equal(textRes.truncated, true);

  const created = (await call('POST', '/comics/guides', {
    title: 'Lista gigante',
    raw_text: hugeRanges,
  })).json;
  assert.equal(created.total, 600);
  assert.equal(created.truncated, true);
});

test('busca normal em português por radical ("conto") não é descartada pelo filtro de sigla (#10)', async () => {
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.startsWith('https://itunes.apple.com/')) return Response.json({ results: [] });
    const q = new URL(s).searchParams.get('q');
    if (q.includes('language:por')) {
      return Response.json({
        docs: [{
          key: '/works/OL555W',
          title: 'Contos fluminenses',
          author_name: ['Machado de Assis'],
          editions: { docs: [{ title: 'Contos fluminenses', language: ['por'] }] },
        }],
      });
    }
    return Response.json({ docs: [] });
  };
  const results = await ol.searchBooks('conto');
  assert.deepEqual(results.map((d) => d.title), ['Contos fluminenses']);
});

test('current_issue valida teto na criação, ajusta ao reduzir issues_count e zera ao concluir ou mudar status (#14)', async () => {
  const invalid = await call('POST', '/books', {
    title: 'Mini',
    media_type: 'comic',
    issues_count: 5,
    current_issue: 9,
  });
  assert.equal(invalid.status, 400);

  const comic = (await call('POST', '/books', {
    title: 'Mini',
    media_type: 'comic',
    issues_count: 10,
    current_issue: 8,
    status: 'reading',
  })).json;
  assert.equal(comic.current_issue, 8);

  const clamped = (await call('PATCH', `/books/${comic.id}`, { issues_count: 5 })).json;
  assert.equal(clamped.current_issue, 5);

  const logRes = await call('POST', `/books/${comic.id}/logs`, { started_on: '2026-06-20', finished_on: '2026-07-01', rating: 8 });
  assert.equal(logRes.status, 200);
  const afterLog = (await call('GET', `/books/${comic.id}`)).json.book;
  assert.equal(afterLog.current_issue, null);

  await call('PUT', `/books/${comic.id}/shelf`, { status: 'reading' });
  await call('PATCH', `/books/${comic.id}`, { current_issue: 3 });
  const afterWant = (await call('PUT', `/books/${comic.id}/shelf`, { status: 'want' })).json;
  assert.equal(afterWant.current_issue, null);
});

test('comicStats evita contagem dupla quando edição do guia está vinculada ao encadernado (#15)', async () => {
  const tpb = (await call('POST', '/books', {
    title: 'S.H.I.E.L.D. Vol. 1',
    media_type: 'comic',
    comic_format: 'tpb',
    issues_count: 3,
    status: 'want',
  })).json;
  await call('POST', `/books/${tpb.id}/logs`, { finished_on: '2026-08-05', rating: 9 });

  const guide = (await call('POST', '/comics/guides', {
    title: 'Teste dedup',
    items: [
      { series_name: 'S.H.I.E.L.D.', issue_number: '1', book_id: tpb.id, read_at: '2026-08-01' },
      { series_name: 'S.H.I.E.L.D.', issue_number: '2', book_id: tpb.id, read_at: '2026-08-02' },
      { series_name: 'S.H.I.E.L.D.', issue_number: '3', book_id: tpb.id, read_at: '2026-08-03' },
    ],
  })).json;
  assert.equal(guide.read, 3);

  const stats = (await call('GET', '/comics/stats?year=2026')).json;
  assert.equal(stats.guide_issues_read, 3);
  assert.equal(stats.shelf_issues_read, 0);
  assert.equal(stats.total_issues, 3);
});

test('trechos de HQ não vazam para tela inicial, contagem de livros nem /quotes com modo desligado (#17)', async () => {
  await call('PUT', '/settings', { quote_source: 'own', comic_mode: false });
  const comic = (await call('POST', '/books', {
    title: 'Secret Wars',
    media_type: 'comic',
    status: 'want',
  })).json;
  await call('POST', `/books/${comic.id}/quotes`, { text: 'Everything dies.', page: 10 });

  const home = (await call('GET', '/home')).json;
  assert.equal(home.quote, null);
  const profile = (await call('GET', '/profile')).json;
  assert.equal(profile.counts.quotes, 0);
  const quotesOff = (await call('GET', '/quotes')).json;
  assert.equal(quotesOff.length, 0);

  await call('PUT', '/settings', { comic_mode: true });
  const quotesOn = (await call('GET', '/quotes')).json;
  assert.equal(quotesOn.length, 1);
  assert.equal((await call('GET', '/profile')).json.counts.quotes, 0);
});

test('validação de nota na criação de guia (#21), gcd_issue_id ausente (#22) e precisão de Guerras Secretas', async () => {
  const badRating = await call('POST', '/comics/guides', {
    title: 'Nota inválida',
    items: [{ series_name: 'X-Men', issue_number: '1', rating: 11 }],
  });
  assert.equal(badRating.status, 400);

  mockFetch = async (url, opts) => {
    const s = String(url);
    if (s.startsWith('http://127.0.0.1:')) return realFetch(url, opts);
    if (s.includes('/series/46774/overview/')) {
      return Response.json({ count: 1, next: null, results: [{ issue_id: 744694, number: '1', longest_story: { title: 'Ch 1' } }] });
    }
    if (s.includes('/series/46774/')) {
      return Response.json({ api_url: 'https://www.comics.org/api/series/46774/?format=json', name: 'S.H.I.E.L.D.', year_began: 2010 });
    }
    return new Response('{}', { status: 404 });
  };
  const missingIssue = await call('POST', '/comics/from-gcd', { gcd_series_id: 46774, gcd_issue_id: 99999999 });
  assert.equal(missingIssue.status, 404);

  const sw = (await call('POST', '/comics/guides/preset/hickman-secret-wars')).json;
  assert.ok(sw.items.some((i) => i.series_name === 'S.H.I.E.L.D.: Infinity'));
  assert.ok(sw.items.some((i) => i.series_name === 'Dark Reign: The List - Secret Warriors'));
  assert.ok(sw.items.some((i) => i.series_name === 'Fantastic Four' && i.issue_number === '605.1'));
  const aw1 = sw.items.find((i) => i.series_name === 'Avengers World' && i.issue_number === '1');
  const aw6 = sw.items.find((i) => i.series_name === 'Avengers World' && i.issue_number === '6');
  assert.ok(aw1.note.includes('coescrito por Jonathan Hickman'));
  assert.ok(aw6.note.includes('não escrito por Hickman'));
});

test('prévia de guia pronto retorna todos os arcos e edições sem instalar o guia', async () => {
  const missing = await call('GET', '/comics/presets/inexistente');
  assert.equal(missing.status, 404);

  const preview = (await call('GET', '/comics/presets/doctor-doom-essentials')).json;
  assert.equal(preview.slug, 'doctor-doom-essentials');
  assert.equal(preview.installed_guide_id, null);
  assert.ok(preview.arcs.length >= 4);
  assert.ok(preview.items.some((i) => i.series_name === 'Books of Doom' && i.issue_number === '1'));
  // Não criou nenhum guia na tabela.
  assert.equal((await call('GET', '/comics/guides')).json.length, 0);

  const installed = (await call('POST', '/comics/guides/preset/doctor-doom-essentials')).json;
  const previewAfter = (await call('GET', '/comics/presets/doctor-doom-essentials')).json;
  assert.equal(previewAfter.installed_guide_id, installed.id);
});

test('detalhes de edição avulsa resolvem metadados, guardam capa local e importam para a estante', async () => {
  await call('PUT', '/settings', { comic_mode: true });
  const fakeJpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1400, 0x42)]);

  const issueHandler = async (url, opts) => {
    const s = String(url);
    if (s.startsWith('http://127.0.0.1:')) return realFetch(url, opts);
    if (s.includes('marvel.fandom.com/api.php')) {
      return Response.json({
        query: {
          pages: {
            101: {
              title: 'Secret Wars Vol 1 2',
              revisions: [{
                slots: {
                  main: {
                    '*': `{{Marvel Database:Comic Template
| Image1 = Secret Wars Vol 1 2.jpg
| Image1_Artist1 = Alex Ross
| Year = 2015
| Month = 7
| StoryTitle1 = Doom Messiah
| Writers1_1 = Jonathan Hickman
| Pencilers1_1 = Esad Ribić
| Colorists1_1 = Ive Svorcina
| Solicit1 = [[God Emperor Doom|Destino]] governa o Mundo Bélico.
}}`,
                  },
                },
              }],
            },
          },
        },
      });
    }
    if (s.includes('itunes.apple.com/search')) {
      return Response.json({
        results: [{
          trackName: 'Secret Wars',
          genres: ['Comics & Graphic Novels'],
          artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/test/100x100bb.jpg',
        }],
      });
    }
    if (s === 'https://is1-ssl.mzstatic.com/image/thumb/test/600x600bb.jpg') {
      return new Response(fakeJpg, { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
    }
    return new Response('{}', { status: 404 });
  };
  mockFetch = issueHandler;
  globalThis.fetch = issueHandler;

  const sw = (await call('POST', '/comics/guides/preset/hickman-secret-wars')).json;
  const sw2 = sw.items.find((i) => i.series_name === 'Secret Wars' && i.issue_number === '2');
  assert.ok(sw2);

  const detail = (await call('GET', `/comics/issue?series=Secret%20Wars&year=2015&number=2&item_id=${sw2.id}&publisher=Marvel`)).json;
  assert.equal(detail.title, 'Doom Messiah');
  assert.deepEqual(detail.credits.writer, ['Jonathan Hickman']);
  assert.deepEqual(detail.credits.artist, ['Esad Ribić']);
  assert.deepEqual(detail.credits.cover_artist, ['Alex Ross']);
  assert.equal(detail.synopsis, 'Destino governa o Mundo Bélico.');
  assert.equal(detail.cover_kind, 'collected');
  assert.ok(detail.cover.startsWith('/covers/file/ci-'));
  assert.ok(detail.external_url.includes('marvel.fandom.com/wiki/Secret_Wars_Vol_1_2'));

  // A capa em cache é servida diretamente pelo servidor do Orelha.
  const coverRes = await realFetch(`${serverOrigin}${detail.cover}`);
  assert.equal(coverRes.status, 200);
  const coverBuf = Buffer.from(await coverRes.arrayBuffer());
  assert.equal(coverBuf[0], 0xff);

  // Importa a edição para a estante de HQs e vincula ao item do guia.
  const imported = (await call('POST', '/comics/from-issue', {
    series_name: 'Secret Wars',
    series_year: 2015,
    issue_number: '2',
    publisher: 'Marvel',
    guide_item_id: sw2.id,
  })).json;
  assert.equal(imported.media_type, 'comic');
  assert.equal(imported.comic_format, 'issue');
  assert.equal(imported.cover, detail.cover);
  const refreshedGuide = (await call('GET', `/comics/guides/${sw.id}`)).json;
  const linkedItem = refreshedGuide.items.find((i) => i.id === sw2.id);
  assert.equal(linkedItem.book_id, imported.id);
});

test('busca em português por nome #edição ("guerras secretas #2") acha a edição no guia e em fontes externas', async () => {
  assert.deepEqual(parseComicQuery('guerras secretas #2'), { name: 'guerras secretas', year: null, issue: '2' });
  assert.deepEqual(parseComicQuery('guerras secretas # 2'), { name: 'guerras secretas', year: null, issue: '2' });
  assert.deepEqual(resolveComicSearchNames('guerras secretas'), ['guerras secretas', 'Secret Wars']);
  assert.deepEqual(resolveComicSearchNames('novos vingadores'), ['novos vingadores', 'New Avengers']);

  await call('PUT', '/settings', { comic_mode: true });
  const sw = (await call('POST', '/comics/guides/preset/hickman-secret-wars')).json;

  let gcdCalled = false;
  const searchHandler = async (url, opts) => {
    const s = String(url);
    if (s.startsWith('http://127.0.0.1:')) return realFetch(url, opts);
    if (s.includes('comics.org/api/')) { gcdCalled = true; return new Response('{}', { status: 404 }); }
    if (s.includes('marvel.fandom.com/api.php')) {
      return Response.json({
        query: {
          pages: {
            1: {
              title: 'Secret Wars Vol 1 2',
              revisions: [{ slots: { main: { '*': '{{Marvel Database:Comic Template\n| Year = 2015\n| StoryTitle1 = Doom Messiah\n| Writers1_1 = Jonathan Hickman\n}}' } } }],
            },
          },
        },
      });
    }
    if (s.includes('dc.fandom.com/api.php')) return Response.json({ query: { pages: {} } });
    if (s.includes('itunes.apple.com')) return Response.json({ results: [] });
    if (s.includes('openlibrary.org')) return Response.json({ docs: [] });
    return new Response('{}', { status: 404 });
  };
  mockFetch = searchHandler;
  globalThis.fetch = searchHandler;

  const res = (await call('GET', '/comics/search?q=guerras%20secretas%20%232&gcd=0')).json;
  assert.equal(gcdCalled, false);
  assert.ok(res.issues.length >= 1);
  const hit = res.issues[0];
  assert.equal(hit.series_name, 'Secret Wars');
  assert.equal(hit.issue_number, '2');
  assert.equal(hit.guide_id, sw.id);
  assert.equal(hit.title, 'Doom Messiah');
});

test('credenciais opcionais de Comic Vine e Metron buscam capa exata sem vazar em /profile nem /export.json', async () => {
  await call('PUT', '/settings', {
    comic_mode: true,
    comicvine_api_key: 'segredo-cv-123',
    metron_username: 'leitor',
    metron_password: 'senha-super-secreta',
  });

  const prof = (await call('GET', '/profile')).json;
  assert.deepEqual(prof.comic_cover_sources, { comicvine: true, metron: true });
  assert.ok(!JSON.stringify(prof).includes('segredo-cv-123'));
  assert.ok(!JSON.stringify(prof).includes('senha-super-secreta'));

  const exported = (await call('GET', '/export.json')).json;
  assert.ok(!JSON.stringify(exported).includes('segredo-cv-123'));
  assert.ok(!JSON.stringify(exported).includes('senha-super-secreta'));

  const fakePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(1400, 0x11)]);
  const metronHandler = async (url, opts) => {
    const s = String(url);
    if (s.startsWith('http://127.0.0.1:')) return realFetch(url, opts);
    if (s.startsWith('https://metron.cloud/api/issue/?')) {
      assert.ok(opts?.headers?.Authorization?.startsWith('Basic '));
      return Response.json({ results: [{ id: 777, number: '1', series: { name: 'Secret Warriors', year_began: 2009 } }] });
    }
    if (s === 'https://metron.cloud/api/issue/777/') {
      return Response.json({
        id: 777,
        number: '1',
        name: ['Nick Fury, Agent of Nothing'],
        series: { name: 'Secret Warriors', year_began: 2009 },
        publisher: { name: 'Marvel' },
        cover_date: '2009-04-01',
        image: 'https://static.metron.cloud/media/issue/2009/04/sw1.png',
        credits: [{ creator: 'Jonathan Hickman', role: [{ name: 'Writer' }] }],
      });
    }
    if (s === 'https://static.metron.cloud/media/issue/2009/04/sw1.png') {
      return new Response(fakePng, { status: 200, headers: { 'Content-Type': 'image/png' } });
    }
    return new Response('{}', { status: 404 });
  };
  mockFetch = metronHandler;
  globalThis.fetch = metronHandler;

  const detail = (await call('GET', '/comics/issue?series=Secret%20Warriors&year=2009&number=1')).json;
  assert.equal(detail.source, 'metron');
  assert.equal(detail.cover_kind, 'issue');
  assert.ok(detail.cover.endsWith('.png'));
  assert.equal(detail.title, 'Nick Fury, Agent of Nothing');
  assert.equal(detail.has_single_issue_cover_source, true);
});

test('histórico (Diário e calendário) inclui quadrinhos lidos e edições de guias sem duplicar, respeitando comic_mode', async () => {
  await call('PUT', '/settings', { comic_mode: true });
  const book = (await call('POST', '/books', { title: 'A Biblioteca da Meia Noite', authors: 'Matt Haig', status: 'want' })).json;
  await call('POST', `/books/${book.id}/logs`, { finished_on: '2026-11-07', rating: 8 });

  const tpb = (await call('POST', '/books', {
    title: 'Secret Wars',
    media_type: 'comic',
    comic_format: 'tpb',
    publisher: 'Marvel',
    status: 'want',
  })).json;
  await call('POST', `/books/${tpb.id}/logs`, { finished_on: '2026-12-20', rating: 10 });

  const guide = (await call('POST', '/comics/guides/preset/hickman-secret-wars')).json;
  // Marca 2 edições da mesma série no mesmo dia -> agrupa em uma linha no Diário.
  await call('PATCH', `/comics/guides/${guide.id}/items/${guide.items[0].id}`, { read_at: '2026-12-25', rating: 9 });
  await call('PATCH', `/comics/guides/${guide.id}/items/${guide.items[1].id}`, { read_at: '2026-12-25' });
  // Vincula uma 3ª edição ao encadernado já registrado no dia 2026-12-20 -> não duplica no Diário.
  await call('PATCH', `/comics/guides/${guide.id}/items/${guide.items[2].id}`, { read_at: '2026-12-20', book_id: tpb.id });

  const diary = (await call('GET', '/diary')).json;
  assert.deepEqual(diary.years, [2026]);
  assert.equal(diary.entries.length, 3);
  assert.equal(diary.entries[0].entry_type, 'guide');
  assert.equal(diary.entries[0].guide_id, guide.id);
  assert.equal(diary.entries[0].issues_count, 2);
  assert.equal(diary.entries[0].book.title, 'S.H.I.E.L.D. (2010) #1–#2');
  assert.equal(diary.entries[1].book.id, tpb.id);
  assert.equal(diary.entries[1].guide_id, undefined);
  assert.deepEqual(diary.entries[1].guides, [{ id: guide.id, title: guide.title }]);
  assert.equal(diary.entries[2].book.id, book.id);
  assert.equal(diary.entries[2].guides, undefined);

  // Calendário de dezembro inclui o encadernado (dia 20) e as edições do guia (dia 25).
  const cal = (await call('GET', '/diary/calendar?month=2026-12')).json;
  assert.equal(cal.finishes.length, 2);
  assert.equal(cal.finishes[0].finished_on, '2026-12-20');
  assert.equal(cal.finishes[0].book.id, tpb.id);
  assert.equal(cal.finishes[1].finished_on, '2026-12-25');
  assert.equal(cal.finishes[1].guide_id, guide.id);

  // Com modo quadrinhos desligado, Diário e calendário voltam a mostrar só livros.
  await call('PUT', '/settings', { comic_mode: false });
  const diaryOff = (await call('GET', '/diary')).json;
  assert.equal(diaryOff.entries.length, 1);
  assert.equal(diaryOff.entries[0].book.id, book.id);
  const calOff = (await call('GET', '/diary/calendar?month=2026-12')).json;
  assert.equal(calOff.finishes.length, 0);
});

test('extractCollects limpa entidades numéricas como &#xa0; sem engolir o restante da sinopse', () => {
  const raw = 'Collects Secret Wars #1-9, Free Comic Book Day 2015 Secret Wars #0 (Secret Wars story).&#xa0; The Marvel Universe is no more! The interdimensional Incursions have eliminated each and every alternate universe.';
  assert.equal(
    extractCollects(raw),
    'Secret Wars #1-9, Free Comic Book Day 2015 Secret Wars #0 (Secret Wars story)',
  );
});

test('guias concluídos somam em livros lidos, meta anual e números da leitura apenas ao finalizar os essenciais', async () => {
  await call('PUT', '/settings', { comic_mode: true, goal: 10 });
  const currentYear = new Date().getFullYear();

  // Guia vazio nunca conta como concluído.
  const emptyGuide = (await call('POST', '/comics/guides', { title: 'Guia vazio', items: [] })).json;
  assert.equal(emptyGuide.items.length, 0);

  // Guia com 2 itens essenciais e 1 opcional.
  const guide = (await call('POST', '/comics/guides', {
    title: 'Mini Guerras Secretas',
    publisher: 'Marvel',
    creator: 'Jonathan Hickman',
    items: [
      { arc: 'Prólogo', series_name: 'Secret Wars', series_year: 2015, issue_number: '1', optional: false },
      { arc: 'Final', series_name: 'Secret Wars', series_year: 2015, issue_number: '2', optional: false },
      { arc: 'Extra', series_name: 'Secret Wars Journal', series_year: 2015, issue_number: '1', optional: true },
    ],
  })).json;

  // 1 essencial + 1 opcional lidos -> guia ainda incompleto, não soma em livros lidos.
  await call('PATCH', `/comics/guides/${guide.id}/items/${guide.items[0].id}`, { read_at: `${currentYear}-04-01` });
  await call('PATCH', `/comics/guides/${guide.id}/items/${guide.items[2].id}`, { read_at: `${currentYear}-04-02` });
  let profile = (await call('GET', '/profile')).json;
  assert.equal(profile.counts.books, 0);
  assert.equal(profile.goal.done, 0);
  let stats = (await call('GET', `/stats?year=${currentYear}`)).json;
  assert.equal(stats.books, 0);

  // Ao marcar o último essencial em maio -> soma +1 em livros lidos, meta do ano e Números.
  await call('PATCH', `/comics/guides/${guide.id}/items/${guide.items[1].id}`, { read_at: `${currentYear}-05-10` });
  profile = (await call('GET', '/profile')).json;
  assert.equal(profile.counts.books, 1);
  assert.equal(profile.goal.done, 1);
  assert.ok(profile.recap_years.includes(currentYear));
  stats = (await call('GET', `/stats?year=${currentYear}`)).json;
  assert.equal(stats.books, 1);
  assert.equal(stats.unique_books, 1);
  assert.equal(stats.months[4].books, 1);
  assert.ok(stats.years.includes(currentYear));

  // Ler ou remarcar opcional em outro ano não altera o ano de conclusão nem conta dobrado.
  await call('PATCH', `/comics/guides/${guide.id}/items/${guide.items[2].id}`, { read_at: `${currentYear - 1}-12-20` });
  profile = (await call('GET', '/profile')).json;
  assert.equal(profile.counts.books, 1);
  assert.equal(profile.goal.done, 1);
  stats = (await call('GET', `/stats?year=${currentYear}`)).json;
  assert.equal(stats.books, 1);

  // Desmarcar um item essencial reverte a contagem.
  await call('PATCH', `/comics/guides/${guide.id}/items/${guide.items[1].id}`, { read_at: null });
  profile = (await call('GET', '/profile')).json;
  assert.equal(profile.counts.books, 0);
  assert.equal(profile.goal.done, 0);

  // Guia composto só por itens opcionais conta quando todos forem lidos.
  const optGuide = (await call('POST', '/comics/guides', {
    title: 'Tie-ins extras',
    items: [
      { arc: 'Extras', series_name: 'Battleworld', series_year: 2015, issue_number: '1', optional: true },
      { arc: 'Extras', series_name: 'Battleworld', series_year: 2015, issue_number: '2', optional: true },
    ],
  })).json;
  await call('PATCH', `/comics/guides/${optGuide.id}/items/${optGuide.items[0].id}`, { read_at: `${currentYear}-06-10` });
  assert.equal((await call('GET', '/profile')).json.counts.books, 0);
  await call('PATCH', `/comics/guides/${optGuide.id}/items/${optGuide.items[1].id}`, { read_at: `${currentYear}-06-15` });
  profile = (await call('GET', '/profile')).json;
  assert.equal(profile.counts.books, 1);
  assert.equal(profile.goal.done, 1);

  // Com modo quadrinhos desligado, guia concluído deixa de somar.
  await call('PUT', '/settings', { comic_mode: false });
  profile = (await call('GET', '/profile')).json;
  assert.equal(profile.counts.books, 0);
  assert.equal(profile.goal.done, 0);
  assert.equal((await call('GET', `/stats?year=${currentYear}`)).json.books, 0);
});

test('edição avulsa vinculada a saga aparece com nome da saga no Diário, sincroniza leitura/desmarcação e soma páginas nas estatísticas mesmo com zero livros no ano', async () => {
  await call('PUT', '/settings', { comic_mode: true, goal: 10 });
  const guide = (await call('POST', '/comics/guides/preset/hickman-secret-wars')).json;
  const sw2 = guide.items.find((i) => i.series_name === 'Secret Wars' && i.issue_number === '2');

  const issue = (await call('POST', '/books', {
    title: 'Secret Wars (2015) #2: Doom Messiah',
    media_type: 'comic',
    comic_format: 'issue',
    publisher: 'Marvel',
    series_name: 'Secret Wars',
    series_year: 2015,
    issue_number: '2',
    pages: 34,
    status: 'want',
    owned_formats: ['pdf'],
  })).json;

  // Vincula e marca como lida pelo guia -> cria log da edição e soma páginas sem somar livros.
  await call('PATCH', `/comics/guides/${guide.id}/items/${sw2.id}`, { book_id: issue.id, read_at: '2026-12-26' });

  const diary = (await call('GET', '/diary?year=2026')).json;
  assert.equal(diary.entries.length, 1);
  assert.equal(diary.entries[0].book.id, issue.id);
  assert.equal(diary.entries[0].guide_id, undefined);
  assert.deepEqual(diary.entries[0].guides, [{ id: guide.id, title: guide.title }]);

  const detail = (await call('GET', `/comics/issue?item_id=${sw2.id}`)).json;
  assert.equal(detail.pages, 34);
  assert.deepEqual(detail.book.owned_formats, ['pdf']);

  const profile = (await call('GET', '/profile')).json;
  assert.equal(profile.counts.books, 0);
  assert.equal(profile.counts.pages, 34);
  assert.equal(profile.goal.done, 0);

  const stats = (await call('GET', '/stats?year=2026')).json;
  assert.equal(stats.books, 0);
  assert.equal(stats.pages, 34);
  assert.equal(stats.months[11].pages, 34);
  assert.ok(stats.years.includes(2026));

  // Desmarcar no guia remove o log correspondente da edição avulsa.
  await call('PATCH', `/comics/guides/${guide.id}/items/${sw2.id}`, { read: false });
  assert.equal((await call('GET', '/diary?year=2026')).json.entries.length, 0);
  assert.equal((await call('GET', '/profile')).json.counts.pages, 0);

  // Remarcar e apagar o log pela página da HQ também desmarca no guia.
  await call('PATCH', `/comics/guides/${guide.id}/items/${sw2.id}`, { read_at: '2026-12-26' });
  const logId = (await call('GET', `/books/${issue.id}`)).json.logs[0].id;
  await call('DELETE', `/logs/${logId}`);
  const refreshed = (await call('GET', `/comics/guides/${guide.id}`)).json;
  assert.equal(refreshed.items.find((i) => i.id === sw2.id).read_at, null);
});

test('progresso anotado em quadrinhos aparece no Diário e Calendário quando o modo quadrinhos está ativo', async () => {
  await call('PUT', '/settings', { comic_mode: true });
  const comic = (await call('POST', '/books', {
    title: 'Watchmen Encadernado',
    authors: ['Alan Moore'],
    media_type: 'comic',
    comic_format: 'hardcover',
    publisher: 'DC',
    pages: 416,
  })).json;

  await call('POST', `/books/${comic.id}/progress`, { page: 80, on_day: '2025-04-02' });
  await call('POST', `/books/${comic.id}/progress`, { page: 160, on_day: '2025-04-05' });

  const diaryOn = (await call('GET', '/diary?year=2025')).json;
  const comicEntries = diaryOn.entries.filter((e) => e.book.id === comic.id);
  assert.equal(comicEntries.length, 2);
  assert.equal(comicEntries[0].entry_type, 'progress');
  assert.equal(comicEntries[0].on_day, '2025-04-05');
  assert.equal(comicEntries[0].page, 160);
  assert.equal(comicEntries[0].pages_read, 80);

  const calOn = (await call('GET', '/diary/calendar?month=2025-04')).json;
  assert.deepEqual(calOn.progress_days, ['2025-04-02', '2025-04-05']);
  assert.equal(calOn.progress.filter((p) => p.book.id === comic.id).length, 2);

  // Item de guia vinculado à HQ e marcado como lido em 2025-04-05 oculta o progresso daquele dia no Diário e Calendário.
  const guide = (await call('POST', '/comics/guides', {
    title: 'Guia Watchmen',
    items: [{ series_name: 'Watchmen', issue_number: '1', book_id: comic.id }],
  })).json;
  await call('PATCH', `/comics/guides/${guide.id}/items/${guide.items[0].id}`, { read_at: '2025-04-05' });
  const diaryAfterGuide = (await call('GET', '/diary?year=2025')).json;
  assert.equal(diaryAfterGuide.entries.some((e) => e.entry_type === 'progress' && e.book.id === comic.id && e.on_day === '2025-04-05'), false);
  assert.equal(diaryAfterGuide.entries.some((e) => e.entry_type === 'progress' && e.book.id === comic.id && e.on_day === '2025-04-02'), true);
  const calAfterGuide = (await call('GET', '/diary/calendar?month=2025-04')).json;
  assert.deepEqual(calAfterGuide.progress_days, ['2025-04-02']);

  // Com media=book ou comic_mode desligado, progresso de HQ não entra.
  const diaryBooks = (await call('GET', '/diary?year=2025&media=book')).json;
  assert.equal(diaryBooks.entries.some((e) => e.book.id === comic.id), false);
  await call('PUT', '/settings', { comic_mode: false });
  const diaryOff = (await call('GET', '/diary?year=2025')).json;
  assert.equal(diaryOff.entries.some((e) => e.book.id === comic.id), false);
  const calOff = (await call('GET', '/diary/calendar?month=2025-04')).json;
  assert.equal(calOff.progress.some((p) => p.book.id === comic.id), false);
});

test('edições avulsas ficam fora das estantes, sincronizam nota com o guia e cada arco concluído entra nas duas estantes com sua média (sem o guia inteiro)', async () => {
  await call('PUT', '/settings', { comic_mode: true });
  const year = new Date().getFullYear();

  const guide = (await call('POST', '/comics/guides', {
    title: 'Saga Guerras Secretas',
    publisher: 'Marvel',
    creator: 'Jonathan Hickman',
    characters: ['Doutor Destino', 'Quarteto Fantástico'],
    items: [
      { arc: 'Fantastic Four & FF', arc_order: 0, series_name: 'Fantastic Four', series_year: 1998, issue_number: '570', optional: false },
      { arc: 'Fantastic Four & FF', arc_order: 0, series_name: 'Fantastic Four', series_year: 1998, issue_number: '571', optional: false },
      { arc: 'Fantastic Four & FF', arc_order: 0, series_name: 'FF', series_year: 2011, issue_number: '1', optional: true },
      { arc: 'Secret Wars', arc_order: 1, series_name: 'Secret Wars', series_year: 2015, issue_number: '1', optional: false },
      { arc: 'Secret Wars', arc_order: 1, series_name: 'Secret Wars', series_year: 2015, issue_number: '2', optional: false },
    ],
  })).json;

  const mkIssue = async (series, seriesYear, num, pages, coverFile) => {
    const created = (await call('POST', '/books', {
      title: `${series} (${seriesYear}) #${num}`,
      media_type: 'comic',
      comic_format: 'issue',
      publisher: 'Marvel',
      series_name: series,
      series_year: seriesYear,
      issue_number: num,
      pages,
      owned_formats: ['pdf'],
    })).json;
    if (coverFile) db.prepare('UPDATE books SET cover_file = ? WHERE id = ?').run(coverFile, created.id);
    return created;
  };

  const ff570 = await mkIssue('Fantastic Four', 1998, '570', 24, 'ci-0000000000000001.jpg');
  const ff571 = await mkIssue('Fantastic Four', 1998, '571', 26, 'ci-0000000000000002.jpg');
  const ffOpt = await mkIssue('FF', 2011, '1', 20, null);
  const sw1 = await mkIssue('Secret Wars', 2015, '1', 42, 'ci-0000000000000003.jpg');
  const sw2 = await mkIssue('Secret Wars', 2015, '2', 32, 'ci-0000000000000004.jpg');

  // Marca apenas 1 de 2 essenciais de Fantastic Four & FF e dá nota 5 estrelas pelo log (sem releitura).
  await call('PATCH', `/comics/guides/${guide.id}/items/${guide.items[0].id}`, { book_id: ff570.id, read_at: `${year}-05-01` });
  await call('PATCH', `/comics/guides/${guide.id}/items/${guide.items[1].id}`, { book_id: ff571.id });
  await call('PATCH', `/comics/guides/${guide.id}/items/${guide.items[2].id}`, { book_id: ffOpt.id, read_at: `${year}-05-02` });
  await call('PATCH', `/comics/guides/${guide.id}/items/${guide.items[3].id}`, { book_id: sw1.id });
  await call('PATCH', `/comics/guides/${guide.id}/items/${guide.items[4].id}`, { book_id: sw2.id });

  const ff570Log = (await call('GET', `/books/${ff570.id}`)).json.logs[0];
  const patchRes = await call('PATCH', `/logs/${ff570Log.id}`, { rating: 10 });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.json.reread, false);
  assert.equal((await call('GET', `/books/${ff570.id}`)).json.logs.length, 1);

  const ffOptLog = (await call('GET', `/books/${ffOpt.id}`)).json.logs[0];
  await call('PATCH', `/logs/${ffOptLog.id}`, { rating: 10 });

  // Enquanto nenhum arco foi finalizado, nem as issues nota 5 nem o guia entram em nenhuma estante.
  assert.equal((await call('GET', '/shelf?status=all')).json.length, 0);
  assert.equal((await call('GET', '/comics/shelf?status=all')).json.length, 0);
  assert.equal((await call('GET', '/comics/shelf?format=issue')).json.length, 0);

  // Finaliza o arco 1 (Fantastic Four & FF) e dá nota 4 estrelas em ff571 pelo guia -> sincroniza no log/Diário.
  await call('PATCH', `/comics/guides/${guide.id}/items/${guide.items[1].id}`, { read_at: `${year}-05-05`, rating: 8 });
  assert.equal((await call('GET', `/books/${ff571.id}`)).json.book.rating, 8);
  assert.equal((await call('GET', `/books/${ff571.id}`)).json.logs[0].rating, 8);

  // Arco 1 entra nas DUAS estantes imediatamente com média (10 + 8 + 10) / 3 = 9,4 (4,7★), mesmo com o guia incompleto!
  // O guia inteiro ("Saga Guerras Secretas") NÃO entra na estante.
  let mainShelf = (await call('GET', '/shelf?status=all')).json;
  assert.equal(mainShelf.length, 1);
  assert.equal(mainShelf[0].guide_id, guide.id);
  assert.equal(mainShelf[0].arc_name, 'Fantastic Four & FF');
  assert.equal(mainShelf[0].title, 'Fantastic Four & FF');
  assert.equal(mainShelf[0].subtitle, 'Saga Guerras Secretas');
  assert.equal(mainShelf[0].comic_format, 'arc');
  assert.equal(mainShelf[0].rating, 9.4);
  assert.equal(mainShelf[0].rated_count, 3);
  assert.equal(mainShelf[0].pages, 24 + 26 + 20);
  assert.equal(mainShelf[0].cover, '/covers/file/ci-0000000000000001.jpg');
  assert.deepEqual(mainShelf[0].owned_formats, ['pdf']);
  assert.deepEqual(mainShelf[0].genres, ['graphic']);

  let comicShelf = (await call('GET', '/comics/shelf?status=all&format=arc')).json;
  assert.equal(comicShelf.length, 1);
  assert.equal(comicShelf[0].title, 'Fantastic Four & FF');
  assert.equal(comicShelf[0].rating, 9.4);

  // Guia retorna média e conclusão por arco.
  let guideState = (await call('GET', `/comics/guides/${guide.id}`)).json;
  assert.equal(guideState.completed, false);
  assert.equal(guideState.arcs[0].name, 'Fantastic Four & FF');
  assert.equal(guideState.arcs[0].completed, true);
  assert.equal(guideState.arcs[0].rating, 9.4);
  assert.equal(guideState.arcs[1].name, 'Secret Wars');
  assert.equal(guideState.arcs[1].completed, false);

  // Finaliza o arco 2 (Secret Wars): sw1 com nota 9 (4,5★) e sw2 sem nota (não derruba a média).
  await call('PATCH', `/comics/guides/${guide.id}/items/${guide.items[3].id}`, { read_at: `${year}-05-10`, rating: 9 });
  await call('PATCH', `/comics/guides/${guide.id}/items/${guide.items[4].id}`, { read_at: `${year}-05-12` });

  // Agora os DOIS arcos aparecem nas duas estantes, cada um com sua própria média; o guia inteiro NÃO entra.
  mainShelf = (await call('GET', '/shelf?status=all')).json;
  assert.deepEqual(mainShelf.map((b) => [b.title, b.rating]), [
    ['Secret Wars', 9],
    ['Fantastic Four & FF', 9.4],
  ]);
  assert.equal(mainShelf.some((b) => b.title === 'Saga Guerras Secretas'), false, 'o guia inteiro não entra na estante');
  assert.equal(mainShelf[0].cover, '/covers/file/ci-0000000000000003.jpg');
  assert.equal(mainShelf[0].pages, 42 + 32);

  // Em /profile, Meus favoritos inclui os arcos concluídos ordenados pela maior média (sem edições avulsas).
  const profileWithArcs = (await call('GET', '/profile')).json;
  assert.deepEqual(profileWithArcs.favorites.map((b) => [b.title, b.rating]), [
    ['Fantastic Four & FF', 9.4],
    ['Secret Wars', 9],
  ]);
  assert.equal(profileWithArcs.favorites.some((b) => b.comic_format === 'issue'), false, 'edição avulsa não entra nos favoritos');

  comicShelf = (await call('GET', '/comics/shelf?status=read')).json;
  assert.deepEqual(comicShelf.map((b) => [b.title, b.rating]), [
    ['Secret Wars', 9],
    ['Fantastic Four & FF', 9.4],
  ]);

  // Alterar nota de ff571 para 5 estrelas (10) atualiza a média de Fantastic Four & FF nas duas estantes para 10 (5★).
  await call('PATCH', `/logs/${(await call('GET', `/books/${ff571.id}`)).json.logs[0].id}`, { rating: 10 });
  assert.equal((await call('GET', '/shelf?status=read')).json.find((b) => b.title === 'Fantastic Four & FF').rating, 10);
  assert.equal((await call('GET', '/comics/shelf?status=read')).json.find((b) => b.title === 'Fantastic Four & FF').rating, 10);

  // Limpar a nota de ff571 sincroniza null nos dois lados.
  await call('PATCH', `/comics/guides/${guide.id}/items/${guide.items[1].id}`, { rating: null });
  assert.equal((await call('GET', `/books/${ff571.id}`)).json.book.rating, null);
  assert.equal((await call('GET', `/comics/guides/${guide.id}`)).json.arcs[0].rated_count, 2);

  // Desmarcar uma edição essencial de Secret Wars remove só Secret Wars das estantes, mantendo Fantastic Four & FF.
  await call('PATCH', `/comics/guides/${guide.id}/items/${guide.items[4].id}`, { read: false });
  assert.deepEqual((await call('GET', '/shelf?status=all')).json.map((b) => b.title), ['Fantastic Four & FF']);
  assert.deepEqual((await call('GET', '/comics/shelf?status=all')).json.map((b) => b.title), ['Fantastic Four & FF']);

  // Desligar modo quadrinhos tira o arco concluído da estante de livros e dos favoritos do perfil.
  await call('PUT', '/settings', { comic_mode: false });
  assert.equal((await call('GET', '/shelf?status=all')).json.length, 0);
  assert.equal((await call('GET', '/profile')).json.favorites.length, 0);

  // Encadernado (TPB) ligado a um item de guia não tem a própria nota sobrescrita pela nota da edição.
  await call('PUT', '/settings', { comic_mode: true });
  const tpb = (await call('POST', '/books', {
    title: 'Secret Wars TPB',
    media_type: 'comic',
    comic_format: 'tpb',
    publisher: 'Marvel',
  })).json;
  await call('POST', `/books/${tpb.id}/logs`, { finished_on: `${year}-06-01`, rating: 9 });
  const profileWithTpb = (await call('GET', '/profile')).json;
  assert.deepEqual(profileWithTpb.favorites.map((b) => [b.title, b.rating]), [
    ['Fantastic Four & FF', 10],
    ['Secret Wars TPB', 9],
  ]);
  const tpbGuide = (await call('POST', '/comics/guides', {
    title: 'Guia TPB',
    items: [{ series_name: 'Secret Wars', issue_number: '1', book_id: tpb.id }],
  })).json;
  await call('PATCH', `/comics/guides/${tpbGuide.id}/items/${tpbGuide.items[0].id}`, { rating: 4 });
  assert.equal((await call('GET', `/books/${tpb.id}`)).json.book.rating, 9);
});

test('sincronização de nota de edição avulsa preserva nota legada ao mudar data, converge com releitura e PATCH combinado e respeita filtros de arcos', async () => {
  await call('PUT', '/settings', { comic_mode: true });
  const year = new Date().getFullYear();

  const issue = (await call('POST', '/books', {
    title: 'Secret Wars (2015) #1',
    media_type: 'comic',
    comic_format: 'issue',
    publisher: 'Marvel',
    series_name: 'Secret Wars',
    series_year: 2015,
    issue_number: '1',
    pages: 42,
    characters: ['Doutor Destino'],
  })).json;

  const guideA = (await call('POST', '/comics/guides', {
    title: 'Guia A',
    publisher: 'Marvel',
    characters: ['Doutor Destino'],
    items: [{ arc: 'Arco A', arc_order: 0, series_name: 'Secret Wars', series_year: 2015, issue_number: '1', book_id: issue.id }],
  })).json;
  const guideB = (await call('POST', '/comics/guides', {
    title: 'Guia B',
    publisher: 'DC',
    items: [{ arc: 'Arco B', arc_order: 0, series_name: 'Secret Wars', series_year: 2015, issue_number: '1', book_id: issue.id }],
  })).json;

  // M1: legado com nota no item do guia (8) e log sem nota (null). Mudar apenas finished_on não apaga o 8.
  await call('PATCH', `/comics/guides/${guideA.id}/items/${guideA.items[0].id}`, { read_at: `${year}-01-10` });
  db.prepare('UPDATE reading_guide_items SET rating = 8 WHERE id = ?').run(guideA.items[0].id);
  const firstLog = (await call('GET', `/books/${issue.id}`)).json.logs[0];
  assert.equal(firstLog.rating, null);
  await call('PATCH', `/logs/${firstLog.id}`, { finished_on: `${year}-01-12` });
  assert.equal((await call('GET', `/comics/guides/${guideA.id}`)).json.items[0].rating, 8);

  // M2: releitura (jan=7, mai=10). Avaliar pelo guia atualiza a nota efetiva (mai=4, mantendo jan=7) e limpar zera tudo.
  await call('PATCH', `/logs/${firstLog.id}`, { rating: 7 });
  const rereadLog = (await call('POST', `/books/${issue.id}/logs`, { finished_on: `${year}-05-10`, rating: 10, reread: true })).json;
  assert.equal((await call('GET', `/comics/guides/${guideA.id}`)).json.items[0].rating, 10);
  assert.equal((await call('GET', `/comics/guides/${guideB.id}`)).json.items[0].rating, 10);

  await call('PATCH', `/comics/guides/${guideA.id}/items/${guideA.items[0].id}`, { rating: 4 });
  let bookState = (await call('GET', `/books/${issue.id}`)).json;
  assert.equal(bookState.book.rating, 4);
  assert.equal(bookState.logs.find((l) => l.id === rereadLog.id).rating, 4);
  assert.equal(bookState.logs.find((l) => l.id === firstLog.id).rating, 7);
  assert.equal((await call('GET', `/comics/guides/${guideA.id}`)).json.items[0].rating, 4);
  assert.equal((await call('GET', `/comics/guides/${guideB.id}`)).json.items[0].rating, 4);

  // Limpar nota no guia zera os logs e todos os guias vinculados, sem voltar para 7 nem 10.
  await call('PATCH', `/comics/guides/${guideA.id}/items/${guideA.items[0].id}`, { rating: null });
  bookState = (await call('GET', `/books/${issue.id}`)).json;
  assert.equal(bookState.book.rating, null);
  assert.equal(bookState.logs.every((l) => l.rating === null), true);
  assert.equal((await call('GET', `/comics/guides/${guideA.id}`)).json.items[0].rating, null);
  assert.equal((await call('GET', `/comics/guides/${guideB.id}`)).json.items[0].rating, null);

  // M3: livro já tem log de 2025 com nota 9; PATCH no guia B com read_at antigo (2020-01-01) e rating 6 converge em 6 em todos os pontos.
  await call('PATCH', `/logs/${rereadLog.id}`, { finished_on: '2025-05-10', rating: 9 });
  const patchedB = (await call('PATCH', `/comics/guides/${guideB.id}/items/${guideB.items[0].id}`, { read_at: '2020-01-01', rating: 6 })).json;
  assert.equal(patchedB.items[0].rating, 6);
  assert.equal((await call('GET', `/comics/guides/${guideA.id}`)).json.items[0].rating, 6);
  assert.equal((await call('GET', `/books/${issue.id}`)).json.book.rating, 6);

  // Filtros publisher e character em /comics/shelf funcionam para arcos concluídos.
  const marvelOnly = (await call('GET', '/comics/shelf?status=read&publisher=Marvel')).json;
  assert.deepEqual(marvelOnly.map((b) => b.title), ['Arco A']);
  const doomOnly = (await call('GET', `/comics/shelf?status=read&character=${encodeURIComponent('Doutor Destino')}`)).json;
  assert.equal(doomOnly.some((b) => b.title === 'Arco A'), true);
  assert.equal(doomOnly.some((b) => b.title === 'Arco B'), true);
  const dcOnly = (await call('GET', '/comics/shelf?status=read&publisher=DC')).json;
  assert.deepEqual(dcOnly.map((b) => b.title), ['Arco B']);

  // Arco só com opcionais entra na estante somente quando todos os opcionais são lidos.
  const optGuide = (await call('POST', '/comics/guides', {
    title: 'Guia Opcional',
    publisher: 'Marvel',
    items: [
      { arc: 'Extras', arc_order: 0, series_name: 'Battleworld', issue_number: '1', optional: true },
      { arc: 'Extras', arc_order: 0, series_name: 'Battleworld', issue_number: '2', optional: true },
    ],
  })).json;
  await call('PATCH', `/comics/guides/${optGuide.id}/items/${optGuide.items[0].id}`, { read_at: `${year}-07-01`, rating: 8 });
  assert.equal((await call('GET', '/shelf?status=read')).json.some((b) => b.title === 'Extras'), false);
  await call('PATCH', `/comics/guides/${optGuide.id}/items/${optGuide.items[1].id}`, { read_at: `${year}-07-02`, rating: 10 });
  const optEntry = (await call('GET', '/shelf?status=read')).json.find((b) => b.title === 'Extras');
  assert.ok(optEntry);
  assert.equal(optEntry.rating, 9);
});

test('migração v5 -> v6 copia nota legada do guia para log sem nota da mesma data sem afetar TPB', () => {
  const migDir = mkdtempSync(join(tmpdir(), 'orelha-mig-v6-'));
  try {
    const db5 = new DatabaseSync(join(migDir, 'orelha.sqlite'));
    db5.exec(`
      CREATE TABLE books (
        id TEXT PRIMARY KEY, ol_key TEXT UNIQUE, title TEXT NOT NULL, title_is_pt INTEGER NOT NULL DEFAULT 0,
        original_title TEXT, subtitle TEXT, authors TEXT NOT NULL DEFAULT '[]', year INTEGER, pages INTEGER,
        isbn TEXT, cover_id INTEGER, cover_isbn TEXT, cover_file TEXT, color TEXT, description TEXT,
        subjects TEXT NOT NULL DEFAULT '[]', source TEXT NOT NULL DEFAULT 'openlibrary',
        user_edited INTEGER NOT NULL DEFAULT 0, details_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
        media_type TEXT NOT NULL DEFAULT 'book', comic_format TEXT, publisher TEXT, series_name TEXT,
        series_year INTEGER, issue_number TEXT, issues_count INTEGER, current_issue INTEGER, collects TEXT,
        credits_json TEXT, characters TEXT NOT NULL DEFAULT '[]', universe TEXT, gcd_series_id INTEGER, gcd_issue_id INTEGER
      );
      CREATE TABLE shelf (
        book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE, status TEXT, liked INTEGER NOT NULL DEFAULT 0,
        current_page INTEGER, started_on TEXT, owned_formats TEXT NOT NULL DEFAULT '[]', demo INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        finished_on TEXT, started_on TEXT, rating INTEGER CHECK (rating BETWEEN 1 AND 10), review TEXT,
        spoilers INTEGER NOT NULL DEFAULT 0, reread INTEGER NOT NULL DEFAULT 0, format TEXT,
        import_key TEXT UNIQUE, demo INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE reading_guides (
        id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT UNIQUE, title TEXT NOT NULL, subtitle TEXT, description TEXT,
        publisher TEXT, creator TEXT, characters TEXT NOT NULL DEFAULT '[]', source TEXT NOT NULL DEFAULT 'manual',
        demo INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE reading_guide_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT, guide_id INTEGER NOT NULL REFERENCES reading_guides(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, arc TEXT, arc_order INTEGER NOT NULL DEFAULT 0, series_name TEXT NOT NULL,
        series_year INTEGER, issue_number TEXT NOT NULL, title TEXT, collected_in TEXT, optional INTEGER NOT NULL DEFAULT 0,
        note TEXT, book_id TEXT REFERENCES books(id) ON DELETE SET NULL, read_at TEXT,
        rating INTEGER CHECK (rating BETWEEN 1 AND 10), gcd_series_id INTEGER, gcd_issue_id INTEGER
      );
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO books (id, title, media_type, comic_format) VALUES ('ci_1', 'FF #570', 'comic', 'issue');
      INSERT INTO books (id, title, media_type, comic_format) VALUES ('tpb_1', 'FF TPB', 'comic', 'tpb');
      INSERT INTO logs (book_id, finished_on, rating) VALUES ('ci_1', '2026-05-01', NULL);
      INSERT INTO logs (book_id, finished_on, rating) VALUES ('tpb_1', '2026-05-01', NULL);
      INSERT INTO reading_guides (id, title) VALUES (1, 'Saga');
      INSERT INTO reading_guide_items (guide_id, position, series_name, issue_number, book_id, read_at, rating)
        VALUES (1, 0, 'FF', '570', 'ci_1', '2026-05-01', 8);
      INSERT INTO reading_guide_items (guide_id, position, series_name, issue_number, book_id, read_at, rating)
        VALUES (1, 1, 'FF', '571', 'tpb_1', '2026-05-01', 6);
      PRAGMA user_version = 5;
    `);
    db5.close();

    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      const { db } = await import('./server/db.js');
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 6);
      assert.equal(db.prepare('SELECT rating FROM logs WHERE book_id = ?').get('ci_1').rating, 8);
      assert.equal(db.prepare('SELECT rating FROM logs WHERE book_id = ?').get('tpb_1').rating, null);
      db.close();
    `], {
      cwd: join(import.meta.dirname, '..'),
      env: { ...process.env, ORELHA_DATA_DIR: migDir, ORELHA_NO_ENRICH: '1', ORELHA_NO_QUOTES: '1' },
      stdio: 'pipe',
    });
  } finally {
    rmSync(migDir, { recursive: true, force: true });
  }
});
