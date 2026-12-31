import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiCaller } from './api-caller.js';
import { freePort } from './free-port.js';
import { DatabaseSync } from 'node:sqlite';

const dataDir = mkdtempSync(join(tmpdir(), 'orelha-hardening-'));
process.env.ORELHA_DATA_DIR = dataDir;
process.env.ORELHA_NO_ENRICH = '1';
process.env.ORELHA_NO_QUOTES = '1';

const { createApp } = await import('../server/app.js');
const { COVERS_DIR, db, transaction } = await import('../server/db.js');
const { clearDemoData, pruneExpiredApiCache } = await import('../server/library.js');
const { applyDemoSeed } = await import('../scripts/seed-demo.js');
const { importHomeCatalogue } = await import('../scripts/import-home-catalogue.js');

const HOST = 'mac.example.ts.net';
const MAC = '100.64.0.10';
let server, base, port, call;
let mockCoverFetch = null;

before(async () => {
  port = await freePort();
  server = createApp(
    { port, publicPort: 8443, tailnetHost: HOST, allowedDevices: { mac: [MAC] } },
    {
      fetchImpl: (...args) => {
        if (mockCoverFetch) return mockCoverFetch(...args);
        return Promise.reject(new Error('network disabled in tests'));
      },
    },
  );
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${port}`;
  call = createApiCaller(`${base}/api`);
});

after(() => {
  server.close();
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

function rawHttp({ method = 'GET', path, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

const newBook = async (title = 'Livro Teste', extra = {}) =>
  (await call('POST', '/books', { title, authors: 'Autora Teste', pages: 200, ...extra })).json;

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(1200, 1),
]);

// ---- 1. Integridade de mutações em server/library.js e server/app.js ----

test('PATCH /api/logs/:id faz merge parcial sem zerar campos omitidos e valida datas combinadas', async () => {
  const book = await newBook('Merge Log');
  const created = (await call('POST', `/books/${book.id}/logs`, {
    started_on: '2026-04-01',
    finished_on: '2026-04-10',
    rating: 8,
    review: 'Resenha original importante',
    spoilers: true,
    reread: true,
    format: 'paper',
  })).json;

  // PATCH apenas com rating preserva todos os outros campos.
  const partial = await call('PATCH', `/logs/${created.id}`, { rating: 10 });
  assert.equal(partial.status, 200);
  assert.equal(partial.json.rating, 10);
  assert.equal(partial.json.started_on, '2026-04-01');
  assert.equal(partial.json.finished_on, '2026-04-10');
  assert.equal(partial.json.review, 'Resenha original importante');
  assert.equal(partial.json.spoilers, true);
  assert.equal(partial.json.reread, true);
  assert.equal(partial.json.format, 'paper');

  // PATCH alterando finished_on para antes do started_on existente é rejeitado com 400.
  const badDate = await call('PATCH', `/logs/${created.id}`, { finished_on: '2026-03-20' });
  assert.equal(badDate.status, 400);

  // PATCH explícito com review: null limpa o campo.
  const cleared = await call('PATCH', `/logs/${created.id}`, { review: null, spoilers: false });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.review, null);
  assert.equal(cleared.json.spoilers, false);
  assert.equal(cleared.json.rating, 10);
});

test('createLog valida started_on <= finished_on após aplicar fallback de book.started_on', async () => {
  const book = await newBook('Fallback Started');
  await call('PUT', `/books/${book.id}/shelf`, { status: 'reading', started_on: '2026-06-15' });

  const invalid = await call('POST', `/books/${book.id}/logs`, { finished_on: '2026-06-01', rating: 7 });
  assert.equal(invalid.status, 400);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM logs WHERE book_id = ?').get(book.id).n, 0);

  const valid = await call('POST', `/books/${book.id}/logs`, { finished_on: '2026-06-20', rating: 7 });
  assert.equal(valid.status, 200);
  assert.equal(valid.json.started_on, '2026-06-15');
});

test('createManualBook grava evento em drops quando status=dropped e preserva array de autores', async () => {
  const created = await call('POST', '/books', {
    title: 'Abandonado no Cadastro',
    authors: ['Silva, Ana', 'Costa, Bruno'],
    status: 'dropped',
    dropped_on: '2026-05-03',
  });
  assert.equal(created.status, 200);
  assert.deepEqual(created.json.authors, ['Silva, Ana', 'Costa, Bruno']);
  assert.equal(created.json.status, 'dropped');

  const dropRow = db.prepare('SELECT dropped_on, created_at FROM drops WHERE book_id = ?').get(created.json.id);
  assert.ok(dropRow);
  assert.equal(dropRow.dropped_on, '2026-05-03');
  assert.ok(dropRow.created_at);
});

test('asInt rejeita valores inválidos com 400 sem limpar campos existentes, mas aceita null explícito', async () => {
  assert.equal((await call('POST', '/books', { title: 'Páginas Ruins', pages: 'abc' })).status, 400);
  assert.equal((await call('POST', '/books', { title: 'Páginas Zero', pages: 0 })).status, 400);
  assert.equal((await call('POST', '/books', { title: 'Páginas Negativas', pages: -5 })).status, 400);
  assert.equal((await call('POST', '/books', { title: 'Ano Decimal', year: 2024.5 })).status, 400);
  assert.equal((await call('POST', '/books', { title: 'Ano Zero', year: 0 })).status, 400);
  assert.equal((await call('POST', '/books', { title: 'Ano Absurdo', year: 99999 })).status, 400);
  assert.equal((await call('POST', '/books', { title: 'HQ Ano Absurdo', media_type: 'comic', series_year: 99999 })).status, 400);

  const nextYear = new Date().getFullYear() + 1;
  const book = await newBook('Inteiros Válidos', { pages: 320, year: nextYear });
  assert.equal((await call('PATCH', `/books/${book.id}`, { pages: 'nao-numero' })).status, 400);
  assert.equal((await call('PATCH', `/books/${book.id}`, { year: -10 })).status, 400);
  assert.equal((await call('PATCH', `/books/${book.id}`, { year: 99999 })).status, 400);
  assert.equal((await call('PATCH', `/books/${book.id}`, { series_year: 99999 })).status, 400);
  assert.equal((await call('PATCH', `/books/${book.id}`, { pages: 0 })).status, 400);
  assert.equal((await call('POST', `/books/${book.id}/quotes`, { text: 'Trecho', page: 'xyz' })).status, 400);
  assert.equal((await call('POST', `/books/${book.id}/quotes`, { text: 'Trecho', page: -1 })).status, 400);

  // Os valores anteriores permaneceram intactos.
  const intact = (await call('GET', `/books/${book.id}`)).json.book;
  assert.equal(intact.pages, 320);
  assert.equal(intact.year, nextYear);

  // Null explícito continua limpando o campo.
  const cleared = await call('PATCH', `/books/${book.id}`, { pages: null, year: null });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.pages, null);
  assert.equal(cleared.json.year, null);
});

test('PUT /api/settings é atômico: erro em campo posterior não grava name/goal parcialmente', async () => {
  await call('PUT', '/settings', { name: 'Antes', goal: 12, minutes_per_page: 2, daily_minutes: 30 });
  const bad = await call('PUT', '/settings', { name: 'Depois', goal: 50, daily_minutes: 9999 });
  assert.equal(bad.status, 400);

  const prof = (await call('GET', '/profile')).json;
  assert.equal(prof.name, 'Antes');
  assert.equal(prof.goal.target, 12);
  assert.equal(prof.reading_pace.daily_minutes, 30);
});

test('PUT /api/books/:id/shelf detecta conflito 409 em expected.owned_formats e normaliza ordem dos formatos', async () => {
  const book = await newBook('Conflito Posse');
  await call('PUT', `/books/${book.id}/shelf`, { status: 'want', owned_formats: ['physical', 'ebook'] });

  // Ordem diferente dos mesmos formatos não gera falso conflito.
  const sameOrderless = await call('PUT', `/books/${book.id}/shelf`, {
    owned_formats: ['physical', 'ebook', 'audio'],
    expected: { status: 'want', current_page: null, owned_formats: ['ebook', 'physical'] },
  });
  assert.equal(sameOrderless.status, 200);
  assert.deepEqual(sameOrderless.json.owned_formats, ['physical', 'ebook', 'audio']);

  // Divergência real em owned_formats devolve 409 com estado atual do servidor.
  const conflict = await call('PUT', `/books/${book.id}/shelf`, {
    owned_formats: ['physical'],
    expected: { status: 'want', current_page: null, owned_formats: ['physical', 'ebook'] },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.code, 'conflict');
  assert.deepEqual(conflict.json.current.owned_formats, ['physical', 'ebook', 'audio']);
});

// ---- 2. Robustez HTTP, capas e proteção CSRF ----

test('readBody responde JSON 413 corretamente sem abortar o socket (com e sem Content-Length)', async () => {
  const big = JSON.stringify({ title: 'x'.repeat(1_100_000) });
  const withLen = await rawHttp({
    method: 'POST',
    path: '/api/books',
    headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(big) },
    body: big,
  });
  assert.equal(withLen.status, 413);
  assert.match(JSON.parse(withLen.body.toString('utf8')).error, /grande demais/i);

  const chunked = await rawHttp({
    method: 'POST',
    path: '/api/books',
    headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
    body: `${Buffer.byteLength(big).toString(16)}\r\n${big}\r\n0\r\n\r\n`,
  });
  assert.equal(chunked.status, 413);
  assert.match(JSON.parse(chunked.body.toString('utf8')).error, /grande demais/i);
});

test('serveCover suporta HEAD sem corpo, rejeita métodos inválidos com 405, trata upstream 502 e remove capa antiga no upload', async () => {
  const book = await newBook('Capas Robustas');
  const up1 = await fetch(`${base}/api/books/${book.id}/cover`, { method: 'POST', body: PNG_BYTES });
  assert.equal(up1.status, 200);
  const firstCover = (await up1.json()).cover;
  const firstFile = join(COVERS_DIR, firstCover.split('/').pop());
  assert.ok(existsSync(firstFile));

  // HEAD retorna headers corretos com corpo vazio.
  const headRes = await rawHttp({ method: 'HEAD', path: firstCover, headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers['content-type'], 'image/png');
  assert.equal(Number(headRes.headers['content-length']), PNG_BYTES.length);
  assert.equal(headRes.body.length, 0);

  // POST/DELETE em /covers/ devolve 405.
  const methodNotAllowed = await rawHttp({ method: 'DELETE', path: firstCover, headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(methodNotAllowed.status, 405);

  // Substituir capa remove o arquivo up-* anterior (sem vazar órfãos).
  const up2 = await fetch(`${base}/api/books/${book.id}/cover`, { method: 'POST', body: PNG_BYTES });
  assert.equal(up2.status, 200);
  const secondCover = (await up2.json()).cover;
  const secondFile = join(COVERS_DIR, secondCover.split('/').pop());
  assert.notEqual(secondCover, firstCover);
  assert.ok(existsSync(secondFile));
  assert.equal(existsSync(firstFile), false);

  // Erro de rede no download upstream de capa retorna 502 (não 500).
  mockCoverFetch = async () => { throw new Error('ECONNREFUSED'); };
  try {
    const netFail = await fetch(`${base}/covers/id/987654321`);
    assert.equal(netFail.status, 502);
  } finally {
    mockCoverFetch = null;
  }
});

test('decodeURIComponent malformado na API e null byte em estáticos retornam 400', async () => {
  const badApi = await rawHttp({ method: 'GET', path: '/api/books/%E0%A4%A', headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(badApi.status, 400);
  assert.match(JSON.parse(badApi.body.toString('utf8')).error, /URL inválida/i);

  const badStatic = await rawHttp({ method: 'GET', path: '/foo%00.js', headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(badStatic.status, 400);
});

test('proteção CSRF: rejeita Sec-Fetch-Site cross-site, Origin com downgrade HTTP na tailnet e Content-Type não-JSON', async () => {
  const crossSite = await call('POST', '/books', { title: 'CSRF' }, { 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(crossSite.status, 403);

  const sameSite = await call('POST', '/books', { title: 'CSRF' }, { 'Sec-Fetch-Site': 'same-site' });
  assert.equal(sameSite.status, 403);

  const downgradeOrigin = await call('POST', '/books', { title: 'CSRF' }, { Origin: `http://${HOST}:8443` });
  assert.equal(downgradeOrigin.status, 403);

  const sameOriginOk = await call('POST', '/books', { title: 'OK Same Origin' }, {
    'Sec-Fetch-Site': 'same-origin',
    Origin: `https://${HOST}:8443`,
  });
  assert.equal(sameOriginOk.status, 200);

  // POST JSON com Content-Type: text/plain (simulando form cross-site) é rejeitado com 415.
  const formPost = await rawHttp({
    method: 'POST',
    path: '/api/books',
    headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'text/plain' },
    body: JSON.stringify({ title: 'Via Form' }),
  });
  assert.equal(formPost.status, 415);

  // POST sem corpo e sem Content-Type (como /api/demo/clear no frontend) continua aceito.
  const emptyPost = await rawHttp({
    method: 'POST',
    path: '/api/demo/clear',
    headers: { Host: `127.0.0.1:${port}` },
  });
  assert.equal(emptyPost.status, 200);
});

// ---- 3. SQLite: busy_timeout, user_version, índices, transaction aninhada e expurgo de api_cache ----

test('SQLite configura busy_timeout, user_version, novos índices, transaction aninhada e poda de api_cache', () => {
  const timeout = db.prepare('PRAGMA busy_timeout').get().timeout;
  assert.equal(timeout, 5000);
  const userVersion = db.prepare('PRAGMA user_version').get().user_version;
  assert.ok(userVersion >= 1);

  const indexes = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name));
  for (const idx of ['quotes_book', 'list_items_book', 'shelf_status', 'sync_ops_created', 'api_cache_expires']) {
    assert.ok(indexes.has(idx), `índice esperado ausente: ${idx}`);
  }

  // Transação aninhada usa SAVEPOINT e rollback interno não corrompe transação externa.
  const res = transaction(() => {
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('tx_outer', '1');
    assert.throws(() => transaction(() => {
      db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('tx_inner', '1');
      throw new Error('erro interno');
    }), /erro interno/);
    return 'ok';
  });
  assert.equal(res, 'ok');
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'tx_outer'").get()?.value, '1');
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'tx_inner'").get(), undefined);

  // Expurgo de api_cache remove vencidos comuns e Wikiquote muito antigo, mas mantém fallback recente do Wikiquote.
  const now = Date.now();
  db.prepare('INSERT OR REPLACE INTO api_cache (key, value, expires_at) VALUES (?, ?, ?)').run('ol:old', '{}', now - 1000);
  db.prepare('INSERT OR REPLACE INTO api_cache (key, value, expires_at) VALUES (?, ?, ?)').run('ol:fresh', '{}', now + 60_000);
  db.prepare('INSERT OR REPLACE INTO api_cache (key, value, expires_at) VALUES (?, ?, ?)').run('wikiquote:page:v1:recente', '{}', now - 5 * 86_400_000);
  db.prepare('INSERT OR REPLACE INTO api_cache (key, value, expires_at) VALUES (?, ?, ?)').run('wikiquote:page:v1:antigo', '{}', now - 45 * 86_400_000);
  const removed = pruneExpiredApiCache(now);
  assert.ok(removed >= 2);
  assert.equal(db.prepare("SELECT 1 FROM api_cache WHERE key = 'ol:old'").get(), undefined);
  assert.ok(db.prepare("SELECT 1 FROM api_cache WHERE key = 'ol:fresh'").get());
  assert.ok(db.prepare("SELECT 1 FROM api_cache WHERE key = 'wikiquote:page:v1:recente'").get());
  assert.equal(db.prepare("SELECT 1 FROM api_cache WHERE key = 'wikiquote:page:v1:antigo'").get(), undefined);
});

// ---- 4. Proteção de dados pessoais em seed-demo.js e import-home-catalogue.js ----

test('seed-demo preserva shelf e favorites pessoais existentes e clearDemoData não os apaga', async () => {
  const mine = await newBook('Meu Clássico Pessoal', { pages: 400 });
  const demoOnly = await newBook('Só Demo', { pages: 150 });
  await call('PUT', `/books/${mine.id}/shelf`, { status: 'reading', owned_formats: ['physical'] });
  await call('POST', `/books/${mine.id}/progress`, { page: 77, on_day: '2026-05-01' });
  db.prepare('INSERT INTO favorites (slot, book_id, demo) VALUES (?, ?, 0)').run(1, mine.id);

  applyDemoSeed({
    read: [{ id: mine.id, rating: 5, date: '2026-01-01', liked: false, review: 'demo', reread: false, format: 'paper' }],
    want: [demoOnly.id],
    favorites: [demoOnly.id, mine.id],
  });

  const shelfMine = db.prepare('SELECT status, current_page, demo FROM shelf WHERE book_id = ?').get(mine.id);
  assert.equal(shelfMine.status, 'reading');
  assert.equal(shelfMine.current_page, 77);
  assert.equal(shelfMine.demo, 0);

  // Slot 1 permanece com o livro pessoal; demoOnly não ocupa slot 1 nem duplica mine no slot 2.
  const fav1 = db.prepare('SELECT book_id, demo FROM favorites WHERE slot = 1').get();
  assert.equal(fav1.book_id, mine.id);
  assert.equal(fav1.demo, 0);

  clearDemoData();
  const afterMine = (await call('GET', `/books/${mine.id}`)).json;
  assert.equal(afterMine.book.status, 'reading');
  assert.equal(afterMine.book.current_page, 77);
  assert.equal(db.prepare('SELECT slot FROM favorites WHERE book_id = ?').get(mine.id)?.slot, 1);
  assert.equal((await call('GET', `/books/${demoOnly.id}`)).json.book.status, null);
});

test('import-home-catalogue protege livros pessoais (inclusive com logs ou empréstimos) contra sobrescrita de metadados', () => {
  db.exec(`INSERT INTO books (id, title, authors, subjects, source, user_edited) VALUES
    ('cat_pers', 'Dom Casmurro', '["Machado de Assis"]', '["Literatura brasileira","Realismo"]', 'openlibrary', 1),
    ('cat_loan', 'Memórias Póstumas', '["Machado de Assis"]', '["Clássico","Humor"]', 'openlibrary', 0);
    INSERT INTO shelf (book_id, status, liked, owned_formats, demo) VALUES
      ('cat_pers', 'read', 1, '["ebook"]', 0),
      ('cat_loan', 'want', 1, '["physical","ebook"]', 1);
    INSERT INTO loans (book_id, borrower, lent_on, demo) VALUES ('cat_loan', 'Joana', '2026-04-01', 0);`);

  importHomeCatalogue({
    books: [
      { row: 1, title: 'Dom Casmurro', authors: ['Machado de Assis'], genre: 'Planilha', read: false, filed: true },
      { row: 2, title: 'Memórias Póstumas', authors: ['Machado de Assis'], genre: 'Planilha', read: true, filed: false },
    ],
  });

  const b1 = db.prepare("SELECT subjects, source FROM books WHERE id = 'cat_pers'").get();
  assert.equal(b1.source, 'openlibrary');
  assert.equal(b1.subjects, '["Literatura brasileira","Realismo"]');
  const s1 = db.prepare("SELECT status, liked, owned_formats FROM shelf WHERE book_id = 'cat_pers'").get();
  assert.equal(s1.status, 'read');
  assert.equal(s1.liked, 1);
  assert.deepEqual(JSON.parse(s1.owned_formats), ['physical', 'ebook']);

  // Livro com empréstimo real em shelf.demo=1 é reconhecido como pessoal: mantém metadados, status e empréstimo.
  const b2 = db.prepare("SELECT subjects, source FROM books WHERE id = 'cat_loan'").get();
  assert.equal(b2.source, 'openlibrary');
  assert.equal(b2.subjects, '["Clássico","Humor"]');
  const s2 = db.prepare("SELECT status, liked, owned_formats, demo FROM shelf WHERE book_id = 'cat_loan'").get();
  assert.equal(s2.status, 'want');
  assert.equal(s2.liked, 1);
  assert.equal(s2.demo, 0);
  assert.deepEqual(JSON.parse(s2.owned_formats), ['physical', 'ebook']);
});

// ---- 5. Scripts operacionais: scripts/backup.js ----

test('scripts/backup.js: cria backup íntegro com capas up-*, recupera trava vazia/morta, valida MANTER, rotaciona e espera trava ativa', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orelha-backup-test-'));
  const srcData = join(root, 'data');
  const backupDir = join(root, 'backups');
  const scriptPath = join(import.meta.dirname, '..', 'scripts', 'backup.js');
  mkdirSync(join(srcData, 'covers'), { recursive: true });
  mkdirSync(backupDir, { recursive: true });

  const srcDb = new DatabaseSync(join(srcData, 'orelha.sqlite'));
  srcDb.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE books (id TEXT PRIMARY KEY, title TEXT NOT NULL);
    INSERT INTO books (id, title) VALUES ('b1', 'Livro Backup');`);
  srcDb.close();

  writeFileSync(join(srcData, 'covers', 'up-11111111-1111-1111-1111-111111111111.png'), PNG_BYTES);
  writeFileSync(join(srcData, 'covers', 'id-12345-M.jpg'), PNG_BYTES);

  const runBackup = (extraEnv = {}) => execFileSync(process.execPath, [scriptPath, backupDir], {
    env: { ...process.env, ORELHA_DATA_DIR: srcData, ORELHA_BACKUP_REMOTO: '', ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    // 1) ORELHA_BACKUP_MANTER inválido falha com exit != 0.
    for (const bad of ['0', '-2', 'abc', '1.5']) {
      assert.throws(() => runBackup({ ORELHA_BACKUP_MANTER: bad }));
    }

    // 2) Trava vazia (0 bytes) é recuperada automaticamente.
    writeFileSync(join(backupDir, '.trava'), '');
    const out1 = runBackup({ ORELHA_BACKUP_MANTER: '2' });
    assert.match(out1, /1 livros no banco, 1 capas enviadas/);
    assert.equal(existsSync(join(backupDir, '.trava')), false);

    const snaps1 = readdirSync(backupDir).filter((n) => /^orelha-\d{8}-\d{6}$/.test(n));
    assert.equal(snaps1.length, 1);
    const snap1Path = join(backupDir, snaps1[0]);
    assert.ok(existsSync(join(snap1Path, 'covers', 'up-11111111-1111-1111-1111-111111111111.png')));
    assert.equal(existsSync(join(snap1Path, 'covers', 'id-12345-M.jpg')), false);

    const checkDb = new DatabaseSync(join(snap1Path, 'orelha.sqlite'), { readOnly: true });
    assert.equal(Object.values(checkDb.prepare('PRAGMA integrity_check').get())[0], 'ok');
    assert.equal(checkDb.prepare('SELECT title FROM books WHERE id = ?').get('b1').title, 'Livro Backup');
    checkDb.close();

    // 3) Trava inválida ("lixo") também é recuperada e rotação mantém apenas MANTER cópias.
    writeFileSync(join(backupDir, '.trava'), 'nao-eh-pid');
    // Cria dois snapshots antigos sintéticos para testar rotação sem esperar 2 segundos.
    mkdirSync(join(backupDir, 'orelha-20200101-000001'));
    mkdirSync(join(backupDir, 'orelha-20200101-000002'));
    runBackup({ ORELHA_BACKUP_MANTER: '2' });
    const snaps2 = readdirSync(backupDir).filter((n) => /^orelha-\d{8}-\d{6}$/.test(n)).sort();
    assert.equal(snaps2.length, 2);
    assert.equal(snaps2.includes('orelha-20200101-000001'), false);

    // 4) Trava ativa (PID vivo) faz backup esperar até o processo dono encerrar.
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' });
    writeFileSync(join(backupDir, '.trava'), String(holder.pid));
    const child = spawn(process.execPath, [scriptPath, backupDir], {
      env: { ...process.env, ORELHA_DATA_DIR: srcData, ORELHA_BACKUP_REMOTO: '', ORELHA_BACKUP_MANTER: '2' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (stderr.includes('Outro backup está rodando')) {
        holder.kill('SIGTERM');
      }
    });
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 0);
    assert.match(stderr, /Outro backup está rodando/);
    assert.equal(existsSync(join(backupDir, '.trava')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('server/index.js encerra graciosamente em SIGTERM', async () => {
  const srvData = mkdtempSync(join(tmpdir(), 'orelha-sigterm-'));
  const srvPort = await freePort();
  const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'server', 'index.js')], {
    env: {
      ...process.env,
      PORT: String(srvPort),
      ORELHA_DATA_DIR: srvData,
      ORELHA_CONFIG: join(srvData, 'missing-config.json'),
      ORELHA_NO_ENRICH: '1',
      ORELHA_NO_QUOTES: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('servidor não subiu a tempo')), 5000);
      child.stdout.on('data', (d) => {
        if (d.toString('utf8').includes('Orelha em http://localhost:')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`servidor saiu cedo com código ${code}`));
      });
    });

    child.kill('SIGTERM');
    const exitCode = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(exitCode, 0);
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    rmSync(srvData, { recursive: true, force: true });
  }
});
