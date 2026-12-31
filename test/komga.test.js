import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiCaller } from './api-caller.js';
import { freePort } from './free-port.js';

const dir = mkdtempSync(join(tmpdir(), 'orelha-komga-'));
process.env.ORELHA_DATA_DIR = dir;
process.env.ORELHA_NO_ENRICH = '1';
process.env.ORELHA_NO_QUOTES = '1';

const { db } = await import('../server/db.js');
const { createApp } = await import('../server/app.js');
const { startKomgaSync } = await import('../server/library/komga.js');

const URL_KOMGA = 'http://127.0.0.1:25600';
const KEY = 'chave-de-teste';
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2000, 7)]);
const YEAR = new Date().getFullYear();

let server;
let call;
let library = [];
let requests = [];
let respond = null;

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

// Mesmo formato do POST /api/v1/books/list do Komga 1.30.3.
async function komga(url, opts = {}) {
  requests.push({ url: String(url), ...opts });
  if (respond) return respond(url, opts);
  if (opts.headers['X-API-Key'] !== KEY) return json({}, 401);
  const u = new URL(url);
  if (u.pathname.endsWith('/thumbnail')) return new Response(JPEG);
  assert.equal(u.pathname, '/api/v1/books/list');
  assert.deepEqual(JSON.parse(opts.body), { condition: { readStatus: { operator: 'is', value: 'READ' } } });
  const page = Number(u.searchParams.get('page'));
  const size = Number(u.searchParams.get('size'));
  const content = library.slice(page * size, (page + 1) * size);
  return json({ content, last: (page + 1) * size >= library.length });
}

let nextId = 0;
// `position` é o lugar do arquivo na pasta, que o Komga usa como número quando não há ComicInfo.xml.
function read(seriesTitle, name, { position = 1, number = String(position), day = `${YEAR}-02-10`, ...rest } = {}) {
  const { metadata, ...book } = rest;
  return {
    id: `K${++nextId}`,
    seriesTitle,
    name,
    number: position,
    oneshot: false,
    media: { mediaProfile: 'PDF', pagesCount: 24 },
    metadata: { title: name, number, numberLock: false, authors: [], releaseDate: null, summary: '', ...metadata },
    readProgress: { page: 24, completed: true, readDate: `${day}T15:00:00Z` },
    ...book,
  };
}

const sync = async () => {
  const res = await call('POST', '/comics/komga/sync');
  assert.equal(res.status, 200, res.text);
  return res.json;
};
const installSaga = async () => (await call('POST', '/comics/guides/preset/hickman-secret-wars')).json;
const readItems = () => db.prepare(`SELECT series_name || ' ' || series_year || ' #' || issue_number AS ref, read_at
  FROM reading_guide_items WHERE read_at IS NOT NULL ORDER BY position`).all().map((r) => [r.ref, r.read_at]);
const itemId = (series, year, number) => db.prepare(`SELECT id FROM reading_guide_items
  WHERE series_name = ? AND series_year = ? AND issue_number = ?`).get(series, year, number).id;

before(async () => {
  const port = await freePort();
  server = createApp({ port, allowedDevices: {} }, { fetchImpl: komga });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  call = createApiCaller(`http://127.0.0.1:${port}/api`);
});

after(() => {
  server.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  library = [];
  requests = [];
  respond = null;
  db.exec(`DELETE FROM komga_reads; DELETE FROM reading_guide_items; DELETE FROM reading_guides;
    DELETE FROM logs; DELETE FROM shelf; DELETE FROM books; DELETE FROM settings;`);
  await call('PUT', '/settings', { comic_mode: true, komga_url: `${URL_KOMGA}/`, komga_api_key: KEY });
});

test('marca nos guias a edição do nome do arquivo, não a posição que o Komga devolve para PDFs', async () => {
  await installSaga();
  library = [
    read('Secret Wars (2015)', 'Guerras Secretas #0', { position: 1 }),
    read('Secret Wars (2015)', 'Guerras Secretas #2', { position: 3, number: '2' }),
    read('Novos Vingadores 👁️ 🌍', 'Novos Vingadores #06', { position: 3 }),
    read('Quarteto Fantástico 4️⃣', 'Quarteto Fantástico #570', { position: 1 }),
    read('Ultimate Comics: Thor (2010)', 'Ultimate Comics Thor 003 (2010) (Digital)', { position: 1 }),
    read('S.H.I.E.L.D. (2011)', 'SHIELD Infinity', { position: 1, number: '0' }),
    read('Avengers (2012)', 'Avengers 34.1', { position: 1, number: '34.1' }),
  ];
  const result = await sync();
  assert.equal(result.added, 7);
  assert.equal(result.pending_count, 0);
  const day = `${YEAR}-02-10`;
  assert.deepEqual(new Map(readItems()), new Map([
    ['Free Comic Book Day 2015: Secret Wars 2015 #0', day],
    ['Secret Wars 2015 #2', day],
    ['New Avengers 2013 #6', day],
    ['Fantastic Four 1998 #570', day],
    ['Ultimate Thor 2010 #3', day],
    ['S.H.I.E.L.D.: Infinity 2011 #1', day],
    ['Avengers 2012 #34.1', day],
  ]));
  const shelf = (await call('GET', '/comics/shelf?status=read')).json;
  assert.equal(shelf.length, 0, 'edições avulsas de guia não entram na estante de HQs');
  assert.equal((await call('GET', '/shelf?status=all')).json.length, 0, 'edições avulsas não entram na estante de livros');
  const diary = (await call('GET', '/diary')).json;
  assert.equal(diary.entries.length, 7, 'cada edição aparece uma vez no Diário');
  for (const entry of diary.entries) {
    assert.equal(entry.guide_id, undefined);
    assert.deepEqual(entry.guides.map((g) => g.title), ['Saga Guerras Secretas (Jonathan Hickman)']);
    assert.equal(entry.book.pages, 24);
    assert.deepEqual(entry.book.owned_formats, ['pdf']);
    assert.match(entry.book.cover, /^\/covers\/file\/ci-[0-9a-f]{16}\.jpg$/);
  }
  assert.equal((await call('GET', '/profile')).json.counts.pages, 7 * 24);
  assert.equal((await call('GET', '/profile')).json.counts.books, 0);
  assert.equal((await call('GET', '/comics/stats?year=all')).json.total_issues, 7);
  assert.equal((await call('GET', '/comics/stats?year=all')).json.pages, 7 * 24);
});

test('repetir a sincronização não duplica nem refaz o que o leitor desmarcou', async () => {
  const guide = await installSaga();
  library = [read('Secret Wars (2015)', 'Guerras Secretas #1'), read('Saga (2012)', 'Saga #5')];
  assert.equal((await sync()).added, 2);

  await call('PATCH', `/comics/guides/${guide.id}/items/${itemId('Secret Wars', 2015, '1')}`, { read: false });
  await call('DELETE', `/logs/${db.prepare('SELECT id FROM logs').get().id}`);
  // Reabrir a última página muda a data no Komga sem ser leitura nova.
  for (const b of library) b.readProgress.readDate = `${YEAR}-03-01T15:00:00Z`;
  assert.equal((await sync()).added, 0);
  assert.deepEqual(readItems(), []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM logs').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM books').get().n, 2);
});

test('edição fora dos guias vira HQ avulsa com capa e não mexe em livros nem na meta', async () => {
  await call('PUT', '/settings', { goal: 10 });
  library = [read('Saga (2012)', 'Saga #5', {
    media: { mediaProfile: 'DIVINA', pagesCount: 30 },
    metadata: { title: 'Capítulo Cinco', authors: [{ name: 'Brian K. Vaughan', role: 'writer' }, { name: 'Fiona Staples', role: 'penciller' }], releaseDate: '2012-07-11' },
  })];
  assert.equal((await sync()).added, 1);

  assert.equal((await call('GET', '/comics/shelf?status=all')).json.length, 0, 'edição avulsa não entra na estante de HQs');
  assert.equal((await call('GET', '/shelf')).json.length, 0);
  const profile = (await call('GET', '/profile')).json;
  assert.equal(profile.counts.books, 0);
  assert.equal(profile.counts.pages, 30);
  assert.equal(profile.goal.done, 0);
  const { entries } = (await call('GET', '/diary')).json;
  assert.deepEqual(entries.map((e) => [e.finished_on, e.format]), [[`${YEAR}-02-10`, 'ebook']]);
  const issueBook = entries[0].book;
  assert.equal(issueBook.title, 'Saga (2012) #5: Capítulo Cinco');
  assert.equal(issueBook.comic_format, 'issue');
  assert.deepEqual(issueBook.authors, ['Brian K. Vaughan', 'Fiona Staples']);
  assert.equal(issueBook.pages, 30);
  assert.deepEqual(issueBook.owned_formats, ['cbz']);
  assert.match(issueBook.cover, /^\/covers\/file\/ci-[0-9a-f]{16}\.jpg$/);
  assert.ok(existsSync(join(dir, 'covers', issueBook.cover.split('/').at(-1))));
});

test('edição que já estava em Quero ler é concluída e conta uma vez no Diário e nos Números', async () => {
  await installSaga();
  const wanted = (await call('POST', '/books', {
    title: 'Secret Wars (2015) #2', media_type: 'comic', comic_format: 'issue', series_name: 'Secret Wars', series_year: 2015, issue_number: '2', status: 'want',
  })).json;
  library = [read('Secret Wars (2015)', 'Guerras Secretas #2')];
  assert.equal((await sync()).added, 1);

  assert.equal((await call('GET', `/books/${wanted.id}`)).json.book.status, 'read');
  assert.equal((await call('GET', '/diary')).json.entries.length, 1);
  assert.equal((await call('GET', '/comics/stats?year=all')).json.total_issues, 1);
});

test('encadernado ligado ao item do guia não é dado como lido por causa de uma edição', async () => {
  const guide = await installSaga();
  const tpb = (await call('POST', '/books', { title: 'Secret Wars', media_type: 'comic', comic_format: 'tpb', status: 'want' })).json;
  await call('PATCH', `/comics/guides/${guide.id}/items/${itemId('Secret Wars', 2015, '1')}`, { book_id: tpb.id });
  library = [read('Secret Wars (2015)', 'Guerras Secretas #1')];
  await sync();
  assert.equal(readItems().length, 1);
  assert.equal((await call('GET', `/books/${tpb.id}`)).json.book.status, 'want');
});

test('guia adicionado depois recebe as leituras antigas, na data que o Orelha já tinha', async () => {
  library = [read('Secret Wars (2015)', 'Guerras Secretas #1')];
  await sync();
  library[0].readProgress.readDate = `${YEAR}-04-01T15:00:00Z`;
  await installSaga();
  assert.equal((await sync()).added, 1);
  assert.deepEqual(readItems(), [['Secret Wars 2015 #1', `${YEAR}-02-10`]]);
  assert.equal((await call('GET', '/diary')).json.entries.length, 1);
});

test('leitura marcada à mão no guia mantém a data ao completar estante, páginas e posse', async () => {
  const guide = await installSaga();
  await call('PATCH', `/comics/guides/${guide.id}/items/${itemId('Secret Wars', 2015, '1')}`, { read_at: `${YEAR}-01-05` });
  library = [read('Secret Wars (2015)', 'Guerras Secretas #1', { media: { mediaProfile: 'PDF', pagesCount: 44 } })];
  assert.equal((await sync()).added, 1);
  assert.equal((await sync()).added, 0);
  assert.deepEqual(readItems(), [['Secret Wars 2015 #1', `${YEAR}-01-05`]]);
  const diary = (await call('GET', '/diary')).json;
  assert.equal(diary.entries.length, 1);
  assert.equal(diary.entries[0].finished_on, `${YEAR}-01-05`);
  assert.equal(diary.entries[0].book.pages, 44);
  assert.deepEqual(diary.entries[0].book.owned_formats, ['pdf']);
});

test('sincronização completa edições de guia já marcadas antes e preenche páginas/posse sem sobrescrever capa nem desfazer edições manuais', async () => {
  const guide = await installSaga();
  const id0 = itemId('Free Comic Book Day 2015: Secret Wars', 2015, '0');
  const id2 = itemId('Secret Wars', 2015, '2');

  // Cenário legado: #0 marcada só no guia (sem book_id) e #2 já na estante sem páginas nem posse.
  db.prepare('UPDATE reading_guide_items SET read_at = ? WHERE id = ?').run(`${YEAR}-12-26`, id0);
  db.prepare('INSERT INTO komga_reads (komga_book_id, target) VALUES (?, ?)').run('K_OLD_0', `item:${id0}`);

  const existing2 = (await call('POST', '/books', {
    title: 'Secret Wars (2015) #2: Doom Messiah',
    media_type: 'comic',
    comic_format: 'issue',
    publisher: 'Marvel',
    series_name: 'Secret Wars',
    series_year: 2015,
    issue_number: '2',
    status: 'want',
  })).json;
  db.prepare('UPDATE books SET cover_file = ? WHERE id = ?').run('capa-existente.jpg', existing2.id);
  await call('PATCH', `/comics/guides/${guide.id}/items/${id2}`, { book_id: existing2.id, read_at: `${YEAR}-12-26` });
  db.prepare('INSERT INTO komga_reads (komga_book_id, target) VALUES (?, ?), (?, ?)').run('K_OLD_2', `item:${id2}`, 'K_OLD_2', `book:${existing2.id}`);

  library = [
    read('Secret Wars (2015)', 'Guerras Secretas #0', { id: 'K_OLD_0', media: { mediaProfile: 'PDF', pagesCount: 16 }, day: `${YEAR}-12-27` }),
    read('Secret Wars (2015)', 'Guerras Secretas #2', { id: 'K_OLD_2', media: { mediaProfile: 'DIVINA', pagesCount: 38 }, day: `${YEAR}-12-27` }),
  ];

  assert.equal((await sync()).added, 2);
  assert.equal((await call('GET', '/comics/shelf?status=all')).json.length, 0, 'edições avulsas não entram na estante de HQs');

  const diary = (await call('GET', '/diary')).json;
  assert.equal(diary.entries.length, 2);
  assert.ok(diary.entries.every((e) => e.finished_on === `${YEAR}-12-26`));
  assert.ok(diary.entries.every((e) => e.guides?.[0]?.title === guide.title));

  const book0 = diary.entries.map((e) => e.book).find((b) => b.issue_number === '0');
  assert.equal(book0.pages, 16);
  assert.deepEqual(book0.owned_formats, ['pdf']);
  assert.match(book0.cover, /^\/covers\/file\/ci-[0-9a-f]{16}\.jpg$/);

  const book2 = (await call('GET', `/books/${existing2.id}`)).json.book;
  assert.equal(book2.pages, 38);
  assert.deepEqual(book2.owned_formats, ['cbz']);
  assert.equal(book2.cover, '/covers/file/capa-existente.jpg', 'capa já salva não é trocada');

  assert.equal((await call('GET', '/profile')).json.counts.pages, 54);

  // Desmarcar PDF ou alterar páginas depois não é desfeito na próxima rodada.
  assert.equal((await call('PUT', `/books/${book0.id}/shelf`, { owned_formats: [] })).status, 200);
  assert.equal((await call('PATCH', `/books/${book2.id}`, { pages: 40 })).status, 200);
  assert.equal((await sync()).added, 0);
  assert.deepEqual((await call('GET', `/books/${book0.id}`)).json.book.owned_formats, []);
  assert.equal((await call('GET', `/books/${book2.id}`)).json.book.pages, 40);
});

test('sem número, ou com nome que serve a duas séries, fica pendente em vez de marcar a errada', async () => {
  await installSaga();
  await call('POST', '/comics/guides/preset/doctor-doom-essentials');
  library = [
    read('Quarteto Fantástico', 'Quarteto Fantástico #570'),
    read('Infinity (2013)', 'Infinity Prólogo', { position: 2 }),
    read('Secret Wars (1984)', 'Secret Wars #1'),
  ];
  const result = await sync();
  assert.deepEqual(result.pending.map((p) => p.reason), ['year', 'number']);
  assert.deepEqual(readItems(), [], 'a série de 1984 não marca a de 2015');
  assert.equal(db.prepare('SELECT series_year FROM books').get().series_year, 1984);

  // Corrigir o título da série no Komga resolve na rodada seguinte.
  library[0].seriesTitle = 'Fantastic Four (1998)';
  assert.equal((await sync()).added, 1);
  assert.deepEqual(readItems().map(([ref]) => ref), ['Fantastic Four 1998 #570']);
});

test('anual na pasta da série mensal não marca a edição mensal de mesmo número', async () => {
  await installSaga();
  library = [
    read('Novos Vingadores (2013)', 'Novos Vingadores Anual #01', { position: 34 }),
    read('Vingadores (2012)', 'Vingadores - Anual #01', { position: 45 }),
  ];
  assert.equal((await sync()).added, 2);
  assert.deepEqual(readItems().map(([ref]) => ref), ['New Avengers Annual 2014 #1']);
  assert.deepEqual(
    db.prepare('SELECT title FROM books ORDER BY title').all().map((r) => r.title),
    ['New Avengers Annual (2014) #1', 'Vingadores Anual #1'],
  );

  db.exec('DELETE FROM komga_reads');
  library = [read('New Avengers Annual (2014)', 'New Avengers Annual #1')];
  assert.equal((await sync()).added, 0, 'pasta própria casa com o mesmo item');
});

test('nomes das pastas do Quarteto em português casam com as três séries', async () => {
  await installSaga();
  library = [
    read('Quarteto Fantástico (1998)', 'Quarteto Fantástico - #600', { position: 20 }),
    read('Fundação Futuro (2011)'.normalize('NFD'), 'Fundação Futuro #01'),
    read('Reinado Sombrio - Quarteto Fantástico (2009)', 'Reinado Sombrio - Quarteto Fantástico #05', { position: 5 }),
  ];
  assert.equal((await sync()).added, 3);
  assert.deepEqual(readItems().map(([ref]) => ref).sort(), ['Dark Reign: Fantastic Four 2009 #5', 'FF 2011 #1', 'Fantastic Four 1998 #600']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM books').get().n, 3);
});

test('número travado no Komga vale mais que o nome do arquivo; EPUB fica de fora', async () => {
  await installSaga();
  library = [
    read('Infinity (2013)', 'Infinito #1', { number: '4', metadata: { numberLock: true } }),
    read('Romance', 'Romance #1', { media: { mediaProfile: 'EPUB', pagesCount: 300 } }),
  ];
  await sync();
  assert.deepEqual(readItems().map(([ref]) => ref), ['Infinity 2013 #4']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM books').get().n, 1);
});

test('avulsa convertida em encadernado não quebra a sincronização num banco sem histórico', async () => {
  library = [read('Saga (2012)', 'Saga #5')];
  await sync();
  await call('PATCH', `/books/${db.prepare('SELECT id FROM books').get().id}`, { comic_format: 'tpb' });
  db.exec('DELETE FROM komga_reads');
  assert.equal((await sync()).added, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM logs').get().n, 1);
});

test('percorre todas as páginas da resposta', async () => {
  library = Array.from({ length: 501 }, (_, i) => read('Tex', `Tex #${i + 1}`));
  assert.equal((await sync()).added, 501);
});

test('chave não sai na API nem no backup, e trocar o endereço a descarta', async () => {
  const profile = await call('GET', '/profile');
  assert.equal(profile.json.komga.configured, true);
  assert.equal(profile.json.komga.url, URL_KOMGA);
  library = [read('Saga (2012)', 'Saga #5')];
  await sync();
  for (const path of ['/profile', '/home', '/export.json']) {
    const { text } = await call('GET', path);
    assert.ok(!text.includes(KEY), path);
  }
  assert.equal((await call('GET', '/export.json')).json.settings?.komga_url, undefined);
  assert.ok(requests.every((r) => r.redirect === 'error' && r.url.startsWith(URL_KOMGA)));

  await call('PUT', '/settings', { komga_url: 'https://outro.example.com' });
  assert.equal((await call('GET', '/profile')).json.komga.configured, false);
  assert.equal((await call('POST', '/comics/komga/sync')).status, 409);

  for (const bad of ['ftp://x', 'nada', 'http://u:p@host']) {
    assert.equal((await call('PUT', '/settings', { komga_url: bad })).status, 400, bad);
  }
  assert.equal((await call('PUT', '/settings', { komga_api_key: 'com espaço' })).status, 400);
});

test('falhas do Komga viram mensagem no status sem alterar nada', async (t) => {
  t.mock.method(console, 'error', () => {});
  await installSaga();
  const cases = [
    [() => json({}, 401), /recusou a chave/],
    [() => json({}, 500), /erro 500/],
    [() => new Response('<html>'), /Resposta inesperada/],
    [() => Promise.reject(new Error(`segredo ${KEY}`)), /Não consegui falar/],
  ];
  for (const [fn, message] of cases) {
    respond = fn;
    const res = await call('POST', '/comics/komga/sync');
    assert.equal(res.status, 502);
    assert.match(res.json.error, message);
    const { last_sync: last } = (await call('GET', '/profile')).json.komga;
    assert.equal(last.ok, false);
    assert.match(last.error, message);
  }
  assert.deepEqual(readItems(), []);
});

// Servidor de eventos do Komga: guarda as conexões abertas para o teste emitir avisos ou derrubá-las.
function eventServer() {
  const streams = [];
  const fetchImpl = async (url, opts) => {
    if (!String(url).endsWith('/sse/v1/events')) return komga(url, opts);
    let controller;
    const body = new ReadableStream({ start(c) { controller = c; } });
    opts.signal.addEventListener('abort', () => { try { controller.error(new Error('abortada')); } catch { /* já fechada */ } });
    const send = (text) => controller.enqueue(new TextEncoder().encode(text));
    streams.push({ opts, send, close: () => controller.close() });
    return new Response(body);
  };
  return { streams, fetchImpl };
}
const until = async (check) => {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail('tempo esgotado');
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('sincroniza ao conectar e depois só quando o Komga avisa, juntando avisos seguidos', async (t) => {
  await installSaga();
  library = [read('Secret Wars (2015)', 'Guerras Secretas #1')];
  const { streams, fetchImpl } = eventServer();
  t.after(startKomgaSync({ fetchImpl, settleMs: 30 }));
  await until(() => readItems().length === 1);
  assert.equal(streams[0].opts.headers['X-API-Key'], KEY);

  library.push(read('Secret Wars (2015)', 'Guerras Secretas #2'));
  streams[0].send(':heartbeat\n\nevent:TaskQueueStatus\ndata:{"count":0}\n\n');
  await wait(80);
  const listCalls = () => requests.filter((r) => r.url.includes('/api/v1/books/list')).length;
  assert.equal(listCalls(), 1, 'sinal de vida não dispara conferência');

  streams[0].send('event:ReadProg');
  streams[0].send('ressChanged\ndata:{"bookId":"K1"}\n\n');
  for (let i = 0; i < 4; i++) streams[0].send('event:ReadProgressChanged\ndata:{}\n\n');
  await until(() => readItems().length === 2);
  await wait(80);
  assert.equal(listCalls(), 2);
});

test('reconecta e recupera o que terminou enquanto a conexão estava caída ou muda', async (t) => {
  await installSaga();
  const { streams, fetchImpl } = eventServer();
  t.after(startKomgaSync({ fetchImpl, retryMs: 5, idleMs: 150 }));
  await until(() => requests.length === 1);
  library = [read('Secret Wars (2015)', 'Guerras Secretas #1')];
  streams[0].close();
  await until(() => readItems().length === 1);

  library.push(read('Secret Wars (2015)', 'Guerras Secretas #2'));
  await until(() => readItems().length === 2);
  assert.ok(streams.length >= 3, 'conexão sem sinal de vida é refeita');
});

test('a conferência inicial não espera o Komga responder à conexão de eventos', async (t) => {
  await installSaga();
  library = [read('Secret Wars (2015)', 'Guerras Secretas #1')];
  const fetchImpl = (url, opts) => (String(url).endsWith('/events')
    ? new Promise((_, reject) => { opts.signal.addEventListener('abort', () => reject(new Error('abortada'))); })
    : komga(url, opts));
  t.after(startKomgaSync({ fetchImpl }));
  await until(() => readItems().length === 1);
});

test('sem eventos, continua conferindo pela API', async (t) => {
  await installSaga();
  const fetchImpl = async (url, opts) => (String(url).endsWith('/events') ? new Response(null, { status: 404 }) : komga(url, opts));
  t.after(startKomgaSync({ fetchImpl, retryMs: 5 }));
  await until(() => requests.length >= 1);
  library = [read('Secret Wars (2015)', 'Guerras Secretas #1')];
  await until(() => readItems().length === 1);
});

test('segue Ajustes na hora: parado sem modo quadrinhos, conecta ao ligar e solta ao desligar', async (t) => {
  await call('PUT', '/settings', { comic_mode: false });
  const { streams, fetchImpl } = eventServer();
  t.after(startKomgaSync({ fetchImpl }));
  await wait(40);
  assert.equal(streams.length + requests.length, 0);

  await call('PUT', '/settings', { comic_mode: true });
  await until(() => streams.length === 1 && requests.length === 1);
  await call('PUT', '/settings', { komga_url: null, komga_api_key: null });
  await until(() => streams[0].opts.signal.aborted);
  await wait(40);
  assert.equal(streams.length, 1);
});
