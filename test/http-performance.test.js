import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createApiCaller } from './api-caller.js';
import { freePort } from './free-port.js';

const dataDir = mkdtempSync(join(tmpdir(), 'orelha-http-'));
process.env.ORELHA_DATA_DIR = dataDir;
process.env.ORELHA_NO_ENRICH = '1';
process.env.ORELHA_NO_QUOTES = '1';

const { createApp } = await import('../server/app.js');
const { db } = await import('../server/db.js');
const { fetchJson } = await import('../server/fetch-json.js');
const { pruneExpiredApiCache } = await import('../server/library.js');

let server, port, call;

before(async () => {
  port = await freePort();
  server = createApp({ port, allowedDevices: {} });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  call = createApiCaller(`http://127.0.0.1:${port}/api`);
});

after(() => {
  server.close();
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

// O fetch descomprime sozinho; aqui interessa o que passa na rede.
const get = (path, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
  const req = request({ host: '127.0.0.1', port, path, headers, method }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
  });
  req.on('error', reject);
  req.end();
});

test('estáticos de texto saem em gzip só para quem aceita', async () => {
  const plain = await get('/styles.css');
  const zipped = await get('/styles.css', { 'Accept-Encoding': 'gzip, br' });
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(zipped.headers['content-encoding'], 'gzip');
  assert.equal(zipped.headers.vary, 'Accept-Encoding');
  assert.ok(zipped.body.length < plain.body.length / 2);
  assert.deepEqual(gunzipSync(zipped.body), plain.body);
  assert.equal((await get('/styles.css', { 'Accept-Encoding': 'gzip;q=0' })).headers['content-encoding'], undefined);
  assert.equal((await get('/icons/icon-192.png', { 'Accept-Encoding': 'gzip' })).headers['content-encoding'], undefined);
  const head = await get('/styles.css', { 'Accept-Encoding': 'gzip' }, 'HEAD');
  assert.equal(head.body.length, 0);
  assert.equal(Number(head.headers['content-length']), zipped.body.length);
});

test('ETag responde 304 sem corpo e só para a mesma versão', async () => {
  const first = await get('/app/main.js');
  const again = await get('/app/main.js', { 'If-None-Match': first.headers.etag, 'Accept-Encoding': 'gzip' });
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);
  assert.equal((await get('/app/main.js', { 'If-None-Match': 'W/"outra"' })).status, 200);
});

test('JSON e CSV grandes da API saem em gzip e respostas pequenas não', async () => {
  assert.equal((await get('/api/health', { 'Accept-Encoding': 'gzip' })).headers['content-encoding'], undefined);
  for (let i = 0; i < 15; i++) {
    await call('POST', '/books', { title: `Livro Exportação ${i}`, authors: ['Autora Teste'], status: 'want', description: 'texto '.repeat(100) });
  }
  const big = await get('/api/export.json', { 'Accept-Encoding': 'gzip' });
  assert.equal(big.headers['content-encoding'], 'gzip');
  assert.ok(JSON.parse(gunzipSync(big.body)).books.length);

  const csvPlain = await get('/api/export.csv');
  assert.equal(csvPlain.headers['content-encoding'], undefined);
  assert.ok(csvPlain.body.length >= 1024);
  assert.ok(csvPlain.body.toString('utf8').startsWith('\uFEFF'), 'CSV preserva BOM UTF-8');
  assert.equal((await get('/api/export.csv', { 'Accept-Encoding': 'gzip;q=0' })).headers['content-encoding'], undefined);
  const csvZip = await get('/api/export.csv', { 'Accept-Encoding': 'gzip' });
  assert.equal(csvZip.headers['content-encoding'], 'gzip');
  assert.equal(csvZip.headers.vary, 'Accept-Encoding');
  assert.deepEqual(gunzipSync(csvZip.body), csvPlain.body);
});

test('fetchJson respeita totalTimeoutMs entre tentativas sem afetar o modo padrão por tentativa', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    await new Promise((resolve) => { setTimeout(resolve, 120); });
    return new Response('', { status: 503 });
  };
  const t0 = Date.now();
  await assert.rejects(
    () => fetchJson('https://exemplo.test/lento-503', 60_000, { timeoutMs: 260, totalTimeoutMs: 260, retries: 2, fetchImpl }),
    (err) => err.httpStatus === 503 || err.name === 'TimeoutError',
  );
  const elapsed = Date.now() - t0;
  assert.equal(calls, 1, 'não abre nova tentativa quando o backoff + nova chamada estourariam o prazo total');
  assert.ok(elapsed < 400, `levou ${elapsed}ms, acima do prazo total`);

  // Com 503 rápido na 1ª tentativa, faz a 2ª tentativa usando apenas o saldo restante de totalTimeoutMs.
  let calls2 = 0;
  const fetchHangSecond = async (_url, { signal }) => {
    calls2++;
    if (calls2 === 1) {
      await new Promise((resolve) => { setTimeout(resolve, 120); });
      return new Response('', { status: 503, headers: { 'Retry-After': '0' } });
    }
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  const t1 = Date.now();
  await assert.rejects(
    () => fetchJson('https://exemplo.test/503-depois-trava', 60_000, { timeoutMs: 360, totalTimeoutMs: 360, retries: 2, fetchImpl: fetchHangSecond }),
    (err) => err.name === 'TimeoutError',
  );
  const elapsed2 = Date.now() - t1;
  assert.equal(calls2, 2, 'executa a segunda tentativa quando ainda há saldo');
  assert.ok(elapsed2 < 520, `segunda tentativa deveria abortar no saldo restante (~360ms), levou ${elapsed2}ms`);

  // Sem totalTimeoutMs (modo de fundo), cada tentativa mantém seu próprio timeoutMs.
  let calls3 = 0;
  const fetchSlowBg = async () => {
    calls3++;
    await new Promise((resolve) => { setTimeout(resolve, 120); });
    if (calls3 === 1) return new Response('', { status: 503, headers: { 'Retry-After': '0' } });
    return Response.json({ ok: true });
  };
  const bgRes = await fetchJson('https://exemplo.test/bg-retry', 60_000, { timeoutMs: 200, retries: 1, fetchImpl: fetchSlowBg });
  assert.deepEqual(bgRes, { ok: true });
  assert.equal(calls3, 2);
});

test('GET /api/search usa modo interativo (sem editions na consulta geral e limit=15 em português)', async (t) => {
  db.exec('DELETE FROM api_cache');
  const seen = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const s = String(url);
    if (s.startsWith(`http://127.0.0.1:${port}/`)) return origFetch(url, init);
    seen.push(s);
    if (s.startsWith('https://itunes.apple.com/')) return Response.json({ results: [] });
    return Response.json({
      docs: [{
        key: '/works/OL999991W',
        title: 'Dune',
        author_name: ['Frank Herbert'],
        first_publish_year: 99999,
        editions: { docs: [{ title: 'Duna', language: ['por'] }] },
      }],
    });
  };
  t.after(() => { globalThis.fetch = origFetch; });

  const res = await call('GET', '/search?q=duna');
  assert.equal(res.status, 200);
  const gen = new URL(seen.find((u) => u.includes('openlibrary.org') && !u.includes('language%3Apor')));
  const pt = new URL(seen.find((u) => u.includes('openlibrary.org') && u.includes('language%3Apor')));
  assert.ok(!gen.searchParams.get('fields').includes('editions'), '/api/search não pede editions na geral');
  assert.ok(pt.searchParams.get('fields').includes('editions'), '/api/search mantém editions em português');
  assert.equal(pt.searchParams.get('limit'), '15');
  assert.equal(res.json[0].title, 'Duna');
  assert.equal(res.json[0].year, null, 'ano absurdo vindo da Open Library é descartado');
});

test('DELETE apaga livro manual com seus registros e recusa obra de catálogo', async () => {
  const { json: book } = await call('POST', '/books', { title: 'Apagar', status: 'want' });
  assert.equal((await call('POST', `/books/${book.id}/quotes`, { text: 'Um trecho' })).status, 200);
  assert.equal((await call('DELETE', `/books/${book.id}`)).status, 200);
  assert.equal((await call('GET', `/books/${book.id}`)).status, 404);
  assert.equal((await call('DELETE', `/books/${book.id}`)).status, 404);
  for (const table of ['shelf', 'quotes']) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE book_id = ?`).get(book.id).n, 0);
  }
  db.prepare(`INSERT INTO books (id, title, source) VALUES ('OL1W', 'Catálogo', 'openlibrary')`).run();
  assert.equal((await call('DELETE', '/books/OL1W')).status, 409);
});

test('PATCH de livro recusa campo desconhecido sem aplicar o resto', async () => {
  const { json: book } = await call('POST', '/books', { title: 'Original' });
  for (const extra of [{ status: 'xyz' }, { current_page: -5 }, { rating: 99 }]) {
    const res = await call('PATCH', `/books/${book.id}`, { title: 'Mudou', ...extra });
    assert.equal(res.status, 400);
    assert.match(res.json.error, new RegExp(Object.keys(extra)[0]));
  }
  assert.equal(db.prepare('SELECT title FROM books WHERE id = ?').get(book.id).title, 'Original');
  assert.equal((await call('PATCH', `/books/${book.id}`, { title: 'Mudou' })).status, 200);
});

test('staleMs devolve a cópia vencida na hora e atualiza em segundo plano', async () => {
  const url = 'https://exemplo.test/recomendados';
  const put = (expires) => db.prepare('INSERT OR REPLACE INTO api_cache (key, value, expires_at) VALUES (?, ?, ?)').run(url, '"velho"', expires);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fetchImpl = async () => { await gate; return Response.json('novo'); };
  put(Date.now() - 1000);
  assert.equal(await fetchJson(url, 60_000, { staleMs: 60_000, fetchImpl }), 'velho');
  release();
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.equal(await fetchJson(url, 60_000, { fetchImpl: () => assert.fail('deveria vir do cache') }), 'novo');
  put(Date.now() - 120_000);
  assert.equal(await fetchJson(url, 60_000, { staleMs: 60_000, fetchImpl }), 'novo');
});

test('a limpeza do cache guarda por 7 dias só as consultas do Descobrir', () => {
  const now = Date.now();
  const day = 86_400_000;
  const trending = 'https://openlibrary.org/trending/weekly.json?limit=40';
  const popular = 'https://openlibrary.org/search.json?q=x&sort=readinglog';
  const common = 'https://openlibrary.org/search.json?q=x';
  const add = db.prepare('INSERT OR REPLACE INTO api_cache (key, value, expires_at) VALUES (?, ?, ?)');
  const left = () => [trending, popular, common].filter((k) => db.prepare('SELECT 1 FROM api_cache WHERE key = ?').get(k));
  for (const key of [trending, popular, common]) add.run(key, '1', now - day);
  pruneExpiredApiCache(now);
  assert.deepEqual(left(), [trending, popular]);
  pruneExpiredApiCache(now + 7 * day);
  assert.deepEqual(left(), []);
});
