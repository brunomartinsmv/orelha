// Servidor HTTP: controle de acesso, API JSON, capas em cache e arquivos estáticos.
import { createServer } from 'node:http';
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { extname, join, normalize, sep } from 'node:path';
import { COVERS_DIR, db } from './db.js';
import * as lib from './library.js';
import { HttpError } from './library.js';
import { importData } from './importers.js';
import { createChangeNotifier } from './change-webhook.js';
import { fetchAppleCover } from './apple-covers.js';
import { appleCoversEnabled } from './library/settings.js';
import { genresOf, isTechnicalSubject } from './recommend.js';
import { USER_AGENT, VERSION } from './version.js';

const PUBLIC_DIR = join(import.meta.dirname, '..', 'public');
const MIN_GZIP = 1024;
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.webmanifest', '.svg']);
const MAX_JSON = 1 * 1024 * 1024;
const MAX_UPLOAD = 12 * 1024 * 1024;
const MAX_CSV = 30 * 1024 * 1024;
const MAX_COVER_DOWNLOAD = 12 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
};

const normalizeIp = (ip) => ip.trim().toLowerCase().replace(/^::ffff:/, '');
const UPLOADED_COVER_RE = /^up-[0-9a-f-]+\.(jpg|png|webp)$/;
const SERVABLE_COVER_FILE_RE = /^(?:up-[0-9a-f-]+|ci-[0-9a-f]{16})\.(jpg|png|webp)$/;

export function createApp(config, { fetchImpl = fetch } = {}) {
  const allowedIps = new Set(Object.values(config.allowedDevices || {}).flat().map(normalizeIp));
  const port = config.port;
  const notifyChange = createChangeNotifier(config.changeWebhook);
  const allowedHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
  if (config.tailnetHost) {
    allowedHosts.add(config.tailnetHost);
    allowedHosts.add(`${config.tailnetHost}:${config.publicPort}`);
  }

  // O servidor só escuta em 127.0.0.1. Quem vem da tailnet passa pelo `tailscale serve`,
  // que acrescenta o IP real do cliente ao fim do X-Forwarded-For. Só esse último vale:
  // os anteriores podem ter sido forjados pelo cliente.
  function accessError(req) {
    if (!allowedHosts.has(req.headers.host)) return 'host';
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) {
      const client = normalizeIp(String(forwarded).split(',').pop());
      if (!allowedIps.has(client)) return 'device';
    }
    if (!['GET', 'HEAD'].includes(req.method)) {
      const fetchSite = req.headers['sec-fetch-site'];
      if (fetchSite && !['same-origin', 'none'].includes(String(fetchSite).trim().toLowerCase())) {
        return 'origin';
      }
      if (req.headers.origin) {
        let originUrl = null;
        try { originUrl = new URL(req.headers.origin); } catch { /* inválido */ }
        const validProto = originUrl && (
          originUrl.protocol === 'https:'
          || (originUrl.protocol === 'http:' && (originUrl.hostname === 'localhost' || originUrl.hostname === '127.0.0.1'))
        );
        if (!validProto || !allowedHosts.has(originUrl.host)) return 'origin';
      }
    }
    return null;
  }

  const routes = [];
  const route = (method, pattern, handler, opts = {}) => {
    const names = [];
    const regex = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, n) => { names.push(n); return '([^/]+)'; })}$`);
    routes.push({ method, regex, names, handler, opts });
  };
  const id = (v) => {
    const n = Number(v);
    if (!Number.isInteger(n)) throw new HttpError(400, 'ID inválido.');
    return n;
  };

  // O pid deixa os scripts de serviço confirmarem que quem responde é o processo que acabaram de subir.
  route('GET', '/api/health', () => ({ ok: true, version: VERSION, pid: process.pid }));
  route('GET', '/api/genres', () => lib.listGenres());
  route('GET', '/api/search', ({ query }) => lib.search(query.get('q')));
  route('GET', '/api/home', () => lib.home());
  route('GET', '/api/discover', () => lib.discover());
  route('GET', '/api/profile', () => lib.profile());
  route('GET', '/api/shelf', ({ query }) => lib.shelfList({ status: query.get('status'), q: query.get('q'), media: query.get('media') || 'book' }));
  route('GET', '/api/diary', ({ query }) => lib.diary({ year: query.get('year'), media: query.get('media') }));
  route('GET', '/api/diary/calendar', ({ query }) => lib.diaryCalendar(query.get('month'), { media: query.get('media') }));
  route('GET', '/api/stats', ({ query }) => lib.stats({ year: query.get('year') }));
  route('GET', '/api/quotes', () => lib.allQuotes());

  // Modo quadrinhos
  route('GET', '/api/comics/search', ({ query }) => lib.searchComics(query.get('q'), {
    fetchImpl,
    includeGcd: query.get('gcd') !== '0',
  }));
  route('GET', '/api/comics/issue', ({ query }) => lib.getComicIssue({
    series: query.get('series'),
    year: query.get('year'),
    number: query.get('number'),
    collected_in: query.get('collected_in'),
    publisher: query.get('publisher'),
    item_id: query.get('item_id'),
    gcd_series_id: query.get('gcd_series_id'),
    gcd_issue_id: query.get('gcd_issue_id'),
  }, { fetchImpl }));
  route('POST', '/api/comics/from-issue', ({ body }) => lib.importComicIssue(body, { fetchImpl }));
  route('GET', '/api/comics/gcd/series/:id', ({ params }) => lib.getGcdSeries(id(params.id), { fetchImpl }));
  route('POST', '/api/comics/from-gcd', ({ body }) => lib.importFromGcd(body, { fetchImpl }));
  route('GET', '/api/comics/shelf', ({ query }) => lib.comicShelfList({
    status: query.get('status'),
    q: query.get('q'),
    publisher: query.get('publisher'),
    format: query.get('format'),
    character: query.get('character'),
  }));
  route('GET', '/api/comics/stats', ({ query }) => lib.comicStats({ year: query.get('year') }));
  route('GET', '/api/comics/presets', () => lib.listPresetGuides());
  route('GET', '/api/comics/presets/:slug', ({ params }) => lib.getPresetGuide(params.slug));
  route('GET', '/api/comics/guides', () => lib.listReadingGuides());
  route('POST', '/api/comics/guides', ({ body }) => lib.createReadingGuide(body));
  route('POST', '/api/comics/guides/preset/:slug', ({ params }) => lib.installPresetGuide(params.slug));
  route('GET', '/api/comics/guides/:id', ({ params }) => lib.getReadingGuide(id(params.id)));
  route('PATCH', '/api/comics/guides/:id', ({ params, body }) => lib.updateReadingGuide(id(params.id), body));
  route('DELETE', '/api/comics/guides/:id', ({ params }) => lib.deleteReadingGuide(id(params.id)));
  route('POST', '/api/comics/guides/:id/items/batch', ({ params, body }) => lib.batchUpdateGuideItems(id(params.id), body));
  route('PATCH', '/api/comics/guides/:id/items/:itemId', ({ params, body }) => lib.updateGuideItem(id(params.id), id(params.itemId), body));
  route('DELETE', '/api/comics/guides/:id/items/:itemId', ({ params }) => lib.deleteGuideItem(id(params.id), id(params.itemId)));

  route('POST', '/api/comics/komga/sync', () => lib.syncKomga({ fetchImpl }));

  route('POST', '/api/books', ({ body }) => lib.createManualBook(body));
  route('GET', '/api/books/:id', ({ params }) => lib.bookPage(params.id));
  route('GET', '/api/books/:id/related', ({ params }) => lib.relatedRails(params.id));
  route('GET', '/api/books/:id/series', ({ params, query }) => lib.bookSeries(params.id, {
    summary: query.get('summary') === '1',
    forceRefresh: query.get('refresh') === '1',
  }));
  route('PATCH', '/api/books/:id', ({ params, body }) => lib.updateBook(params.id, preserveHiddenSubjects(params.id, body)));
  route('DELETE', '/api/books/:id', ({ params }) => {
    removeUnusedUpload(lib.deleteBook(params.id).cover_file);
    return { ok: true };
  });
  route('PUT', '/api/books/:id/shelf', ({ params, body }) => lib.updateShelf(params.id, body));
  route('POST', '/api/books/:id/progress', ({ params, body }) => lib.addProgress(params.id, body));
  route('POST', '/api/books/:id/logs', ({ params, body }) => lib.createLog(params.id, body));
  route('POST', '/api/books/:id/loans', ({ params, body }) => lib.createLoan(params.id, body));
  route('POST', '/api/books/:id/quotes', ({ params, body }) => lib.addQuote(params.id, body));
  route('POST', '/api/books/:id/cover', ({ params, raw }) => uploadCover(params.id, raw), { raw: MAX_UPLOAD });
  route('PATCH', '/api/logs/:id', ({ params, body }) => lib.updateLog(id(params.id), body));
  route('DELETE', '/api/logs/:id', ({ params, query }) => lib.deleteLog(id(params.id), query.get('op_id')));
  route('PATCH', '/api/loans/:id', ({ params, body }) => lib.updateLoan(id(params.id), body));
  route('POST', '/api/loans/:id/return', ({ params, body }) => lib.returnLoan(id(params.id), body));
  route('DELETE', '/api/loans/:id', ({ params }) => lib.deleteLoan(id(params.id)));
  route('PATCH', '/api/quotes/:id', ({ params, body }) => lib.updateQuote(id(params.id), body));
  route('DELETE', '/api/quotes/:id', ({ params, query }) => lib.deleteQuote(id(params.id), query.get('op_id')));

  route('GET', '/api/lists', () => lib.allLists());
  route('POST', '/api/lists', ({ body }) => lib.createList(body));
  route('GET', '/api/lists/:id', ({ params }) => lib.getList(id(params.id)));
  route('PATCH', '/api/lists/:id', ({ params, body }) => lib.updateList(id(params.id), body));
  route('DELETE', '/api/lists/:id', ({ params }) => lib.deleteList(id(params.id)));
  route('POST', '/api/lists/:id/items', ({ params, body }) => lib.addListItem(id(params.id), String(body.book_id)));
  route('DELETE', '/api/lists/:id/items/:bookId', ({ params }) => lib.removeListItem(id(params.id), params.bookId));

  route('GET', '/api/collections', () => lib.allCollections());
  route('POST', '/api/collections', ({ body }) => lib.createCollection(body));
  route('GET', '/api/collections/:id', ({ params }) => lib.getCollection(id(params.id)));
  route('PATCH', '/api/collections/:id', ({ params, body }) => lib.updateCollection(id(params.id), body));
  route('DELETE', '/api/collections/:id', ({ params }) => lib.deleteCollection(id(params.id)));
  route('POST', '/api/collections/:id/items', ({ params, body }) => lib.addCollectionItem(id(params.id), body));
  route('DELETE', '/api/collections/:id/items/:bookId', ({ params }) => lib.removeCollectionItem(id(params.id), params.bookId));
  route('POST', '/api/collections/:id/want-missing', ({ params }) => lib.addMissingCollectionBooksToWant(id(params.id)));
  route('POST', '/api/collections/:id/refresh', ({ params }) => lib.refreshCollection(id(params.id)));

  route('PUT', '/api/favorites/:slot', ({ params, body }) => lib.setFavorite(id(params.slot), body.book_id ?? null));
  route('PUT', '/api/settings', ({ body }) => {
    lib.updateSettings(body);
    return lib.profile();
  });
  route('POST', '/api/import', ({ raw }) => importData(raw.toString('utf8')), { raw: MAX_CSV });
  route('POST', '/api/demo/clear', () => { lib.clearDemoData(); return { ok: true }; });

  route('GET', '/api/export.json', ({ res }) => {
    res.setHeader('Content-Disposition', `attachment; filename="orelha-${new Date().toISOString().slice(0, 10)}.json"`);
    return lib.exportAll();
  });
  route('GET', '/api/export.csv', ({ res }) => {
    const csv = lib.exportCsv();
    let body = Buffer.from(`\uFEFF${csv}`);
    const headers = {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="orelha-${new Date().toISOString().slice(0, 10)}.csv"`,
      'Cache-Control': 'no-store',
      Vary: 'Accept-Encoding',
    };
    if (body.length >= MIN_GZIP && acceptsGzip(res.req)) {
      body = gzipSync(body);
      headers['Content-Encoding'] = 'gzip';
    }
    res.writeHead(200, headers);
    res.end(body);
    return undefined;
  });

  function removeUnusedUpload(file) {
    if (!file || !UPLOADED_COVER_RE.test(file)) return;
    if (db.prepare('SELECT 1 FROM books WHERE cover_file = ? LIMIT 1').get(file)) return;
    try { unlinkSync(join(COVERS_DIR, file)); } catch { /* já removida */ }
  }

  function uploadCover(bookId, raw) {
    const existing = lib.getBookRow(bookId);
    if (!existing) throw new HttpError(404, 'Livro não encontrado.');
    const ext = sniffImage(raw);
    if (!ext) throw new HttpError(400, 'Use uma imagem JPEG, PNG ou WebP.');
    const name = `up-${randomUUID()}.${ext}`;
    const target = join(COVERS_DIR, name);
    const tmp = `${target}.${randomUUID()}.tmp`;
    writeFileSync(tmp, raw);
    renameSync(tmp, target);
    try {
      db.prepare('UPDATE books SET cover_file = ?, color = NULL WHERE id = ?').run(name, bookId);
    } catch (err) {
      try { unlinkSync(target); } catch { /* ignora */ }
      throw err;
    }
    removeUnusedUpload(existing.cover_file);
    return lib.presentBook(lib.getBookRow(bookId));
  }

  async function handleApi(req, res, url) {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const match = url.pathname.match(r.regex);
      if (!match) continue;
      let params;
      try {
        params = Object.fromEntries(r.names.map((n, i) => [n, decodeURIComponent(match[i + 1])]));
      } catch {
        throw new HttpError(400, 'URL inválida.');
      }
      const ctx = { params, query: url.searchParams, res };
      if (r.opts.raw) ctx.raw = await readBody(req, r.opts.raw);
      else if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
        const raw = await readBody(req, MAX_JSON);
        const contentType = req.headers['content-type'];
        if ((raw.length > 0 || contentType !== undefined) && !/^application\/json(?:\s*;|$)/i.test(String(contentType || '').trim())) {
          throw new HttpError(415, 'Content-Type deve ser application/json.');
        }
        ctx.body = parseJson(raw);
      }
      const result = await r.handler(ctx);
      if (!res.headersSent) sendJson(res, 200, result ?? { ok: true });
      if (req.method !== 'GET') notifyChange();
      return;
    }
    throw new HttpError(404, 'Rota não encontrada.');
  }

  const server = createServer(async (req, res) => {
    const denied = accessError(req);
    if (denied) return sendDenied(res, denied);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');

    let url;
    try {
      url = new URL(req.url, 'http://orelha.local');
    } catch {
      return sendJson(res, 400, { error: 'URL inválida.' });
    }
    try {
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
      if (url.pathname.startsWith('/covers/')) return await serveCover(req, res, url, fetchImpl);
      return serveStatic(req, res, url);
    } catch (err) {
      const status = err.status || (err.upstream ? 502 : 500);
      if (status >= 500) console.error(`${req.method} ${url.pathname}:`, err);
      if (res.headersSent) return res.end();
      const message = err.status
        ? err.message
        : status === 502
          ? 'Não consegui falar com a Open Library agora. Tente de novo em instantes.'
          : 'Algo deu errado aqui no servidor.';
      sendJson(res, status, { error: message, ...(err.extra || {}) }, status === 413 ? { Connection: 'close' } : undefined);
    }
  });
  return server;
}

function preserveHiddenSubjects(bookId, body) {
  if (!body || typeof body !== 'object' || body.subjects === undefined) return body;
  const existing = lib.getBookRow(bookId);
  if (!existing) return body;
  let stored = [];
  try { stored = JSON.parse(existing.subjects || '[]'); } catch { stored = []; }
  const hidden = stored.filter((s) => isTechnicalSubject(s) && !genresOf([s]).length);
  if (!hidden.length) return body;
  const incoming = body.subjects === null
    ? []
    : (Array.isArray(body.subjects) ? body.subjects : String(body.subjects).split(/[,;]/))
      .map((item) => String(item ?? '').trim())
      .filter(Boolean);
  const seen = new Set(incoming.map((s) => s.toLowerCase()));
  const merged = [...incoming];
  for (const tag of hidden) {
    const key = String(tag).trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(tag);
  }
  return { ...body, subjects: merged };
}

function sendJson(res, status, data, extraHeaders = {}) {
  let body = Buffer.from(JSON.stringify(data));
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Vary: 'Accept-Encoding', ...extraHeaders };
  if (body.length >= MIN_GZIP && acceptsGzip(res.req)) {
    body = gzipSync(body);
    headers['Content-Encoding'] = 'gzip';
  }
  res.writeHead(status, headers);
  res.end(body);
}

function acceptsGzip(req) {
  return String(req.headers['accept-encoding'] || '').split(',').some((item) => {
    const [name, ...params] = item.trim().toLowerCase().split(/\s*;\s*/);
    return name === 'gzip' && !params.some((p) => /^q=0(\.0*)?$/.test(p));
  });
}

function sendDenied(res, reason) {
  const detail = reason === 'device'
    ? 'Este aparelho não está na lista de <code>allowedDevices</code> do <code>config.json</code>.'
    : 'Origem da requisição não reconhecida.';
  res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><meta charset="utf-8"><title>Orelha</title><body style="font:16px system-ui;padding:2rem"><h1>Sem acesso</h1><p>${detail}</p>`);
}

function readBody(req, limit) {
  const contentLength = Number(req.headers['content-length']);
  if (Number.isFinite(contentLength) && contentLength > limit) {
    req.resume();
    return Promise.reject(new HttpError(413, 'Arquivo grande demais.'));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        fail(new HttpError(413, 'Arquivo grande demais.'));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', fail);
    req.on('close', () => {
      if (!settled && !req.complete) fail(new HttpError(400, 'Conexão encerrada antes do fim da requisição.'));
    });
  });
}

function parseJson(buffer) {
  if (!buffer.length) return {};
  try {
    const parsed = JSON.parse(buffer.toString('utf8'));
    if (parsed === null || typeof parsed !== 'object') throw new Error();
    return parsed;
  } catch {
    throw new HttpError(400, 'JSON inválido.');
  }
}

function sniffImage(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

// ---- Capas: baixa uma vez (Open Library e, se ligada em Ajustes, Apple Books) e serve do disco para sempre ----

const inFlight = new Map();
const misses = new Map();
const MISS_TTL = 6 * 3600_000;

function pruneMisses(now) {
  if (misses.size <= 1000) return;
  for (const [k, exp] of misses) {
    if (exp <= now) misses.delete(k);
  }
}

function sendImage(req, res, path, status = 200) {
  const ext = extname(path);
  let size;
  try {
    size = statSync(path).size;
  } catch {
    throw new HttpError(404, 'Capa não encontrada.');
  }
  res.writeHead(status, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': size,
    'Cache-Control': 'public, max-age=31536000, immutable',
  });
  if (req.method === 'HEAD') return res.end();
  const stream = createReadStream(path);
  stream.on('error', (err) => {
    console.error(`GET cover stream (${path}):`, err);
    if (!res.headersSent) sendJson(res, 404, { error: 'Capa não encontrada.' });
    else res.destroy();
  });
  stream.pipe(res);
}

async function readUpstreamWithLimit(upstream, limit) {
  const contentLength = Number(upstream.headers?.get?.('content-length'));
  if (Number.isFinite(contentLength) && contentLength > limit) {
    await upstream.body?.cancel?.().catch(() => {});
    return null;
  }
  if (!upstream.body) {
    const buf = Buffer.from(await upstream.arrayBuffer());
    return buf.length <= limit ? buf : null;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of upstream.body) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += part.length;
    if (total > limit) {
      await upstream.body.cancel?.().catch(() => {});
      return null;
    }
    chunks.push(part);
  }
  return Buffer.concat(chunks, total);
}

async function downloadCover(url, target, fetchImpl = fetch) {
  let upstream;
  try {
    upstream = await fetchImpl(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    err.upstream = true;
    throw err;
  }
  if (!upstream.ok) return false;
  let buf;
  try {
    buf = await readUpstreamWithLimit(upstream, MAX_COVER_DOWNLOAD);
  } catch (err) {
    err.upstream = true;
    throw err;
  }
  if (!buf || !sniffImage(buf) || buf.length < 1000) return false; // a OL às vezes devolve um pixel
  const tmp = `${target}.${randomUUID()}.tmp`;
  writeFileSync(tmp, buf);
  renameSync(tmp, target);
  return true;
}

async function serveCover(req, res, url, fetchImpl = fetch) {
  if (!['GET', 'HEAD'].includes(req.method)) throw new HttpError(405, 'Método não permitido.');
  const parts = url.pathname.split('/').filter(Boolean); // covers, kind, value
  const [, kind, value] = parts;
  if (parts.length !== 3) throw new HttpError(404, 'Capa não encontrada.');

  if (kind === 'file') {
    if (!SERVABLE_COVER_FILE_RE.test(value)) throw new HttpError(404, 'Capa não encontrada.');
    const path = join(COVERS_DIR, value);
    if (!existsSync(path)) throw new HttpError(404, 'Capa não encontrada.');
    return sendImage(req, res, path);
  }

  const size = url.searchParams.get('s') === 'L' ? 'L' : 'M';
  const valid = (kind === 'id' && /^\d{1,12}$/.test(value)) || (kind === 'isbn' && /^[\dXx]{10,13}$/.test(value))
    || (kind === 'book' && /^[\w.:-]{1,80}$/.test(value));
  if (!valid) throw new HttpError(404, 'Capa não encontrada.');

  const key = `${kind}-${value}-${size}`;
  const target = join(COVERS_DIR, `${key}.jpg`);
  if (existsSync(target)) return sendImage(req, res, target);

  let ok = false;
  let failure = null;
  if (kind !== 'book') {
    const source = `https://covers.openlibrary.org/b/${kind}/${value}-${size}.jpg?default=false`;
    ok = await once(key, () => downloadCover(source, target, fetchImpl)).catch((err) => { failure = err; return false; });
  }
  if (!ok && appleCoversEnabled()) {
    const book = db.prepare(`SELECT id, title, authors, isbn FROM books WHERE ${COVER_OWNER[kind]} = ? LIMIT 1`).get(value);
    if (book) {
      // `null`: a busca continua em segundo plano e a capa aparece na próxima visita.
      ok = await once(`apple:${key}`, () => fetchAppleCover(book, size, (source) => downloadCover(source, target, fetchImpl), () => rememberMiss(`apple:${key}`)));
    }
  }
  if (ok) return sendImage(req, res, target);
  if (failure) throw failure;
  throw new HttpError(404, 'Sem capa.');
}

const COVER_OWNER = { id: 'cover_id', isbn: 'COALESCE(cover_isbn, isbn)', book: 'id' };

// Junta pedidos simultâneos da mesma capa e lembra por algumas horas das que não existem.
async function once(key, load) {
  if (misses.get(key) > Date.now()) return false;
  if (!inFlight.has(key)) inFlight.set(key, load().finally(() => inFlight.delete(key)));
  const ok = await inFlight.get(key);
  if (ok === false) rememberMiss(key);
  return ok;
}

function rememberMiss(key) {
  const now = Date.now();
  pruneMisses(now);
  misses.set(key, now + MISS_TTL);
}

// ---- Estáticos, com fallback para o index.html (rotas do app) ----

const assets = new Map();

// Guarda o arquivo, o gzip e o ETag em memória até o arquivo mudar no disco.
function loadAsset(path) {
  const { mtimeMs, size } = statSync(path);
  const known = assets.get(path);
  if (known && known.mtimeMs === mtimeMs && known.size === size) return known;
  const raw = readFileSync(path);
  const asset = {
    mtimeMs,
    size,
    raw,
    gzip: COMPRESSIBLE.has(extname(path)) && raw.length >= MIN_GZIP ? gzipSync(raw) : null,
    etag: `W/"${createHash('sha256').update(raw).digest('base64url').slice(0, 22)}"`,
  };
  assets.set(path, asset);
  return asset;
}

function serveStatic(req, res, url) {
  if (!['GET', 'HEAD'].includes(req.method)) throw new HttpError(405, 'Método não permitido.');
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    throw new HttpError(400, 'URL inválida.');
  }
  if (pathname.includes('\0')) throw new HttpError(400, 'URL inválida.');
  const candidate = normalize(join(PUBLIC_DIR, pathname));
  const isInside = candidate === PUBLIC_DIR || candidate.startsWith(PUBLIC_DIR + sep);
  let path = isInside && existsSync(candidate) && statSync(candidate).isFile() ? candidate : null;
  if (!path) {
    if (extname(pathname)) throw new HttpError(404, 'Arquivo não encontrado.');
    path = join(PUBLIC_DIR, 'index.html');
  }
  const ext = extname(path);
  const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
  // Fontes e ícones não mudam; o resto revalida (o service worker cuida do uso offline).
  headers['Cache-Control'] = ['.woff2', '.woff', '.png'].includes(ext) ? 'public, max-age=2592000' : 'no-cache';
  const asset = loadAsset(path);
  headers.ETag = asset.etag;
  if (asset.gzip) headers.Vary = 'Accept-Encoding';
  if (String(req.headers['if-none-match'] || '').split(',').some((tag) => tag.trim() === asset.etag)) {
    res.writeHead(304, headers);
    return res.end();
  }
  const zipped = asset.gzip && acceptsGzip(req);
  const body = zipped ? asset.gzip : asset.raw;
  if (zipped) headers['Content-Encoding'] = 'gzip';
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

