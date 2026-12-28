// Utilitários de domínio, validação, apresentação de livros, sincronização e limpeza de cache.
import { appleIdOf } from '../applebooks.js';
import { db, getSetting } from '../db.js';

export const OWNED_FORMATS = ['physical', 'ebook', 'pdf', 'audio'];
export const COMIC_OWNED_FORMATS = ['physical', 'ebook', 'pdf', 'cbz', 'subscription'];
export const ALL_OWNED_FORMATS = ['physical', 'ebook', 'pdf', 'audio', 'cbz', 'subscription'];
const OWNED_SET = new Set(ALL_OWNED_FORMATS);
export const COMIC_FORMATS = ['issue', 'tpb', 'hardcover', 'omnibus', 'graphic_novel', 'manga', 'series'];
const COMIC_FORMAT_SET = new Set(COMIC_FORMATS);
export const DEFAULT_MINUTES_PER_PAGE = 2;
export const DEFAULT_DAILY_MINUTES = 30;

export class HttpError extends Error {
  constructor(status, message, extra = null) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export function parseOwnedFormats(raw) {
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch { /* ignora */ }
  }
  const set = new Set(list.filter((f) => OWNED_SET.has(f)));
  return ALL_OWNED_FORMATS.filter((f) => set.has(f));
}

export function normalizeOwnedFormats(input) {
  if (!Array.isArray(input)) throw new HttpError(400, 'Formatos de posse inválidos.');
  const set = new Set();
  for (const item of input) {
    if (typeof item !== 'string' || !OWNED_SET.has(item)) throw new HttpError(400, 'Formato de posse inválido.');
    set.add(item);
  }
  return ALL_OWNED_FORMATS.filter((f) => set.has(f));
}

// Data local do servidor (en-CA formata como AAAA-MM-DD), não UTC: à noite no Brasil o UTC já é amanhã.
export const today = () => new Date().toLocaleDateString('en-CA');

export function formatUtcTimestamp(ms) {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 23);
}

function parseUtcTimestampMs(ts) {
  if (typeof ts !== 'string') return NaN;
  const match = ts.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z?$/);
  if (!match) return NaN;
  const [, y, m, d, hh, mm, ss, frac] = match;
  const msPart = frac !== undefined ? `.${frac.padEnd(3, '0').slice(0, 3)}` : '';
  const parsed = Date.parse(`${y}-${m}-${d}T${hh}:${mm}:${ss}${msPart}Z`);
  if (Number.isNaN(parsed)) return NaN;
  if (new Date(parsed).toISOString().slice(0, 19) !== `${y}-${m}-${d}T${hh}:${mm}:${ss}`) return NaN;
  return parsed;
}

// Gera timestamp UTC SQLite com milissegundos estritamente maior que o último evento
// de `logs` ou `progress` do livro, evitando empate quando operações drenam no mesmo segundo/ms.
export function nextBookTimestamp(database, bookId, nowMs = Date.now()) {
  const row = database.prepare(`SELECT MAX(created_at) AS latest FROM (
      SELECT MAX(created_at) AS created_at FROM logs WHERE book_id = ?
      UNION ALL
      SELECT MAX(created_at) AS created_at FROM progress WHERE book_id = ?
    )`).get(bookId, bookId);
  let nextMs = Number.isFinite(nowMs) ? Math.trunc(nowMs) : Date.now();
  const latestMs = parseUtcTimestampMs(row?.latest);
  if (Number.isFinite(latestMs) && nextMs <= latestMs) {
    nextMs = latestMs + 1;
  }
  return formatUtcTimestamp(nextMs);
}

export const clampText = (v, max) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
};

export const maxBookYear = () => new Date().getFullYear() + 5;

export const asInt = (v, { min = 0, max = Infinity, message = 'Número inválido.' } = {}) => {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'boolean' || (typeof v === 'string' && !v.trim())) {
    throw new HttpError(400, message);
  }
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, message);
  return n;
};

export const asDate = (v) => {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new HttpError(400, 'Data inválida.');
  const [y, m, d] = v.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new HttpError(400, 'Data inválida.');
  }
  return v;
};

export const asIsbn = (v) => {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const compact = String(v).replace(/[-\s]/g, '').toUpperCase();
  if (!/^(97[89]\d{10}|\d{9}[\dX])$/.test(compact)) throw new HttpError(400, 'ISBN inválido. Informe 10 ou 13 dígitos.');
  return compact;
};

export const asSubjects = (v) => {
  if (v === undefined || v === null) return [];
  const raw = Array.isArray(v) ? v : String(v).split(/[,;]/);
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const text = String(item ?? '').trim().slice(0, 60);
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length === 24) break;
  }
  return out;
};

export const asMediaType = (v) => {
  if (v === undefined || v === null || v === '') return 'book';
  if (v === 'book' || v === 'comic') return v;
  throw new HttpError(400, 'Tipo de obra inválido.');
};

export const asComicFormat = (v) => {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'string' && COMIC_FORMAT_SET.has(v)) return v;
  throw new HttpError(400, 'Formato de quadrinho inválido.');
};

export const asCharacters = (v) => {
  if (v === undefined || v === null) return [];
  const raw = Array.isArray(v) ? v : String(v).split(/[,;]/);
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const text = String(item ?? '').trim().slice(0, 80);
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length === 30) break;
  }
  return out;
};

export function asCredits(v) {
  if (v === undefined || v === null || v === '') return null;
  let obj = v;
  if (typeof v === 'string') {
    try { obj = JSON.parse(v); } catch { throw new HttpError(400, 'Créditos inválidos.'); }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new HttpError(400, 'Créditos inválidos.');
  const parseList = (raw) => {
    const arr = Array.isArray(raw) ? raw : String(raw || '').split(/[,;]/);
    const seen = new Set();
    const out = [];
    for (const item of arr) {
      const text = String(item ?? '').trim().slice(0, 120);
      const key = text.toLowerCase();
      if (!text || seen.has(key)) continue;
      seen.add(key);
      out.push(text);
      if (out.length === 12) break;
    }
    return out;
  };
  const out = {};
  for (const role of ['writer', 'artist', 'colorist']) {
    if (obj[role] !== undefined) {
      const list = parseList(obj[role]);
      if (list.length) out[role] = list;
    }
  }
  return Object.keys(out).length ? out : null;
}

export function parseJsonSafe(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return fallback; }
}

export function presentBook(row) {
  if (!row) return null;
  const { cover_file, cover_id, cover_isbn } = row;
  let cover = null;
  if (cover_file) cover = `/covers/file/${cover_file}`;
  else if (cover_id) cover = `/covers/id/${cover_id}`;
  else if (cover_isbn || row.isbn) cover = `/covers/isbn/${cover_isbn || row.isbn}`;
  else if ((appleIdOf(row.id) || (row.authors || '[]') !== '[]') && getSetting('apple_covers') === '1') cover = `/covers/book/${row.id}`;
  const mediaType = row.media_type === 'comic' ? 'comic' : 'book';
  const comicFields = mediaType === 'comic'
    ? {
        comic_format: row.comic_format ?? null,
        publisher: row.publisher ?? null,
        series_name: row.series_name ?? null,
        series_year: row.series_year ?? null,
        issue_number: row.issue_number ?? null,
        issues_count: row.issues_count ?? null,
        current_issue: row.current_issue ?? null,
        collects: row.collects ?? null,
        credits: parseJsonSafe(row.credits_json, null),
        characters: parseJsonSafe(row.characters, []),
        universe: row.universe ?? null,
        gcd_series_id: row.gcd_series_id ?? null,
        gcd_issue_id: row.gcd_issue_id ?? null,
      }
    : {};
  return {
    id: row.id,
    ol_key: row.ol_key,
    media_type: mediaType,
    title: row.title,
    original_title: row.original_title,
    subtitle: row.subtitle,
    authors: JSON.parse(row.authors || '[]'),
    year: row.year,
    pages: row.pages,
    isbn: row.isbn,
    color: row.color,
    cover,
    source: row.source,
    ...comicFields,
    ...(row.status !== undefined ? {
      status: row.status,
      liked: !!row.liked,
      current_page: row.current_page,
      started_on: row.started_on,
      owned_formats: parseOwnedFormats(row.owned_formats),
    } : {}),
    ...(row.my_rating !== undefined ? { rating: row.my_rating } : {}),
    ...(row.last_finished !== undefined ? { last_finished: row.last_finished } : {}),
    ...(row.active_loan_id !== undefined ? {
      active_loan: row.active_loan_id ? {
        id: row.active_loan_id,
        borrower: row.active_loan_borrower,
        lent_on: row.active_loan_lent_on,
        notes: row.active_loan_notes ?? null,
      } : null,
    } : {}),
  };
}

// Colunas extras usadas em consultas de livro único: estado da estante + última nota + empréstimo ativo.
export const BOOK_SELECT = `
  SELECT b.*, s.status, s.liked, s.current_page, s.started_on, s.owned_formats,
    (SELECT rating FROM logs l WHERE l.book_id = b.id AND l.rating IS NOT NULL
      ORDER BY COALESCE(l.finished_on, l.created_at) DESC, l.id DESC LIMIT 1) AS my_rating,
    (SELECT MAX(finished_on) FROM logs l WHERE l.book_id = b.id) AS last_finished,
    al.id AS active_loan_id, al.borrower AS active_loan_borrower,
    al.lent_on AS active_loan_lent_on, al.notes AS active_loan_notes
  FROM books b
  LEFT JOIN shelf s ON s.book_id = b.id
  LEFT JOIN loans al ON al.book_id = b.id AND al.returned_on IS NULL`;

// CTE compartilhado para listagens com muitos livros sem subqueries correlacionadas em `logs`.
export const BOOK_LOGS_CTE = `
  WITH log_stats AS (
    SELECT book_id, MAX(finished_on) AS last_finished
    FROM logs
    GROUP BY book_id
  ),
  latest_rating AS (
    SELECT book_id, rating AS my_rating FROM (
      SELECT book_id, rating,
        ROW_NUMBER() OVER (PARTITION BY book_id ORDER BY COALESCE(finished_on, created_at) DESC, id DESC) AS rn
      FROM logs
      WHERE rating IS NOT NULL
    ) WHERE rn = 1
  )`;

export function getBookRow(id) {
  return db.prepare(`${BOOK_SELECT} WHERE b.id = ?`).get(id);
}

export function getBookRowsMap(ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  const map = new Map();
  if (!unique.length) return map;
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db.prepare(`
      WITH target_logs AS (
        SELECT book_id, MAX(finished_on) AS last_finished
        FROM logs
        WHERE book_id IN (${placeholders})
        GROUP BY book_id
      ),
      target_rating AS (
        SELECT book_id, rating AS my_rating FROM (
          SELECT book_id, rating,
            ROW_NUMBER() OVER (PARTITION BY book_id ORDER BY COALESCE(finished_on, created_at) DESC, id DESC) AS rn
          FROM logs
          WHERE book_id IN (${placeholders}) AND rating IS NOT NULL
        ) WHERE rn = 1
      )
      SELECT b.*, s.status, s.liked, s.current_page, s.started_on, s.owned_formats,
        tr.my_rating, tl.last_finished,
        al.id AS active_loan_id, al.borrower AS active_loan_borrower,
        al.lent_on AS active_loan_lent_on, al.notes AS active_loan_notes
      FROM books b
      LEFT JOIN shelf s ON s.book_id = b.id
      LEFT JOIN target_logs tl ON tl.book_id = b.id
      LEFT JOIN target_rating tr ON tr.book_id = b.id
      LEFT JOIN loans al ON al.book_id = b.id AND al.returned_on IS NULL
      WHERE b.id IN (${placeholders})`).all(...chunk, ...chunk, ...chunk);
    for (const row of rows) map.set(row.id, row);
  }
  return map;
}

export function requireBook(id) {
  const row = getBookRow(id);
  if (!row) throw new HttpError(404, 'Livro não encontrado.');
  return row;
}

export function ensureShelf(bookId) {
  db.prepare('INSERT INTO shelf (book_id) VALUES (?) ON CONFLICT(book_id) DO NOTHING').run(bookId);
}

// Preserva um abandono legado (status = 'dropped' sem linha em `drops`) antes de alterar o status na estante.
export function preserveLegacyDrop(bookId, prevStatus) {
  if (prevStatus !== 'dropped') return;
  const hasDrop = db.prepare('SELECT 1 FROM drops WHERE book_id = ? LIMIT 1').get(bookId);
  if (!hasDrop) db.prepare('INSERT INTO drops (book_id, dropped_on, created_at) VALUES (?, NULL, NULL)').run(bookId);
}

export function applyShelfStatusChange(bookId, { prevStatus, status, startedDay, droppedDay }) {
  if (status !== 'dropped') preserveLegacyDrop(bookId, prevStatus);
  db.prepare(`UPDATE shelf SET status = ?, demo = 0, updated_at = datetime('now'),
    started_on = CASE WHEN ? = 'reading' THEN COALESCE(CASE WHEN status IS NOT 'read' THEN started_on END, ?)
      WHEN ? = 'want' OR ? IS NULL THEN NULL ELSE started_on END,
    current_page = CASE WHEN ? IN ('reading','dropped') THEN current_page ELSE NULL END
    WHERE book_id = ?`).run(status, status, startedDay, status, status, status, bookId);
  if (status !== 'reading' && status !== 'dropped') {
    db.prepare('UPDATE books SET current_issue = NULL WHERE id = ? AND current_issue IS NOT NULL').run(bookId);
  }
  // Registra o evento apenas ao entrar em `dropped`; repetir o mesmo status não duplica nem data legados.
  if (status === 'dropped' && prevStatus !== 'dropped') {
    db.prepare(`INSERT INTO drops (book_id, dropped_on, created_at) VALUES (?, ?, datetime('now'))`).run(bookId, droppedDay);
  }
}

export function bookHasLog(bookId) {
  return !!db.prepare('SELECT 1 FROM logs WHERE book_id = ? LIMIT 1').get(bookId);
}

export function hasActiveLoan(bookId) {
  return !!db.prepare('SELECT 1 FROM loans WHERE book_id = ? AND returned_on IS NULL LIMIT 1').get(bookId);
}

export function parseOpId(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 128) {
    throw new HttpError(400, 'Identificador de sincronização inválido.');
  }
  return raw.trim();
}

export function findSyncOp(opId, kind, bookId) {
  if (!opId) return null;
  const row = db.prepare('SELECT kind, book_id, response_json FROM sync_ops WHERE op_id = ?').get(opId);
  if (!row) return null;
  if (row.kind !== kind || row.book_id !== bookId) {
    throw new HttpError(409, 'Esta operação já foi usada para outro livro ou ação.', { code: 'op_mismatch' });
  }
  return JSON.parse(row.response_json);
}

// Uma resposta perdida é reenviada pela fila em minutos ou dias; 30 dias cobrem isso com folga
// sem deixar `sync_ops` crescer para sempre.
const SYNC_OPS_TTL_DAYS = 30;
const SYNC_OPS_PRUNE_EVERY_MS = 60 * 60 * 1000;
let lastSyncOpsPrune = 0;

export function pruneSyncOps(days = SYNC_OPS_TTL_DAYS) {
  lastSyncOpsPrune = Date.now();
  return db.prepare(`DELETE FROM sync_ops WHERE created_at < datetime('now', ?)`).run(`-${days} days`).changes;
}

export function saveSyncOp(opId, kind, bookId, response) {
  if (!opId) return;
  if (Date.now() - lastSyncOpsPrune > SYNC_OPS_PRUNE_EVERY_MS) pruneSyncOps();
  db.prepare('INSERT INTO sync_ops (op_id, kind, book_id, response_json) VALUES (?, ?, ?, ?)')
    .run(opId, kind, bookId, JSON.stringify(response));
}

// Expurga entradas vencidas de `api_cache`, com período de graça para o Wikiquote (fallback offline)
// e para as consultas do Descobrir (servidas vencidas enquanto se atualizam).
const API_CACHE_PRUNE_EVERY_MS = 60 * 60 * 1000;
const DISCOVER_STALE_GRACE_MS = 7 * 86_400_000;
const WIKIQUOTE_STALE_GRACE_MS = 30 * 86_400_000;
let lastApiCachePrune = 0;

export function pruneExpiredApiCache(now = Date.now(), { wikiquoteGraceMs = WIKIQUOTE_STALE_GRACE_MS } = {}) {
  lastApiCachePrune = now;
  return db.prepare(`DELETE FROM api_cache
    WHERE expires_at < CASE
      WHEN key LIKE 'wikiquote:%' THEN ?
      WHEN key LIKE 'https://openlibrary.org/trending/%'
        OR key LIKE 'https://openlibrary.org/search.json?%sort=readinglog%' THEN ?
      ELSE ? END`).run(now - wikiquoteGraceMs, now - DISCOVER_STALE_GRACE_MS, now).changes;
}

export function maybePruneExpiredApiCache() {
  const now = Date.now();
  if (now - lastApiCachePrune > API_CACHE_PRUNE_EVERY_MS) pruneExpiredApiCache(now);
}

export function checkShelfConflict(bookRow, expected) {
  if (!expected || typeof expected !== 'object') return;
  const actualStatus = bookRow.status ?? null;
  const expStatus = expected.status === undefined ? actualStatus : (expected.status ?? null);
  const actualPage = bookRow.current_page ?? null;
  const expPage = expected.current_page === undefined ? actualPage : (expected.current_page ?? null);
  let ownedMismatch = false;
  if (expected.owned_formats !== undefined) {
    const actualOwned = parseOwnedFormats(bookRow.owned_formats);
    const expOwned = parseOwnedFormats(expected.owned_formats);
    ownedMismatch = actualOwned.length !== expOwned.length || actualOwned.some((f, i) => f !== expOwned[i]);
  }
  if (actualStatus !== expStatus || actualPage !== expPage || ownedMismatch) {
    throw new HttpError(409, 'Este livro foi alterado em outro aparelho antes da sincronização.', {
      code: 'conflict',
      current: presentBook(bookRow),
    });
  }
}

export function presentLog(row) {
  return {
    id: row.id, book_id: row.book_id, finished_on: row.finished_on, started_on: row.started_on,
    rating: row.rating, review: row.review, spoilers: !!row.spoilers, reread: !!row.reread,
    format: row.format, created_at: row.created_at,
  };
}

export function checkLogConflict(logRow, expected) {
  if (!expected || typeof expected !== 'object') return;
  const fail = () => {
    throw new HttpError(409, 'Este registro do diário foi alterado em outro aparelho antes da sincronização.', {
      code: 'conflict',
      current: presentLog(logRow),
    });
  };
  for (const k of ['finished_on', 'started_on', 'rating', 'format']) {
    if (expected[k] !== undefined && (logRow[k] ?? null) !== (expected[k] ?? null)) fail();
  }
  if (expected.review !== undefined && (logRow.review ?? null) !== clampText(expected.review, 20_000)) fail();
  for (const k of ['spoilers', 'reread']) {
    if (expected[k] !== undefined && !!logRow[k] !== !!expected[k]) fail();
  }
}

export function checkQuoteConflict(quoteRow, expected) {
  if (!expected || typeof expected !== 'object') return;
  const textChanged = expected.text !== undefined && quoteRow.text !== clampText(expected.text, 5000);
  const pageChanged = expected.page !== undefined && (quoteRow.page ?? null) !== (expected.page ?? null);
  if (textChanged || pageChanged) {
    throw new HttpError(409, 'Este trecho foi alterado em outro aparelho antes da sincronização.', {
      code: 'conflict',
      current: quoteRow,
    });
  }
}
