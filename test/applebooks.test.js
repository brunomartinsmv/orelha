import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freePort } from './free-port.js';

const dir = mkdtempSync(join(tmpdir(), 'orelha-apple-'));
process.env.ORELHA_DATA_DIR = dir;
process.env.ORELHA_NO_ENRICH = '1';

const { db } = await import('../server/db.js');
const lib = await import('../server/library.js');
const { searchBooks } = await import('../server/openlibrary.js');
const { createApp } = await import('../server/app.js');
const { enrichImported } = await import('../server/importers.js');
const { fetchAppleCover } = await import('../server/apple-covers.js');

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => db.exec('DELETE FROM books; DELETE FROM api_cache; DELETE FROM settings;'));

const ART = 'https://is1-ssl.mzstatic.com/image/thumb/Publication/v4/a/b/c.jpg/100x100bb.jpg';
const ebook = (trackId, trackName, artistName, extra = {}) => ({
  kind: 'ebook', trackId, trackName, artistName, releaseDate: '2024-08-02T07:00:00Z', artworkUrl100: ART,
  description: 'Uma história que não termina com o fim da família e das suas memórias.', ...extra,
});
const olDoc = (key, title, author, extra = {}) => ({ key: `/works/${key}`, title, author_name: [author], ...extra });

const failure = (status) => Object.assign(() => new Response('{}', { status }), { isResponse: true });
function mockCatalogues({ ol = [], apple = [], brasil = null } = {}) {
  const urls = [];
  const reply = (v, wrap) => (v?.isResponse ? v() : Response.json(wrap(v)));
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    const { host } = new URL(url);
    if (host === 'openlibrary.org') return reply(ol, (docs) => ({ docs }));
    if (host === 'itunes.apple.com') return reply(apple, (results) => ({ results }));
    if (host === 'brasilapi.com.br') return brasil ? Response.json(brasil) : new Response('{}', { status: 404 });
    throw new Error(`Rede inesperada: ${url}`);
  };
  return urls;
}

test('livro ausente na Open Library vem da Apple Books com identidade estável', async () => {
  mockCatalogues({ apple: [
    ebook(11, 'De onde eles vêm – Vencedor Jabuti 2025', 'Jeferson Tenório'),
    ebook(12, 'O mundo de Sofia', 'Jostein Gaarder'),
    ebook(13, 'De onde eles vêm', 'Jeferson Tenório', { description: 'An English description of the book.' }),
  ] });
  const [book, ...rest] = await lib.search('de onde eles vem tenorio');
  assert.equal(rest.length, 0);
  assert.deepEqual([book.id, book.title, book.authors, book.year, book.cover], ['ap_11', 'De onde eles vêm', ['Jeferson Tenório'], 2024, null]);
  assert.equal((await lib.search('de onde eles vem tenorio'))[0].id, 'ap_11');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM books').get().n, 1);
});

test('fica só com livros em português, mesmo com sinopse curta', async () => {
  mockCatalogues({ apple: [
    ebook(14, 'Poesia', 'Autora', { description: 'Primeiro livro de poemas de Carlos Drummond de Andrade, publicado em 1930.' }),
    ebook(15, 'Poesia reunida', 'Autora', { description: 'Una novela que narra la historia de una familia que vive en un pueblo que el tiempo olvidó.' }),
    ebook(16, 'Poesia completa', 'Autora', { description: "Un roman que l'on aime et que les lecteurs disent que le temps n'a pas touché." }),
    ebook(17, 'Poesia em inglês', 'Autora', { description: 'A <em>New York Times</em> bestseller! <em>Must read</em> story about life and love.' }),
  ] });
  assert.deepEqual((await searchBooks('poesia autora')).map((d) => d.title), ['Poesia']);
});

test('completar livros importados não consulta a Apple, nem por ISBN', async () => {
  lib.createManualBook({ title: 'Importado', authors: 'Autora', status: 'want' });
  db.exec("UPDATE books SET source = 'import', isbn = '9788535914849', details_at = NULL");
  const urls = mockCatalogues({ apple: [ebook(42, 'Importado', 'Autora')] });
  delete process.env.ORELHA_NO_ENRICH;
  try { await enrichImported({ delayMs: 0 }); } finally { process.env.ORELHA_NO_ENRICH = '1'; }
  assert.ok(urls.some((u) => u.includes('brasilapi')));
  assert.equal(urls.filter((u) => u.includes('itunes')).length, 0);
});

test('não repete o que a Open Library ou a estante já têm', async () => {
  mockCatalogues({
    ol: [olDoc('OL1W', 'Tudo é rio', 'Carla Madeira')],
    apple: [ebook(21, 'Tudo é Rio', 'Carla Madeira'), ebook(22, 'Quando', 'Carla Madeira')],
  });
  assert.deepEqual((await searchBooks('carla madeira')).map((d) => d.title), ['Tudo é rio', 'Quando']);
  lib.createManualBook({ title: 'Quando', authors: 'Carla Madeira', status: 'want' });
  const found = await lib.search('Quando');
  assert.equal(found.filter((b) => b.title === 'Quando').length, 1);
  assert.equal(found[0].source, 'manual');
});

test('a queda de uma fonte não derruba a busca', async () => {
  mockCatalogues({ ol: failure(500), apple: [ebook(31, 'Véspera', 'Carla Madeira')] });
  assert.deepEqual((await searchBooks('vespera')).map((d) => d.title), ['Véspera']);
  db.exec('DELETE FROM api_cache');
  mockCatalogues({ ol: [olDoc('OL2W', 'Véspera', 'Carla Madeira')], apple: failure(500) });
  assert.deepEqual((await searchBooks('vespera')).map((d) => d.title), ['Véspera']);
  db.exec('DELETE FROM api_cache');
  mockCatalogues({ ol: failure(500), apple: failure(500) });
  await assert.rejects(searchBooks('vespera'), { upstream: true });
});

test('por ISBN, a BrasilAPI completa páginas e indica a capa', async () => {
  const isbn = '9788535914849';
  mockCatalogues({ ol: [olDoc('OL3W', '1984', 'George Orwell')], brasil: { title: '1984', page_count: 416 } });
  assert.equal((await searchBooks(isbn))[0].pages, 416);
  db.exec('DELETE FROM api_cache');
  mockCatalogues({ brasil: { title: '1984', page_count: 0, cover_url: 'https://covers.openlibrary.org/b/id/8172473-L.jpg' } });
  const [doc] = await searchBooks(isbn);
  assert.deepEqual([doc.pages, doc.cover_id], [null, 8172473]);
  db.exec('DELETE FROM api_cache');
  mockCatalogues({ apple: [ebook(41, '1984', 'George Orwell')] });
  assert.deepEqual((await searchBooks(isbn)).map((d) => [d.title, d.isbn]), [['1984', isbn]]);
});

test('capa que a loja não tem fica lembrada mesmo com a fila cheia, e o cache não espera', async () => {
  const urls = mockCatalogues();
  const books = [1, 2, 3].map((n) => ({ id: `sem-${n}`, title: `Sem capa ${n}`, authors: '["Autora"]' }));
  const missed = [];
  const ask = (book) => fetchAppleCover(book, 'M', async () => true, () => missed.push(book.id));
  // Respostas já em cache: a fila só espaça idas à rede.
  for (const b of books) {
    const params = new URLSearchParams({ term: `${b.title} Autora`, media: 'ebook', limit: '15', country: 'br' });
    db.prepare('INSERT INTO api_cache (key, value, expires_at) VALUES (?, ?, ?)')
      .run(`https://itunes.apple.com/search?${params}`, '{"results":[]}', Date.now() + 60_000);
  }
  const started = Date.now();
  assert.deepEqual(await Promise.all(books.map(ask)), [false, false, null]);
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.deepEqual(missed, ['sem-1', 'sem-2', 'sem-3']);
  assert.ok(Date.now() - started < 1000);
  assert.equal(urls.length, 0);
});

test('capa alternativa só com a opção ligada, valida a imagem e fica em disco', async (t) => {
  mockCatalogues({ apple: [ebook(51, 'Solitária', 'Eliana Alves Cruz')] });
  const [book] = await lib.search('solitaria');
  const port = await freePort();
  const downloads = [];
  let page = false;
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2000, 1)]);
  const app = createApp({ port, publicPort: 8443, allowedDevices: {} }, {
    fetchImpl: async (url) => {
      downloads.push(url);
      if (page) return new Response('<html>erro</html>'.padEnd(2000));
      return url.includes('mzstatic') ? new Response(jpeg) : new Response('', { status: 404 });
    },
  });
  await new Promise((resolve) => { app.listen(port, '127.0.0.1', resolve); });
  t.after(() => { app.close(); app.closeAllConnections(); });
  const cover = async (path) => (await realFetch(`http://127.0.0.1:${port}${path}`)).status;

  assert.equal(await cover('/covers/book/ap_51'), 404);
  assert.deepEqual(downloads, []);

  lib.updateSettings({ apple_covers: true });
  const path = lib.presentBook(lib.getBookRow(book.id)).cover;
  assert.equal(path, '/covers/book/ap_51');
  assert.equal(await cover(path), 200);
  assert.ok(existsSync(join(dir, 'covers', 'book-ap_51-M.jpg')));
  assert.deepEqual(downloads, [ART.replace('100x100', '400x400')]);
  assert.equal(await cover(path), 200);
  assert.equal(downloads.length, 1);
  page = true;
  assert.equal(await cover(`${path}?s=L`), 404);
  assert.ok(!existsSync(join(dir, 'covers', 'book-ap_51-L.jpg')));
  assert.equal(downloads.length, 2);
  assert.equal(await cover('/covers/book/inexistente'), 404);
  assert.equal(await cover('/covers/book/..%2f..%2fx'), 404);
});

test('ao estourar o limite, para de chamar a Apple por um tempo', async () => {
  const urls = mockCatalogues({ ol: [olDoc('OL5W', 'Livro', 'Autora')], apple: failure(403) });
  await searchBooks('livro um');
  await searchBooks('livro dois');
  assert.equal(urls.filter((u) => u.includes('itunes')).length, 1);

  // Na pausa, a fila de capas falha na hora e o que está em cache continua valendo.
  const params = new URLSearchParams({ term: 'Guardado Autora', media: 'ebook', limit: '15', country: 'br' });
  db.prepare('INSERT INTO api_cache (key, value, expires_at) VALUES (?, ?, ?)')
    .run(`https://itunes.apple.com/search?${params}`, JSON.stringify({ results: [ebook(61, 'Guardado', 'Autora')] }), Date.now() + 60_000);
  const started = Date.now();
  const ask = (title) => fetchAppleCover({ id: title, title, authors: '["Autora"]' }, 'M', async () => true, () => {});
  assert.deepEqual(await Promise.all([ask('Novo'), ask('Guardado')]), [null, true]);
  assert.ok(Date.now() - started < 1000);
  assert.equal(urls.filter((u) => u.includes('itunes')).length, 1);
});
