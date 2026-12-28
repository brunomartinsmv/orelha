// Importação de CSV (Skoob, Goodreads, StoryGraph, Orelha) e restauração de backup JSON do Orelha.
import { randomUUID, createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { COVERS_DIR, db, transaction } from './db.js';
import { ALL_OWNED_FORMATS, COMIC_FORMATS, HttpError, OWNED_FORMATS, maxBookYear, nextBookTimestamp, parseOwnedFormats } from './library.js';
import { importSettings } from './library/settings.js';
import { importKindle, isKindleClippings } from './kindle.js';
import * as ol from './openlibrary.js';
import {
  authorsMatch,
  cleanIsbn,
  foldText,
  isbnCanonicalKey,
  safeOlWorkKey,
  sameTitle as sameTitleShared,
  titleKey,
  titlePrefixKey as titlePrefixShared,
} from './text.js';

function mergeOwnedFormats(bookId, formats) {
  db.prepare('INSERT INTO shelf (book_id) VALUES (?) ON CONFLICT(book_id) DO NOTHING').run(bookId);
  const curShelf = db.prepare('SELECT owned_formats FROM shelf WHERE book_id = ?').get(bookId);
  const existing = parseOwnedFormats(curShelf?.owned_formats);
  const merged = ALL_OWNED_FORMATS.filter((f) => existing.includes(f) || formats.includes(f));
  const next = JSON.stringify(merged);
  if (next !== curShelf?.owned_formats) {
    db.prepare('UPDATE shelf SET owned_formats = ? WHERE book_id = ?').run(next, bookId);
  }
}

function detectDelimiter(input) {
  let commas = 0, semis = 0, quoted = false, atStart = true;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quoted) {
      if (c === '"' && input[i + 1] === '"') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"' && atStart) {
      quoted = true;
      atStart = false;
    } else if (c === ',') {
      commas++;
      atStart = true;
    } else if (c === ';') {
      semis++;
      atStart = true;
    } else if (c === '\n' || c === '\r') {
      break;
    } else {
      atStart = false;
    }
  }
  return semis > commas ? ';' : ',';
}

export function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  const input = text.replace(/^\uFEFF/, '');
  const sep = detectDelimiter(input);
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quoted) {
      if (c === '"' && input[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && cell === '') {
      quoted = true;
    } else if (c === sep) {
      row.push(cell); cell = '';
    } else if (c === '\r' || c === '\n') {
      if (c === '\r' && input[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else {
      cell += c;
    }
  }
  if (quoted) throw new HttpError(400, 'CSV malformado: aspas sem fechamento.');
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [header, ...body] = rows;
  if (!header) return [];
  return body
    .filter((r) => r.some((v) => v.trim()))
    .map((r) => Object.fromEntries(header.map((h, i) => [h.trim(), r[i] ?? ''])));
}

const norm = foldText;

function validIsoDate(y, m, d) {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function normalizeDate(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
  if (m) return validIsoDate(Number(m[1]), Number(m[2]), Number(m[3]));
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (m) return validIsoDate(Number(m[3]), Number(m[2]), Number(m[1]));
  return null;
}

export function safeTimestamp(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  const match = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z?$/);
  if (!match) return null;
  const [, y, m, d, hh, mm, ss, frac] = match;
  const parsed = Date.parse(`${y}-${m}-${d}T${hh}:${mm}:${ss}Z`);
  if (Number.isNaN(parsed)) return null;
  if (new Date(parsed).toISOString().slice(0, 19) !== `${y}-${m}-${d}T${hh}:${mm}:${ss}`) return null;
  const ms = frac !== undefined ? `.${frac.padEnd(3, '0').slice(0, 3)}` : '';
  return `${y}-${m}-${d} ${hh}:${mm}:${ss}${ms}`;
}

const DATE_TOKEN_RE = /(\d{4}[/-]\d{1,2}[/-]\d{1,2}|\d{1,2}[/-]\d{1,2}[/-]\d{4})/g;

// Parseia um intervalo de datas do StoryGraph (tanto "2024/01/02-2024/01/30" quanto ISO "2024-01-02 - 2024-01-30").
function parseSingleDateRange(raw) {
  const s = String(raw || '').trim();
  if (!s) return { start: null, end: null };
  const tokens = [...s.matchAll(DATE_TOKEN_RE)].map((m) => normalizeDate(m[1])).filter(Boolean);
  if (tokens.length >= 2) return { start: tokens[0], end: tokens[1] };
  if (tokens.length === 1) {
    // "2024/01/02-" indica leitura iniciada sem término; "-2024/01/30" ou data única indica término.
    return /[-–]\s*$/.test(s) ? { start: tokens[0], end: null } : { start: null, end: tokens[0] };
  }
  return { start: null, end: null };
}

// O StoryGraph separa múltiplas releituras por vírgula em "Dates Read".
function parseDateRanges(v) {
  return String(v || '')
    .split(',')
    .map(parseSingleDateRange)
    .filter((r) => r.start || r.end);
}

function parseRating(v) {
  const s = String(v ?? '').trim().replace(',', '.');
  if (!s) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0 || n > 5) return null;
  return Math.max(1, Math.min(10, Math.round(n * 2)));
}

const STATUS_MAP = {
  read: 'read',
  lido: 'read',
  lidos: 'read',
  'currently reading': 'reading',
  reading: 'reading',
  lendo: 'reading',
  relendo: 'reading',
  'em leitura': 'reading',
  'to read': 'want',
  want: 'want',
  'quero ler': 'want',
  'vou ler': 'want',
  desejado: 'want',
  desejados: 'want',
  'did not finish': 'dropped',
  dnf: 'dropped',
  abandoned: 'dropped',
  dropped: 'dropped',
  abandonei: 'dropped',
  abandonado: 'dropped',
  abandonados: 'dropped',
};

function parseShelfInfo(primary, secondary) {
  let status = null;
  let reread = 0;
  let liked = 0;
  const sources = [primary, secondary].filter(Boolean);
  for (const raw of sources) {
    const tokens = String(raw).split(/[,;|]/).map(norm).filter(Boolean);
    for (const token of tokens) {
      if (!status && STATUS_MAP[token]) status = STATUS_MAP[token];
      if (token === 'relendo' || token === 'releitura' || token === 'reread') reread = 1;
      if (token === 'favorito' || token === 'favoritos' || token === 'marcou') liked = 1;
    }
  }
  return { status, reread, liked };
}

const FORMAT_MAP = {
  paper: 'paper',
  papel: 'paper',
  paperback: 'paper',
  hardcover: 'paper',
  print: 'paper',
  fisico: 'paper',
  'capa comum': 'paper',
  'capa dura': 'paper',
  brochura: 'paper',
  ebook: 'ebook',
  'e book': 'ebook',
  digital: 'ebook',
  kindle: 'ebook',
  audio: 'audio',
  audiobook: 'audio',
  audiolivro: 'audio',
};

const parseFormat = (v) => FORMAT_MAP[norm(v)] || null;
const OWNED_MAP = {
  physical: 'physical',
  fisico: 'physical',
  papel: 'physical',
  paper: 'physical',
  ebook: 'ebook',
  'e book': 'ebook',
  kindle: 'ebook',
  epub: 'ebook',
  pdf: 'pdf',
  audio: 'audio',
  audiobook: 'audio',
  audiolivro: 'audio',
  cbz: 'cbz',
  cbr: 'cbz',
  'cbz cbr': 'cbz',
  subscription: 'subscription',
  assinatura: 'subscription',
};
function parseOwnedCell(v) {
  if (!v) return [];
  const set = new Set();
  for (const token of String(v).split(/[,;|]/).map(norm).filter(Boolean)) {
    if (OWNED_MAP[token]) set.add(OWNED_MAP[token]);
  }
  return ALL_OWNED_FORMATS.filter((f) => set.has(f));
}
const parseMediaTypeCell = (v) => {
  const n = norm(v);
  return (n === 'comic' || n === 'quadrinho' || n === 'hq' || n === 'gibi') ? 'comic' : 'book';
};
const parseBool = (v) => ['1', 'true', 'sim', 'yes', 's'].includes(norm(v)) ? 1 : 0;
const parsePositiveInt = (v) => {
  const n = Number(String(v ?? '').trim());
  return Number.isInteger(n) && n > 0 ? n : null;
};
const parseBookYear = (v) => {
  const n = parsePositiveInt(v);
  return n !== null && n <= maxBookYear() ? n : null;
};

// Remove apóstrofo inserido pelo próprio Orelha para neutralizar fórmulas em planilhas.
const unescapeCsvCell = (v) => {
  const s = String(v ?? '').trim();
  return /^'[=+\-@\t\r]/.test(s) ? s.slice(1) : s;
};

function rowLookup(row) {
  const byNorm = new Map(Object.entries(row).map(([k, v]) => [norm(k), v]));
  return (...names) => {
    for (const name of names) {
      const val = byNorm.get(name);
      if (val !== undefined && String(val).trim() !== '') return val;
    }
    return '';
  };
}

function firstValidIsbn(row, ...names) {
  const byNorm = new Map(Object.entries(row).map(([k, v]) => [norm(k), v]));
  for (const name of names) {
    const isbn = cleanIsbn(byNorm.get(name));
    if (isbn) return isbn;
  }
  return null;
}

function fromGoodreadsOrSkoob(r) {
  const shelf = parseShelfInfo(r['Exclusive Shelf'], r.Bookshelves);
  const review = unescapeCsvCell(r['My Review']);
  const readCount = Number(r['Read Count']) || 0;
  return {
    title: unescapeCsvCell(r.Title),
    authors: [r.Author, ...(r['Additional Authors'] || '').split(',')].map((a) => unescapeCsvCell(a)).filter(Boolean),
    isbn: cleanIsbn(r.ISBN13) || cleanIsbn(r.ISBN),
    pages: parsePositiveInt(r['Number of Pages']),
    year: parseBookYear(r['Original Publication Year']) || parseBookYear(r['Year Published']),
    status: shelf.status,
    rating: parseRating(r['My Rating']),
    finished_on: normalizeDate(r['Date Read']),
    started_on: null,
    review: review || null,
    spoilers: parseBool(r.Spoiler),
    reread: shelf.reread || (readCount > 1 ? 1 : 0),
    liked: shelf.liked,
    format: parseFormat(r.Binding),
  };
}

function fromStoryGraph(r) {
  const shelf = parseShelfInfo(r['Read Status']);
  const ranges = parseDateRanges(r['Dates Read']);
  const lastDate = normalizeDate(r['Last Date Read']);
  const review = unescapeCsvCell(r.Review);
  const readCount = Number(r['Read Count']) || 0;
  const rating = parseRating(r['Star Rating']);
  const format = parseFormat(r.Format);

  let logs = null;
  let startedOn = null;
  let finishedOn = lastDate;
  if (ranges.length > 1) {
    logs = ranges.map((rg, idx) => {
      const isLast = idx === ranges.length - 1;
      return {
        started_on: rg.start,
        finished_on: rg.end || (isLast ? lastDate : null),
        rating: isLast ? rating : null,
        review: isLast ? (review || null) : null,
        spoilers: 0,
        reread: idx > 0 ? 1 : 0,
        format,
      };
    });
    const last = logs.at(-1);
    startedOn = last.started_on;
    finishedOn = last.finished_on;
  } else if (ranges.length === 1) {
    startedOn = ranges[0].start;
    finishedOn = lastDate || ranges[0].end;
  }

  return {
    title: unescapeCsvCell(r.Title),
    authors: (r.Authors || '').split(',').map((a) => unescapeCsvCell(a)).filter(Boolean),
    isbn: cleanIsbn(r['ISBN/UID']),
    pages: null,
    year: null,
    status: shelf.status,
    // O StoryGraph aceita quartos de estrela; arredonda para a meia estrela mais próxima.
    rating,
    finished_on: finishedOn,
    started_on: startedOn,
    review: review || null,
    spoilers: 0,
    reread: readCount > 1 || ranges.length > 1 ? 1 : 0,
    liked: 0,
    format,
    logs,
  };
}

function fromPortugueseCsv(r) {
  const get = rowLookup(r);
  const shelf = parseShelfInfo(get('status', 'estante', 'prateleira', 'situacao'));
  const review = unescapeCsvCell(get('resenha', 'comentario', 'avaliacao texto', 'review'));
  const rawAuthors = get('autores', 'autor', 'autoria');
  const authorSep = rawAuthors.includes(';') ? ';' : ',';
  return {
    title: unescapeCsvCell(get('titulo', 'livro', 'nome')),
    authors: rawAuthors.split(authorSep).map((a) => unescapeCsvCell(a)).filter(Boolean),
    isbn: firstValidIsbn(r, 'isbn13', 'isbn 13', 'isbn', 'isbn10', 'isbn 10'),
    pages: parsePositiveInt(get('paginas', 'numero de paginas', 'num paginas')),
    year: parseBookYear(get('ano', 'ano publicacao', 'ano de publicacao')),
    status: shelf.status,
    rating: parseRating(get('nota', 'avaliacao', 'estrelas', 'minha nota')),
    finished_on: normalizeDate(get('terminado em', 'lido em', 'data de leitura', 'data leitura', 'data fim')),
    started_on: normalizeDate(get('comecado em', 'iniciado em', 'data inicio', 'data de inicio')),
    review: review || null,
    spoilers: parseBool(get('spoiler', 'spoilers')),
    reread: parseBool(get('releitura')) || shelf.reread,
    liked: parseBool(get('marcou', 'favorito', 'curtiu')) || shelf.liked,
    format: parseFormat(get('formato', 'tipo', 'midia')),
    media_type: parseMediaTypeCell(get('tipo de obra', 'media_type', 'media type')),
    owned_formats: parseOwnedCell(get('posse', 'tenho', 'owned', 'owned formats')),
    loan_borrower: unescapeCsvCell(get('emprestado para', 'borrower')) || null,
    loan_lent_on: normalizeDate(get('emprestado em', 'data emprestimo', 'data do emprestimo', 'lent on')),
    loan_notes: unescapeCsvCell(get('obs emprestimo', 'observacao emprestimo', 'nota emprestimo', 'loan notes')) || null,
  };
}

function detectFormat(rows) {
  const keys = Object.keys(rows[0] || {});
  const normKeys = new Set(keys.map(norm));
  if (keys.includes('Exclusive Shelf')) return { name: 'Goodreads', map: fromGoodreadsOrSkoob };
  if (keys.includes('Read Status')) return { name: 'StoryGraph', map: fromStoryGraph };
  if (normKeys.has('titulo') && normKeys.has('autores') && (normKeys.has('terminado em') || normKeys.has('marcou'))) {
    return { name: 'Orelha (CSV)', map: fromPortugueseCsv };
  }
  if (keys.includes('Title') && (keys.includes('Bookshelves') || (keys.includes('Author') && (keys.includes('My Rating') || keys.includes('ISBN') || keys.includes('ISBN13'))))) {
    return { name: 'Skoob', map: fromGoodreadsOrSkoob };
  }
  if (normKeys.has('titulo') && (normKeys.has('autor') || normKeys.has('autores'))) {
    return { name: 'Skoob', map: fromPortugueseCsv };
  }
  throw new HttpError(400, 'Não reconheci este arquivo. Use JSON/CSV do Orelha ou CSV do Skoob, Goodreads ou StoryGraph.');
}

const sameTitle = (a, b) => sameTitleShared(a, b, { preserveAccents: true });
const titlePrefixKey = (title) => titlePrefixShared(title, { preserveAccents: true });

function createBookIndex() {
  const byIsbn = new Map();
  const byPrefix = new Map();
  const add = (row) => {
    const isbnKey = isbnCanonicalKey(row.isbn);
    if (isbnKey && !byIsbn.has(isbnKey)) byIsbn.set(isbnKey, row);
    const key = titlePrefixKey(row.title);
    if (!key) return;
    const list = byPrefix.get(key) || [];
    list.push(row);
    byPrefix.set(key, list);
  };
  for (const row of db.prepare('SELECT id, title, authors, isbn, media_type FROM books').all()) add(row);
  const find = (item) => {
    const wantedType = item.media_type === 'comic' ? 'comic' : 'book';
    const itemIsbnKey = isbnCanonicalKey(item.isbn);
    if (itemIsbnKey && byIsbn.has(itemIsbnKey)) {
      const hit = byIsbn.get(itemIsbnKey);
      if ((hit.media_type || 'book') === wantedType) return hit.id;
    }
    const key = titlePrefixKey(item.title);
    if (!key) return null;
    const author = titleKey(item.authors?.[0] || '');
    const candidates = byPrefix.get(key) || [];
    return candidates.find((c) => {
      if ((c.media_type || 'book') !== wantedType) return false;
      const cIsbnKey = isbnCanonicalKey(c.isbn);
      if (itemIsbnKey && cIsbnKey && itemIsbnKey !== cIsbnKey) return false;
      const firstAuthor = titleKey((Array.isArray(c.authors) ? c.authors : parseJsonArray(c.authors))[0] || '');
      return sameTitle(c.title, item.title) && firstAuthor === author;
    })?.id ?? null;
  };
  return { add, find };
}

function sameLogContent(existing, incoming) {
  return (existing.finished_on ?? null) === (incoming.finished_on ?? null)
    && (existing.started_on ?? null) === (incoming.started_on ?? null)
    && (existing.rating ?? null) === (incoming.rating ?? null)
    && (existing.review ?? null) === (incoming.review ?? null)
    && Boolean(existing.reread) === Boolean(incoming.reread)
    && (existing.format ?? null) === (incoming.format ?? null);
}

export function importCsv(text) {
  const rows = parseCsv(text);
  if (!rows.length) throw new HttpError(400, 'O arquivo está vazio.');
  const { name, map } = detectFormat(rows);
  const result = { format: name, total: rows.length, books_added: 0, logs_added: 0, skipped: 0 };

  transaction(() => {
    const bookIndex = createBookIndex();
    // Snapshot dos logs anteriores à importação para fazer matching por import_key ou multiplicidade
    // (preserva edições locais em registros importados, releituras sem data e logs manuais).
    const preexistingLogsByBook = new Map();
    for (const row of db.prepare('SELECT id, book_id, finished_on, started_on, rating, review, reread, format, import_key FROM logs').all()) {
      const list = preexistingLogsByBook.get(row.book_id) || [];
      list.push(row);
      preexistingLogsByBook.set(row.book_id, list);
    }
    const usedLogIds = new Set();
    const keyOccurrences = new Map();

    for (const row of rows) {
      const item = map(row);
      const title = item.title?.trim().slice(0, 300);
      if (!title) { result.skipped++; continue; }
      const authors = (item.authors || []).map((a) => a.trim().slice(0, 120)).filter(Boolean);
      const review = item.review ? item.review.trim().slice(0, 20_000) : null;
      const finishedOn = item.finished_on;
      const startedOn = item.started_on && (!finishedOn || item.started_on <= finishedOn) ? item.started_on : null;
      const hasLog = Boolean(
        (item.logs && item.logs.length)
        || item.status === 'read' || finishedOn || item.rating || review
        || (name === 'Orelha (CSV)' && (item.reread || item.format)),
      );
      const effectiveStatus = item.status || (hasLog ? 'read' : null);

      const mediaType = item.media_type === 'comic' ? 'comic' : 'book';
      let bookId = bookIndex.find({ title, authors, isbn: item.isbn, media_type: mediaType });
      if (!bookId) {
        bookId = `b_${randomUUID().slice(0, 12)}`;
        db.prepare(`INSERT INTO books (id, title, authors, year, pages, isbn, cover_isbn, media_type, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'import')`)
          .run(bookId, title, JSON.stringify(authors), item.year, item.pages, item.isbn, item.isbn, mediaType);
        bookIndex.add({ id: bookId, title, authors, isbn: item.isbn, media_type: mediaType });
        result.books_added++;
      }
      db.prepare('INSERT INTO shelf (book_id) VALUES (?) ON CONFLICT(book_id) DO NOTHING').run(bookId);
      if (item.owned_formats?.length) mergeOwnedFormats(bookId, item.owned_formats);
      const loanBorrower = item.loan_borrower ? item.loan_borrower.trim().slice(0, 120) : null;
      if (loanBorrower) {
        const existingActive = db.prepare('SELECT id FROM loans WHERE book_id = ? AND returned_on IS NULL LIMIT 1').get(bookId);
        const alreadyReturned = item.loan_lent_on
          ? db.prepare('SELECT 1 FROM loans WHERE book_id = ? AND borrower = ? AND lent_on = ? AND returned_on IS NOT NULL LIMIT 1')
              .get(bookId, loanBorrower, item.loan_lent_on)
          : null;
        if (!existingActive && !alreadyReturned) {
          mergeOwnedFormats(bookId, ['physical']);
          const lentOn = item.loan_lent_on || new Date().toLocaleDateString('en-CA');
          const loanNotes = item.loan_notes ? item.loan_notes.trim().slice(0, 500) : null;
          db.prepare('INSERT INTO loans (book_id, borrower, lent_on, notes) VALUES (?, ?, ?, ?)')
            .run(bookId, loanBorrower, lentOn, loanNotes);
        }
      }
      if (effectiveStatus || item.liked) {
        // Quando a linha tem um registro de diário, startedOn pertence a esse registro e não à leitura em andamento.
        const shelfStartedOn = effectiveStatus === 'reading'
          ? ((!hasLog && startedOn) || new Date().toLocaleDateString('en-CA'))
          : null;
        db.prepare(`UPDATE shelf SET
            status = CASE
              WHEN ? = 'read' AND (status IS NULL OR status IN ('want', 'reading')) THEN 'read'
              ELSE COALESCE(status, ?)
            END,
            liked = MAX(liked, ?),
            started_on = CASE
              WHEN ? = 'read' AND status IN ('want', 'reading') THEN NULL
              WHEN COALESCE(status, ?) = 'reading' THEN COALESCE(started_on, ?)
              ELSE started_on
            END,
            current_page = CASE
              WHEN ? = 'read' AND status = 'reading' THEN NULL
              ELSE current_page
            END
          WHERE book_id = ?`)
          .run(effectiveStatus, effectiveStatus, item.liked ? 1 : 0, effectiveStatus, effectiveStatus, shelfStartedOn, effectiveStatus, bookId);
        if (effectiveStatus === 'dropped') {
          const curStatus = db.prepare('SELECT status FROM shelf WHERE book_id = ?').get(bookId)?.status;
          if (curStatus !== 'read' && !db.prepare('SELECT 1 FROM drops WHERE book_id = ? LIMIT 1').get(bookId)) {
            db.prepare('INSERT INTO drops (book_id, dropped_on, created_at) VALUES (?, NULL, NULL)').run(bookId);
          }
        }
      }
      if (hasLog) {
        const logEntries = item.logs?.length
          ? item.logs.map((entry) => {
              const eFin = entry.finished_on;
              const eStart = entry.started_on && (!eFin || entry.started_on <= eFin) ? entry.started_on : null;
              const eRev = entry.review ? entry.review.trim().slice(0, 20_000) : null;
              return {
                finished_on: eFin,
                started_on: eStart,
                rating: entry.rating ?? null,
                review: eRev,
                spoilers: entry.spoilers ? 1 : 0,
                reread: entry.reread ? 1 : 0,
                format: entry.format ?? null,
              };
            })
          : [{
              finished_on: finishedOn,
              started_on: startedOn,
              rating: item.rating,
              review,
              spoilers: item.spoilers ? 1 : 0,
              reread: item.reread ? 1 : 0,
              format: item.format ?? null,
            }];

        for (const incoming of logEntries) {
          const legacyKey = createHash('sha1').update(`${norm(title)}|${norm(authors[0] || '')}|${incoming.finished_on || ''}`).digest('hex');
          // Leituras sem data incluem traços que distinguem ocorrências vindas de arquivos diferentes
          // (sem incluir a nota, para preservar edições de estrelas feitas no Orelha).
          const baseKey = incoming.finished_on
            ? legacyKey
            : createHash('sha1').update(`${legacyKey}|${incoming.started_on || ''}|${incoming.reread}|${incoming.format || ''}|${norm(incoming.review || '')}`).digest('hex');
          // Conta ocorrências por livro para que a presença de outra edição no CSV não altere a chave.
          const occKey = `${bookId}|${baseKey}`;
          const occ = (keyOccurrences.get(occKey) || 0) + 1;
          keyOccurrences.set(occKey, occ);
          const importKey = occ === 1 ? baseKey : createHash('sha1').update(`${baseKey}#${occ}`).digest('hex');
          // Chave estável por edição: usada quando outra edição já ocupa importKey na tabela logs.
          const scopedKey = createHash('sha1').update(`${bookId}|${importKey}`).digest('hex');

          const candidates = preexistingLogsByBook.get(bookId) || [];
          const match = candidates.find((c) => !usedLogIds.has(c.id) && (c.import_key === importKey || c.import_key === scopedKey))
            || (occ === 1 && !incoming.finished_on
              ? candidates.find((c) => !usedLogIds.has(c.id) && c.import_key === legacyKey && Boolean(c.reread) === Boolean(incoming.reread))
              : null)
            || candidates.find((c) => !usedLogIds.has(c.id) && sameLogContent(c, incoming));
          if (match) {
            usedLogIds.add(match.id);
          } else {
            const keyTaken = (k) => !!db.prepare('SELECT 1 FROM logs WHERE import_key = ?').get(k);
            const safeKey = !keyTaken(importKey) ? importKey : !keyTaken(scopedKey) ? scopedKey : null;
            db.prepare(`INSERT INTO logs (book_id, finished_on, started_on, rating, review, spoilers, reread, format, import_key, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
              .run(bookId, incoming.finished_on, incoming.started_on, incoming.rating, incoming.review, incoming.spoilers, incoming.reread, incoming.format, safeKey, nextBookTimestamp(db, bookId));
            result.logs_added++;
          }
        }
      }
    }
  });
  enrichImported().catch((err) => console.warn(`Enriquecimento falhou: ${err.message}`));
  return result;
}

const VALID_STATUS = new Set(['want', 'reading', 'read', 'dropped']);
const VALID_FORMAT = new Set(['paper', 'ebook', 'audio']);
const VALID_COMIC_FORMAT = new Set(COMIC_FORMATS);
const VALID_COVER_FILE = /^up-[0-9a-f-]+\.(jpg|png|webp)$/;
const VALID_BOOK_ID = /^[A-Za-z0-9_.:-]{1,80}$/;

function parseJsonArray(v, { maxItem = 120, maxLen = Infinity } = {}) {
  const clean = (arr) => arr.map((x) => String(x ?? '').trim().slice(0, maxItem)).filter(Boolean).slice(0, maxLen);
  if (Array.isArray(v)) return clean(v);
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v);
      if (Array.isArray(parsed)) return clean(parsed);
    } catch { /* ignora */ }
  }
  return [];
}

function safeInt(v, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

const safeSourceKey = (v) => (typeof v === 'string' && /^kindle:[0-9a-f]{40}$/.test(v) ? v : null);

function safeRating(v) {
  return safeInt(v, { min: 1, max: 10 });
}

function safeCoverFile(v) {
  if (typeof v !== 'string' || !VALID_COVER_FILE.test(v)) return null;
  return existsSync(join(COVERS_DIR, v)) ? v : null;
}

function safeBookId(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return VALID_BOOK_ID.test(s) ? s : null;
}

function listKey(v) {
  if (typeof v === 'number' && Number.isInteger(v)) return String(v);
  if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 80);
  return null;
}

function groupBy(rows, keyFn) {
  const map = new Map();
  for (const row of rows) {
    const k = keyFn(row);
    if (k === null || k === undefined || k === '') continue;
    let list = map.get(k);
    if (!list) {
      list = [];
      map.set(k, list);
    }
    list.push(row);
  }
  return map;
}

export function importOrelhaJson(data) {
  if (!data || typeof data !== 'object' || data.app !== 'orelha' || !Array.isArray(data.books)) {
    throw new HttpError(400, 'Este JSON não parece ser um backup do Orelha.');
  }
  const result = {
    format: 'Orelha (JSON)',
    total: data.books.length,
    books_added: 0,
    logs_added: 0,
    progress_added: 0,
    quotes_added: 0,
    lists_added: 0,
    skipped: 0,
  };
  let needsEnrich = false;

  transaction(() => {
    // Snapshots indexados do banco antes da importação: garante O(N) em vez de O(N*M)
    // e preserva idempotência na reimportação do mesmo backup.
    const preexistingBooks = db.prepare('SELECT * FROM books').all();
    const preexistingBooksById = new Map(preexistingBooks.map((b) => [b.id, b]));
    const preexistingBooksByOl = new Map(preexistingBooks.filter((b) => b.ol_key).map((b) => [b.ol_key, b]));
    const preexistingBooksMeta = preexistingBooks.map((b) => ({
      row: b,
      mediaType: b.media_type === 'comic' ? 'comic' : 'book',
      isbnKey: isbnCanonicalKey(b.isbn),
      prefixKey: titlePrefixKey(b.title),
      firstAuthor: titleKey(parseJsonArray(b.authors)[0] || ''),
    }));
    const preexistingBooksByIsbn = groupBy(preexistingBooksMeta, (m) => m.isbnKey);
    const preexistingBooksByPrefix = groupBy(preexistingBooksMeta, (m) => m.prefixKey);

    const backupIds = new Set(data.books.map((b) => safeBookId(b?.id)).filter(Boolean));
    const backupOlKeys = new Set(data.books.map((b) => safeOlWorkKey(b?.ol_key)).filter(Boolean));
    const usedTargetBookIds = new Set();
    const bookIdMap = new Map();

    const preexistingLogsByBook = groupBy(db.prepare('SELECT * FROM logs').all(), (r) => r.book_id);
    const usedLogIds = new Set();
    const preexistingLoansByBook = groupBy(db.prepare('SELECT * FROM loans').all(), (r) => r.book_id);
    const usedLoanIds = new Set();
    const preexistingDropsByBook = groupBy(db.prepare('SELECT * FROM drops').all(), (r) => r.book_id);
    const usedDropIds = new Set();
    const preexistingProgressByBook = groupBy(db.prepare('SELECT * FROM progress').all(), (r) => r.book_id);
    const usedProgressIds = new Set();
    const preexistingQuotesByBook = groupBy(db.prepare('SELECT * FROM quotes').all(), (r) => r.book_id);
    const usedQuoteIds = new Set();
    const preexistingLists = db.prepare('SELECT * FROM lists').all();
    const usedListIds = new Set();

    for (const raw of data.books) {
      if (!raw || typeof raw !== 'object' || !String(raw.title || '').trim()) {
        result.skipped++;
        continue;
      }
      const title = String(raw.title).trim().slice(0, 300);
      const authors = parseJsonArray(raw.authors, { maxItem: 120 });
      const subjects = parseJsonArray(raw.subjects, { maxItem: 60, maxLen: 24 });
      const isbn = cleanIsbn(raw.isbn);
      const isbnKey = isbnCanonicalKey(isbn);
      const olKey = safeOlWorkKey(raw.ol_key);
      const oldId = safeBookId(raw.id);
      const subtitle = raw.subtitle ? String(raw.subtitle).trim().slice(0, 300) : null;
      const originalTitle = raw.original_title ? String(raw.original_title).trim().slice(0, 300) : null;
      const maxYear = maxBookYear();
      const year = safeInt(raw.year, { min: 1, max: maxYear });
      const pages = safeInt(raw.pages, { min: 1 });
      const coverId = safeInt(raw.cover_id, { min: 1 });
      const coverIsbn = cleanIsbn(raw.cover_isbn) || isbn;
      const coverFile = safeCoverFile(raw.cover_file);
      const color = typeof raw.color === 'string' && /^#[0-9a-f]{6}$/i.test(raw.color) ? raw.color : null;
      const description = raw.description ? String(raw.description).trim().slice(0, 10_000) : null;
      const userEdited = raw.user_edited ? 1 : 0;
      const detailsAt = typeof raw.details_at === 'string' ? raw.details_at.trim().slice(0, 40) : null;
      const createdAt = safeTimestamp(raw.created_at);
      const mediaType = raw.media_type === 'comic' ? 'comic' : 'book';
      const comicFormat = typeof raw.comic_format === 'string' && VALID_COMIC_FORMAT.has(raw.comic_format) ? raw.comic_format : null;
      const publisher = raw.publisher ? String(raw.publisher).trim().slice(0, 80) : null;
      const seriesName = raw.series_name ? String(raw.series_name).trim().slice(0, 160) : null;
      const seriesYear = safeInt(raw.series_year, { min: 1900, max: maxYear });
      const issueNumber = raw.issue_number ? String(raw.issue_number).trim().slice(0, 32) : null;
      const issuesCount = safeInt(raw.issues_count, { min: 1 });
      const currentIssue = safeInt(raw.current_issue, { min: 0 });
      const collects = raw.collects ? String(raw.collects).trim().slice(0, 300) : null;
      const creditsJson = typeof raw.credits_json === 'string' && raw.credits_json.trim() ? raw.credits_json.trim().slice(0, 2000) : null;
      const characters = parseJsonArray(raw.characters, { maxItem: 80, maxLen: 30 });
      const universe = raw.universe ? String(raw.universe).trim().slice(0, 80) : null;
      const gcdSeriesId = safeInt(raw.gcd_series_id, { min: 1 });
      const gcdIssueId = safeInt(raw.gcd_issue_id, { min: 1 });

      // Só casa contra livros preexistentes ainda não reivindicados e que não pertençam (por ID/ol_key) a outro item do backup.
      let existing = null;
      const takeIfFree = (row, { allowReservedId = false, allowReservedOl = false } = {}) => {
        if (!row || usedTargetBookIds.has(row.id)) return null;
        if (!allowReservedId && backupIds.has(row.id) && row.id !== oldId) return null;
        if (!allowReservedOl && row.ol_key && backupOlKeys.has(row.ol_key) && row.ol_key !== olKey) return null;
        return row;
      };
      if (oldId) existing = takeIfFree(preexistingBooksById.get(oldId), { allowReservedId: true, allowReservedOl: true });
      if (!existing && olKey) existing = takeIfFree(preexistingBooksByOl.get(olKey), { allowReservedOl: true });
      if (!existing && isbnKey) {
        const isbnCandidates = preexistingBooksByIsbn.get(isbnKey) || [];
        existing = isbnCandidates.find((m) => m.mediaType === mediaType && takeIfFree(m.row))?.row || null;
      }
      if (!existing) {
        const firstAuthor = titleKey(authors[0] || '');
        const prefixCandidates = preexistingBooksByPrefix.get(titlePrefixKey(title)) || [];
        existing = prefixCandidates.find((m) => {
          if (m.mediaType !== mediaType) return false;
          if (!takeIfFree(m.row)) return false;
          if (isbnKey && m.isbnKey && isbnKey !== m.isbnKey) return false;
          return sameTitle(m.row.title, title) && m.firstAuthor === firstAuthor;
        })?.row || null;
      }

      if (existing) {
        usedTargetBookIds.add(existing.id);
        if (oldId) bookIdMap.set(oldId, existing.id);
        if (existing.user_edited) {
          // Preserva todas as edições locais (inclusive campos limpos de propósito).
          if (coverFile && !existing.cover_file) {
            db.prepare('UPDATE books SET cover_file = ? WHERE id = ?').run(coverFile, existing.id);
          }
        } else if (userEdited) {
          // O banco local tinha apenas cache do catálogo; aplica a edição real do backup.
          db.prepare(`UPDATE books SET
              title = ?, title_is_pt = ?, original_title = COALESCE(?, original_title), subtitle = ?,
              authors = ?, year = ?, pages = ?, isbn = ?,
              cover_id = COALESCE(cover_id, ?), cover_isbn = ?,
              cover_file = COALESCE(cover_file, ?), color = COALESCE(?, color),
              description = ?, subjects = ?,
              media_type = ?, comic_format = ?, publisher = ?, series_name = ?, series_year = ?,
              issue_number = ?, issues_count = ?, current_issue = ?, collects = ?,
              credits_json = ?, characters = ?, universe = ?,
              gcd_series_id = COALESCE(?, gcd_series_id), gcd_issue_id = COALESCE(?, gcd_issue_id),
              user_edited = 1, details_at = COALESCE(?, details_at)
            WHERE id = ?`)
            .run(
              title, raw.title_is_pt ? 1 : 0, originalTitle, subtitle,
              JSON.stringify(authors), year, pages, isbn,
              coverId, coverIsbn, coverFile, color,
              description, JSON.stringify(subjects),
              mediaType, comicFormat, publisher, seriesName, seriesYear,
              issueNumber, issuesCount, currentIssue, collects,
              creditsJson, JSON.stringify(characters), universe,
              gcdSeriesId, gcdIssueId,
              detailsAt,
              existing.id,
            );
        } else {
          db.prepare(`UPDATE books SET
              subtitle = COALESCE(subtitle, ?),
              year = COALESCE(year, ?),
              pages = COALESCE(pages, ?),
              isbn = COALESCE(isbn, ?),
              cover_id = COALESCE(cover_id, ?),
              cover_isbn = COALESCE(cover_isbn, ?),
              cover_file = COALESCE(cover_file, ?),
              color = COALESCE(color, ?),
              description = COALESCE(description, ?),
              subjects = CASE WHEN subjects = '[]' THEN ? ELSE subjects END,
              media_type = CASE WHEN media_type = 'book' AND ? = 'comic' THEN 'comic' ELSE media_type END,
              comic_format = COALESCE(comic_format, ?),
              publisher = COALESCE(publisher, ?),
              series_name = COALESCE(series_name, ?),
              series_year = COALESCE(series_year, ?),
              issue_number = COALESCE(issue_number, ?),
              issues_count = COALESCE(issues_count, ?),
              current_issue = COALESCE(current_issue, ?),
              collects = COALESCE(collects, ?),
              credits_json = COALESCE(credits_json, ?),
              characters = CASE WHEN characters = '[]' THEN ? ELSE characters END,
              universe = COALESCE(universe, ?),
              gcd_series_id = COALESCE(gcd_series_id, ?),
              gcd_issue_id = COALESCE(gcd_issue_id, ?)
            WHERE id = ?`)
            .run(
              subtitle, year, pages, isbn, coverId, coverIsbn, coverFile, color, description, JSON.stringify(subjects),
              mediaType, comicFormat, publisher, seriesName, seriesYear, issueNumber, issuesCount, currentIssue,
              collects, creditsJson, JSON.stringify(characters), universe, gcdSeriesId, gcdIssueId,
              existing.id,
            );
        }
        continue;
      }

      const idTaken = oldId && db.prepare('SELECT 1 FROM books WHERE id = ?').get(oldId);
      const newId = oldId && !idTaken ? oldId : `b_${randomUUID().slice(0, 12)}`;
      const safeOlKey = olKey && !db.prepare('SELECT 1 FROM books WHERE ol_key = ?').get(olKey) ? olKey : null;
      const source = typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim().slice(0, 40) : 'import';
      db.prepare(`INSERT INTO books (
          id, ol_key, title, title_is_pt, original_title, subtitle, authors, year, pages,
          isbn, cover_id, cover_isbn, cover_file, color, description, subjects,
          media_type, comic_format, publisher, series_name, series_year, issue_number,
          issues_count, current_issue, collects, credits_json, characters, universe,
          gcd_series_id, gcd_issue_id, source, user_edited, details_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`)
        .run(
          newId, safeOlKey, title, raw.title_is_pt ? 1 : 0, originalTitle, subtitle,
          JSON.stringify(authors), year, pages, isbn, coverId, coverIsbn, coverFile, color,
          description, JSON.stringify(subjects),
          mediaType, comicFormat, publisher, seriesName, seriesYear, issueNumber,
          issuesCount, currentIssue, collects, creditsJson, JSON.stringify(characters), universe,
          gcdSeriesId, gcdIssueId, source, userEdited, detailsAt, createdAt,
        );
      usedTargetBookIds.add(newId);
      if (oldId) bookIdMap.set(oldId, newId);
      result.books_added++;
      if (source === 'import' && !safeOlKey && !detailsAt && !userEdited) needsEnrich = true;
    }

    const hasDrops = Array.isArray(data.drops);
    const rawShelf = Array.isArray(data.shelf) ? data.shelf : [];
    const backupHasOwnedFormats = rawShelf.some((s) => s && typeof s === 'object' && Object.prototype.hasOwnProperty.call(s, 'owned_formats'));
    const shelfFallbackDrops = [];
    const shelfLegacyDropped = [];
    for (const s of rawShelf) {
      const bookId = bookIdMap.get(safeBookId(s?.book_id));
      if (!bookId) { result.skipped++; continue; }
      const status = VALID_STATUS.has(s.status) ? s.status : null;
      const liked = s.liked ? 1 : 0;
      const currentPage = safeInt(s.current_page);
      const startedOn = normalizeDate(s.started_on);
      const owned = parseOwnedFormats(s.owned_formats);
      const demo = s.demo ? 1 : 0;
      const updatedAt = safeTimestamp(s.updated_at);
      const cur = db.prepare('SELECT * FROM shelf WHERE book_id = ?').get(bookId);
      if (!cur) {
        const allowRunning = status === 'reading' || status === 'dropped';
        db.prepare(`INSERT INTO shelf (book_id, status, liked, current_page, started_on, owned_formats, demo, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`)
          .run(bookId, status, liked, allowRunning ? currentPage : null, allowRunning ? startedOn : null, JSON.stringify(owned), demo, updatedAt);
      } else {
        const finalStatus = cur.status ?? status;
        const allowRunning = finalStatus === 'reading' || finalStatus === 'dropped';
        const curOwned = parseOwnedFormats(cur.owned_formats);
        const mergedOwned = ALL_OWNED_FORMATS.filter((f) => curOwned.includes(f) || owned.includes(f));
        db.prepare(`UPDATE shelf SET
            status = ?,
            liked = MAX(liked, ?),
            current_page = CASE WHEN ? THEN COALESCE(current_page, ?) ELSE current_page END,
            started_on = CASE WHEN ? THEN COALESCE(started_on, ?) ELSE started_on END,
            owned_formats = ?
          WHERE book_id = ?`)
          .run(finalStatus, liked, allowRunning ? 1 : 0, currentPage, allowRunning ? 1 : 0, startedOn, JSON.stringify(mergedOwned), bookId);
      }
      // Backups sem a coleção `drops` (formato anterior com `shelf[].dropped_on` ou legados sem data)
      // e backups com `drops` onde uma estante `dropped` ainda não tinha evento materializado.
      if (!hasDrops) {
        const shelfDroppedOn = normalizeDate(s.dropped_on);
        if (shelfDroppedOn) shelfFallbackDrops.push({ book_id: bookId, dropped_on: shelfDroppedOn, demo });
        else if (status === 'dropped') shelfFallbackDrops.push({ book_id: bookId, dropped_on: null, demo });
      } else if (status === 'dropped') {
        shelfLegacyDropped.push({ book_id: bookId, demo });
      }
    }

    for (const l of Array.isArray(data.logs) ? data.logs : []) {
      const bookId = bookIdMap.get(safeBookId(l?.book_id));
      if (!bookId) { result.skipped++; continue; }
      const finishedOn = normalizeDate(l.finished_on);
      const rawStarted = normalizeDate(l.started_on);
      const startedOn = rawStarted && (!finishedOn || rawStarted <= finishedOn) ? rawStarted : null;
      const rating = safeRating(l.rating);
      const review = l.review ? String(l.review).trim().slice(0, 20_000) : null;
      const spoilers = l.spoilers ? 1 : 0;
      const reread = l.reread ? 1 : 0;
      const format = VALID_FORMAT.has(l.format) ? l.format : null;
      const importKey = typeof l.import_key === 'string' && l.import_key.trim() ? l.import_key.trim().slice(0, 120) : null;
      const demo = l.demo ? 1 : 0;
      const createdAt = safeTimestamp(l.created_at);

      const bookLogs = preexistingLogsByBook.get(bookId) || [];
      const match = bookLogs.find((c) => {
        if (usedLogIds.has(c.id)) return false;
        if (importKey && c.import_key === importKey) return true;
        return (c.finished_on ?? null) === finishedOn
          && (c.started_on ?? null) === startedOn
          && (c.rating ?? null) === rating
          && (c.review ?? null) === review
          && Boolean(c.spoilers) === Boolean(spoilers)
          && Boolean(c.reread) === Boolean(reread)
          && (c.format ?? null) === format
          && (!createdAt || c.created_at === createdAt);
      });
      if (match) {
        usedLogIds.add(match.id);
        continue;
      }

      const safeKey = importKey && !db.prepare('SELECT 1 FROM logs WHERE import_key = ?').get(importKey) ? importKey : null;
      db.prepare(`INSERT INTO logs (book_id, finished_on, started_on, rating, review, spoilers, reread, format, import_key, demo, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(bookId, finishedOn, startedOn, rating, review, spoilers, reread, format, safeKey, demo, createdAt ?? nextBookTimestamp(db, bookId));
      result.logs_added++;
    }

    const incomingDrops = [];
    if (hasDrops) {
      const backupBooksWithDrops = new Set();
      for (const d of data.drops) {
        const bookId = bookIdMap.get(safeBookId(d?.book_id));
        const hasRawDate = d?.dropped_on !== null && d?.dropped_on !== undefined && String(d.dropped_on).trim() !== '';
        const droppedOn = hasRawDate ? normalizeDate(d.dropped_on) : null;
        if (!bookId || (hasRawDate && !droppedOn)) { result.skipped++; continue; }
        backupBooksWithDrops.add(bookId);
        incomingDrops.push({ bookId, droppedOn, demo: d.demo ? 1 : 0, createdAt: safeTimestamp(d.created_at), matched: false });
      }
      // Backup com `drops` mas estante `dropped` sem evento para aquele livro: preserva abandono sem data.
      for (const d of shelfLegacyDropped) {
        if (!backupBooksWithDrops.has(d.book_id)) {
          incomingDrops.push({ bookId: d.book_id, droppedOn: null, demo: d.demo, createdAt: null, matched: false });
        }
      }
    } else {
      for (const d of shelfFallbackDrops) {
        incomingDrops.push({ bookId: d.book_id, droppedOn: d.dropped_on, demo: d.demo, createdAt: null, matched: false });
      }
    }

    // Passo 1: reserva primeiro todas as correspondências exatas por (book_id, dropped_on, created_at).
    const sameDropKey = (item) => (c) => !usedDropIds.has(c.id) && (c.dropped_on ?? null) === item.droppedOn;
    for (const item of incomingDrops) {
      if (!item.createdAt) continue;
      const bookDrops = preexistingDropsByBook.get(item.bookId) || [];
      const exact = bookDrops.find((c) => sameDropKey(item)(c) && c.created_at === item.createdAt);
      if (exact) {
        usedDropIds.add(exact.id);
        item.matched = true;
      }
    }
    // Passo 2: eventos datados com horário explícito só podem casar com linhas locais sem horário (`created_at IS NULL`);
    // conciliá-los antes evita que uma entrada sem horário consuma esse candidato único.
    for (const item of incomingDrops) {
      if (item.matched || item.droppedOn === null || !item.createdAt) continue;
      const bookDrops = preexistingDropsByBook.get(item.bookId) || [];
      const match = bookDrops.find((c) => sameDropKey(item)(c) && !c.created_at);
      if (match) {
        usedDropIds.add(match.id);
        db.prepare('UPDATE drops SET created_at = ? WHERE id = ?').run(item.createdAt, match.id);
        match.created_at = item.createdAt;
        item.matched = true;
      }
    }
    // Passo 3: concilia as entradas restantes (sem horário ou legadas sem data) nas linhas livres, ou insere novas.
    for (const item of incomingDrops) {
      if (item.matched) continue;
      const bookDrops = preexistingDropsByBook.get(item.bookId) || [];
      const match = item.droppedOn === null || !item.createdAt
        ? bookDrops.find(sameDropKey(item))
        : null;
      if (match) {
        usedDropIds.add(match.id);
        if (item.createdAt && !match.created_at) {
          db.prepare('UPDATE drops SET created_at = ? WHERE id = ?').run(item.createdAt, match.id);
          match.created_at = item.createdAt;
        }
      } else {
        db.prepare('INSERT INTO drops (book_id, dropped_on, demo, created_at) VALUES (?, ?, ?, ?)')
          .run(item.bookId, item.droppedOn, item.demo, item.createdAt ?? null);
      }
    }

    const incomingProgress = [];
    for (const p of Array.isArray(data.progress) ? data.progress : []) {
      const bookId = bookIdMap.get(safeBookId(p?.book_id));
      const page = safeInt(p?.page);
      const onDay = normalizeDate(p?.on_day);
      if (!bookId || page === null || !onDay) { result.skipped++; continue; }
      const demo = p.demo ? 1 : 0;
      const seconds = safeInt(p.duration_seconds, { min: 1, max: 86_400 });
      const startPage = seconds === null ? null : safeInt(p.start_page);
      const createdAt = safeTimestamp(p.created_at);
      incomingProgress.push({ bookId, page, onDay, startPage, seconds, demo, createdAt, matched: false });
    }

    const sameProgressKey = (item) => (c) => !usedProgressIds.has(c.id)
      && c.page === item.page
      && c.on_day === item.onDay
      && (c.duration_seconds ?? null) === item.seconds;

    // Passo 1: reserva correspondências exatas com horário explícito.
    for (const item of incomingProgress) {
      if (!item.createdAt) continue;
      const bookProgress = preexistingProgressByBook.get(item.bookId) || [];
      const exact = bookProgress.find((c) => sameProgressKey(item)(c) && c.created_at === item.createdAt);
      if (exact) {
        usedProgressIds.add(exact.id);
        item.matched = true;
      }
    }
    // Passo 2: entradas com horário podem completar linhas legadas locais (created_at IS NULL).
    for (const item of incomingProgress) {
      if (item.matched || !item.createdAt) continue;
      const bookProgress = preexistingProgressByBook.get(item.bookId) || [];
      const match = bookProgress.find((c) => sameProgressKey(item)(c) && !c.created_at);
      if (match) {
        usedProgressIds.add(match.id);
        db.prepare('UPDATE progress SET created_at = ? WHERE id = ?').run(item.createdAt, match.id);
        match.created_at = item.createdAt;
        item.matched = true;
      }
    }
    // Passo 3: concilia entradas sem horário nas linhas livres ou insere as novas.
    for (const item of incomingProgress) {
      if (item.matched) continue;
      const bookProgress = preexistingProgressByBook.get(item.bookId) || [];
      const match = !item.createdAt ? bookProgress.find(sameProgressKey(item)) : null;
      if (match) {
        usedProgressIds.add(match.id);
      } else {
        db.prepare('INSERT INTO progress (book_id, page, on_day, start_page, duration_seconds, demo, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(item.bookId, item.page, item.onDay, item.startPage, item.seconds, item.demo, item.createdAt);
        result.progress_added++;
      }
    }

    for (const q of Array.isArray(data.quotes) ? data.quotes : []) {
      const bookId = bookIdMap.get(safeBookId(q?.book_id));
      const text = q?.text ? String(q.text).trim().slice(0, 5000) : '';
      const page = safeInt(q?.page);
      if (!bookId || !text) { result.skipped++; continue; }
      const demo = q.demo ? 1 : 0;
      const createdAt = safeTimestamp(q.created_at);
      const sourceKey = safeSourceKey(q.source_key);
      const sameSource = sourceKey && db.prepare('SELECT id FROM quotes WHERE source_key = ?').get(sourceKey);
      const bookQuotes = preexistingQuotesByBook.get(bookId) || [];
      const match = sameSource || bookQuotes.find((c) => !usedQuoteIds.has(c.id) && c.text === text && (c.page ?? null) === page);
      if (match) {
        usedQuoteIds.add(match.id);
        if (sourceKey && !sameSource) db.prepare('UPDATE quotes SET source_key = COALESCE(source_key, ?) WHERE id = ?').run(sourceKey, match.id);
      } else {
        db.prepare(`INSERT INTO quotes (book_id, text, page, source_key, demo, created_at)
          VALUES (?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`).run(bookId, text, page, sourceKey, demo, createdAt);
        result.quotes_added++;
      }
    }

    for (const d of Array.isArray(data.dismissed_quotes) ? data.dismissed_quotes : []) {
      const key = safeSourceKey(d?.source_key);
      if (key) db.prepare('INSERT INTO dismissed_quotes (source_key) VALUES (?) ON CONFLICT DO NOTHING').run(key);
    }

    const listIdMap = new Map();
    const mergedListIds = new Set();
    const rawLists = Array.isArray(data.lists) ? data.lists : [];
    const preexistingListsById = new Map(preexistingLists.map((l) => [l.id, l]));
    const reservedListIds = new Set();
    const titleCounts = new Map();
    const sameListMeta = (a, b) => a.title.toLowerCase() === b.title.toLowerCase()
      && (a.description ?? null) === (b.description ?? null)
      && Boolean(a.ranked) === Boolean(b.ranked);

    for (const l of rawLists) {
      const t = l?.title ? String(l.title).trim().toLowerCase() : '';
      if (t) titleCounts.set(t, (titleCounts.get(t) || 0) + 1);
      const srcInt = safeInt(l?.id, { min: 1 });
      const surviving = srcInt ? preexistingListsById.get(srcInt) : null;
      if (surviving && t && sameListMeta(surviving, { title: t, description: l.description ? String(l.description).trim().slice(0, 1000) : null, ranked: l.ranked })) {
        reservedListIds.add(srcInt);
      }
    }

    for (const l of rawLists) {
      const title = l?.title ? String(l.title).trim().slice(0, 120) : '';
      if (!title) { result.skipped++; continue; }
      const desc = l.description ? String(l.description).trim().slice(0, 1000) : null;
      const ranked = l.ranked ? 1 : 0;
      const demo = l.demo ? 1 : 0;
      const createdAt = safeTimestamp(l.created_at);
      const srcKey = listKey(l.id);
      const srcInt = safeInt(l.id, { min: 1 });
      const meta = { title, description: desc, ranked };

      const takeListIfFree = (c, allowReserved = false) => {
        if (!c || usedListIds.has(c.id)) return null;
        if (!allowReserved && reservedListIds.has(c.id) && c.id !== srcInt) return null;
        return c;
      };

      let match = null;
      if (srcInt && reservedListIds.has(srcInt)) {
        match = takeListIfFree(preexistingListsById.get(srcInt), true);
      }
      if (!match) {
        match = preexistingLists.find((c) => takeListIfFree(c)
          && sameListMeta(c, meta)
          && (!createdAt || c.created_at === createdAt)) || null;
      }
      if (!match && (titleCounts.get(title.toLowerCase()) || 0) === 1) {
        match = preexistingLists.find((c) => takeListIfFree(c) && sameListMeta(c, meta)) || null;
      }

      if (match) {
        usedListIds.add(match.id);
        mergedListIds.add(match.id);
        if (srcKey !== null) listIdMap.set(srcKey, match.id);
      } else {
        const idFree = srcInt && !db.prepare('SELECT 1 FROM lists WHERE id = ?').get(srcInt);
        const { lastInsertRowid } = idFree
          ? db.prepare(`INSERT INTO lists (id, title, description, ranked, demo, created_at)
              VALUES (?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`).run(srcInt, title, desc, ranked, demo, createdAt)
          : db.prepare(`INSERT INTO lists (title, description, ranked, demo, created_at)
              VALUES (?, ?, ?, ?, COALESCE(?, datetime('now')))`).run(title, desc, ranked, demo, createdAt);
        const newListId = Number(lastInsertRowid);
        usedListIds.add(newListId);
        if (srcKey !== null) listIdMap.set(srcKey, newListId);
        result.lists_added++;
      }
    }

    const nextPosByList = new Map();
    for (const listId of mergedListIds) {
      const maxPos = db.prepare('SELECT COALESCE(MAX(position), -1) AS m FROM list_items WHERE list_id = ?').get(listId).m;
      nextPosByList.set(listId, maxPos + 1);
    }

    const emCasaListIds = new Set();
    for (const l of rawLists) {
      const title = l?.title ? String(l.title).trim().slice(0, 120) : '';
      if (!title) continue;
      if (!l.demo && title.toLowerCase() === 'em casa') {
        const mapped = listIdMap.get(listKey(l.id));
        if (mapped) emCasaListIds.add(mapped);
      }
    }
    const emCasaImportedBookIds = new Set();
    const rawItems = Array.isArray(data.list_items) ? [...data.list_items] : [];
    rawItems.sort((a, b) => (safeInt(a?.position) ?? 0) - (safeInt(b?.position) ?? 0));
    for (const item of rawItems) {
      const srcList = listKey(item?.list_id);
      const listId = srcList !== null ? listIdMap.get(srcList) : null;
      const bookId = bookIdMap.get(safeBookId(item?.book_id));
      if (!listId || !bookId) { result.skipped++; continue; }
      if (emCasaListIds.has(listId)) emCasaImportedBookIds.add(bookId);
      let pos = safeInt(item.position) ?? 0;
      if (mergedListIds.has(listId)) {
        const exists = db.prepare('SELECT 1 FROM list_items WHERE list_id = ? AND book_id = ?').get(listId, bookId);
        if (exists) continue;
        pos = nextPosByList.get(listId);
        nextPosByList.set(listId, pos + 1);
      }
      db.prepare('INSERT INTO list_items (list_id, book_id, position) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
        .run(listId, bookId, pos);
    }

    // Backups antigos (sem a coluna `owned_formats` em `shelf`): aplica posse física aos livros importados na lista "Em casa".
    if (!backupHasOwnedFormats && emCasaImportedBookIds.size > 0) {
      for (const bookId of emCasaImportedBookIds) mergeOwnedFormats(bookId, ['physical']);
    }

    for (const f of Array.isArray(data.favorites) ? data.favorites : []) {
      const slot = safeInt(f?.slot, { min: 1, max: 4 });
      const bookId = bookIdMap.get(safeBookId(f?.book_id));
      if (!slot || !bookId) { result.skipped++; continue; }
      const demo = f.demo ? 1 : 0;
      const slotTaken = db.prepare('SELECT 1 FROM favorites WHERE slot = ?').get(slot);
      const bookTaken = db.prepare('SELECT 1 FROM favorites WHERE book_id = ?').get(bookId);
      if (!slotTaken && !bookTaken) {
        db.prepare('INSERT INTO favorites (slot, book_id, demo) VALUES (?, ?, ?)').run(slot, bookId, demo);
      }
    }

    const preexistingCollections = db.prepare('SELECT * FROM collections').all();
    const rawCollections = Array.isArray(data.collections) ? data.collections : [];
    const backupExternalKeys = new Set(
      rawCollections
        .map((c) => (typeof c?.external_key === 'string' && c.external_key.trim() ? c.external_key.trim().slice(0, 80) : null))
        .filter(Boolean),
    );
    const usedColIds = new Set();
    const colIdMap = new Map();
    const mergedColIds = new Set();
    for (const c of rawCollections) {
      const title = c?.title ? String(c.title).trim().slice(0, 120) : '';
      if (!title) { result.skipped++; continue; }
      const desc = c.description ? String(c.description).trim().slice(0, 1000) : null;
      const author = c.author ? String(c.author).trim().slice(0, 120) : null;
      const source = ['manual', 'wikidata', 'openlibrary'].includes(c.source) ? c.source : 'manual';
      const externalKey = typeof c.external_key === 'string' && c.external_key.trim() ? c.external_key.trim().slice(0, 80) : null;
      const dismissedKeys = parseJsonArray(c.dismissed_keys, { maxItem: 120 });
      const demo = c.demo ? 1 : 0;
      const checkedAt = safeTimestamp(c.checked_at);
      const createdAt = safeTimestamp(c.created_at);
      const srcKey = listKey(c.id);
      const srcInt = safeInt(c.id, { min: 1 });

      let match = (externalKey && preexistingCollections.find((x) => !usedColIds.has(x.id) && x.external_key === externalKey)) || null;
      if (!match) {
        match = preexistingCollections.find((x) => {
          if (usedColIds.has(x.id)) return false;
          // Não funde coleções com external_key diferentes, nem rouba uma coleção vinculada reservada no backup.
          if (externalKey && x.external_key && x.external_key !== externalKey) return false;
          if (!externalKey && x.external_key && backupExternalKeys.has(x.external_key)) return false;
          return x.title.toLowerCase() === title.toLowerCase() && (x.author ?? null) === author;
        }) || null;
      }
      if (match) {
        usedColIds.add(match.id);
        mergedColIds.add(match.id);
        const curDismissed = parseJsonArray(match.dismissed_keys, { maxItem: 120 });
        const mergedDismissed = [...new Set([...curDismissed, ...dismissedKeys])];
        const canAdoptExtKey = externalKey && !match.external_key && !db.prepare('SELECT 1 FROM collections WHERE external_key = ?').get(externalKey);
        db.prepare(`UPDATE collections SET
            external_key = COALESCE(external_key, ?),
            source = CASE WHEN ? THEN ? ELSE source END,
            dismissed_keys = ?
          WHERE id = ?`).run(canAdoptExtKey ? externalKey : null, canAdoptExtKey ? 1 : 0, source, JSON.stringify(mergedDismissed), match.id);
        if (srcKey !== null) colIdMap.set(srcKey, match.id);
      } else {
        const idFree = srcInt && !db.prepare('SELECT 1 FROM collections WHERE id = ?').get(srcInt);
        const safeExt = externalKey && !db.prepare('SELECT 1 FROM collections WHERE external_key = ?').get(externalKey) ? externalKey : null;
        const { lastInsertRowid } = idFree
          ? db.prepare(`INSERT INTO collections (id, title, description, source, external_key, author, dismissed_keys, demo, checked_at, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`).run(srcInt, title, desc, source, safeExt, author, JSON.stringify(dismissedKeys), demo, checkedAt, createdAt)
          : db.prepare(`INSERT INTO collections (title, description, source, external_key, author, dismissed_keys, demo, checked_at, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`).run(title, desc, source, safeExt, author, JSON.stringify(dismissedKeys), demo, checkedAt, createdAt);
        const newId = Number(lastInsertRowid);
        usedColIds.add(newId);
        if (srcKey !== null) colIdMap.set(srcKey, newId);
      }
    }

    const nextPosByCol = new Map();
    for (const colId of mergedColIds) {
      const maxPos = db.prepare('SELECT COALESCE(MAX(position), -1) AS m FROM collection_items WHERE collection_id = ?').get(colId).m;
      nextPosByCol.set(colId, maxPos + 1);
    }
    const rawColItems = Array.isArray(data.collection_items) ? [...data.collection_items] : [];
    rawColItems.sort((a, b) => (safeInt(a?.position) ?? 0) - (safeInt(b?.position) ?? 0));
    for (const item of rawColItems) {
      const srcCol = listKey(item?.collection_id);
      const colId = srcCol !== null ? colIdMap.get(srcCol) : null;
      const bookId = bookIdMap.get(safeBookId(item?.book_id));
      if (!colId || !bookId) { result.skipped++; continue; }
      const volLabel = item.volume_label ? String(item.volume_label).trim().slice(0, 24) : null;
      const volKey = item.volume_key ? String(item.volume_key).trim().slice(0, 120) : null;
      let pos = safeInt(item.position) ?? 0;
      if (mergedColIds.has(colId)) {
        const exists = db.prepare('SELECT 1 FROM collection_items WHERE collection_id = ? AND book_id = ?').get(colId, bookId);
        if (exists) {
          if (volKey) {
            db.prepare('UPDATE collection_items SET volume_key = COALESCE(volume_key, ?) WHERE collection_id = ? AND book_id = ?').run(volKey, colId, bookId);
          }
          continue;
        }
        pos = nextPosByCol.get(colId);
        nextPosByCol.set(colId, pos + 1);
      }
      db.prepare('INSERT INTO collection_items (collection_id, book_id, position, volume_label, volume_key) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
        .run(colId, bookId, pos, volLabel, volKey);
    }

    importSettings(data.settings);

    const incomingLoans = [];
    for (const ln of Array.isArray(data.loans) ? data.loans : []) {
      const bookId = bookIdMap.get(safeBookId(ln?.book_id));
      const borrower = ln?.borrower ? String(ln.borrower).trim().slice(0, 120) : '';
      const lentOn = normalizeDate(ln?.lent_on);
      const hasRawReturned = ln?.returned_on !== null && ln?.returned_on !== undefined && String(ln.returned_on).trim() !== '';
      const returnedOn = hasRawReturned ? normalizeDate(ln.returned_on) : null;
      if (!bookId || !borrower || !lentOn || (hasRawReturned && !returnedOn) || (returnedOn && returnedOn < lentOn)) {
        result.skipped++;
        continue;
      }
      const notes = ln?.notes != null ? (String(ln.notes).trim().slice(0, 500) || null) : null;
      const demo = ln.demo ? 1 : 0;
      const createdAt = safeTimestamp(ln.created_at);
      incomingLoans.push({ bookId, borrower, lentOn, returnedOn, notes, demo, createdAt, matched: false });
    }

    // Passo 1: reserva correspondências exatas antes do casamento por identidade.
    for (const item of incomingLoans) {
      const bookLoans = preexistingLoansByBook.get(item.bookId) || [];
      const exact = bookLoans.find((c) => !usedLoanIds.has(c.id)
        && c.borrower === item.borrower
        && c.lent_on === item.lentOn
        && (c.returned_on ?? null) === item.returnedOn
        && (c.notes ?? null) === item.notes
        && (!item.createdAt || c.created_at === item.createdAt));
      if (exact) {
        usedLoanIds.add(exact.id);
        item.matched = true;
      }
    }

    // Passo 2a: casa primeiro por (borrower, lent_on) (inclui backups sem created_at e evita roubar empates do mesmo segundo).
    for (const item of incomingLoans) {
      if (item.matched) continue;
      const bookLoans = preexistingLoansByBook.get(item.bookId) || [];
      const sameLoan = bookLoans.find((c) => !usedLoanIds.has(c.id)
        && c.borrower === item.borrower
        && c.lent_on === item.lentOn
        && (!item.createdAt || c.created_at === item.createdAt));
      if (sameLoan) {
        usedLoanIds.add(sameLoan.id);
        item.matched = true;
      }
    }

    // Passo 2b: quando item.createdAt existe, casa por created_at no mesmo livro (borrower/lent_on editados localmente).
    // Em empate de segundo, prefere primeiro quem também bate em borrower ou lent_on.
    for (const requireFieldMatch of [true, false]) {
      for (const item of incomingLoans) {
        if (item.matched || !item.createdAt) continue;
        const bookLoans = preexistingLoansByBook.get(item.bookId) || [];
        const sameCreated = bookLoans.find((c) => !usedLoanIds.has(c.id)
          && c.created_at === item.createdAt
          && (!requireFieldMatch || c.borrower === item.borrower || c.lent_on === item.lentOn));
        if (sameCreated) {
          usedLoanIds.add(sameCreated.id);
          item.matched = true;
        }
      }
    }

    // Passo 3: insere apenas os empréstimos realmente novos.
    for (const item of incomingLoans) {
      if (item.matched) continue;
      if (item.returnedOn === null) {
        const active = db.prepare('SELECT 1 FROM loans WHERE book_id = ? AND returned_on IS NULL LIMIT 1').get(item.bookId);
        if (active) {
          result.skipped++;
          continue;
        }
        mergeOwnedFormats(item.bookId, ['physical']);
      }
      db.prepare(`INSERT INTO loans (book_id, borrower, lent_on, returned_on, notes, demo, created_at)
        VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`)
        .run(item.bookId, item.borrower, item.lentOn, item.returnedOn, item.notes, item.demo, item.createdAt);
    }

    // Restaura guias de leitura de quadrinhos de forma idempotente.
    const rawGuides = Array.isArray(data.reading_guides) ? data.reading_guides : [];
    const preexistingGuides = db.prepare('SELECT * FROM reading_guides').all();
    const usedGuideIds = new Set();
    const guideIdMap = new Map();
    const mergedGuideIds = new Set();
    for (const g of rawGuides) {
      const title = g?.title ? String(g.title).trim().slice(0, 140) : '';
      if (!title) { result.skipped++; continue; }
      const slug = typeof g.slug === 'string' && g.slug.trim() ? g.slug.trim().slice(0, 80) : null;
      const subtitle = g.subtitle ? String(g.subtitle).trim().slice(0, 160) : null;
      const desc = g.description ? String(g.description).trim().slice(0, 1000) : null;
      const publisher = g.publisher ? String(g.publisher).trim().slice(0, 80) : null;
      const creator = g.creator ? String(g.creator).trim().slice(0, 140) : null;
      const characters = parseJsonArray(g.characters, { maxItem: 80, maxLen: 30 });
      const source = ['manual', 'preset', 'cbl', 'gcd'].includes(g.source) ? g.source : 'manual';
      const demo = g.demo ? 1 : 0;
      const createdAt = safeTimestamp(g.created_at);
      const srcKey = listKey(g.id);

      const match = (slug && preexistingGuides.find((x) => !usedGuideIds.has(x.id) && x.slug === slug))
        || preexistingGuides.find((x) => !usedGuideIds.has(x.id) && x.title.toLowerCase() === title.toLowerCase() && x.source === source)
        || null;
      if (match) {
        usedGuideIds.add(match.id);
        mergedGuideIds.add(match.id);
        if (srcKey !== null) guideIdMap.set(srcKey, match.id);
      } else {
        const safeSlug = slug && !db.prepare('SELECT 1 FROM reading_guides WHERE slug = ?').get(slug) ? slug : null;
        const { lastInsertRowid } = db.prepare(`INSERT INTO reading_guides
            (slug, title, subtitle, description, publisher, creator, characters, source, demo, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`)
          .run(safeSlug, title, subtitle, desc, publisher, creator, JSON.stringify(characters), source, demo, createdAt);
        const newId = Number(lastInsertRowid);
        usedGuideIds.add(newId);
        if (srcKey !== null) guideIdMap.set(srcKey, newId);
      }
    }

    const rawGuideItems = Array.isArray(data.reading_guide_items) ? [...data.reading_guide_items] : [];
    rawGuideItems.sort((a, b) => (safeInt(a?.position) ?? 0) - (safeInt(b?.position) ?? 0));
    for (const it of rawGuideItems) {
      const srcGuide = listKey(it?.guide_id);
      const guideId = srcGuide !== null ? guideIdMap.get(srcGuide) : null;
      const series = it?.series_name ? String(it.series_name).trim().slice(0, 160) : '';
      const issueNum = it?.issue_number ? String(it.issue_number).trim().slice(0, 24) : '';
      if (!guideId || !series || !issueNum) { result.skipped++; continue; }
      const pos = safeInt(it.position) ?? 0;
      const arc = it.arc ? String(it.arc).trim().slice(0, 120) : null;
      const arcOrder = safeInt(it.arc_order, { min: 0 }) ?? 0;
      const seriesYear = safeInt(it.series_year, { min: 1900, max: maxBookYear() });
      const title = it.title ? String(it.title).trim().slice(0, 200) : null;
      const collectedIn = it.collected_in ? String(it.collected_in).trim().slice(0, 160) : null;
      const optional = it.optional ? 1 : 0;
      const note = it.note ? String(it.note).trim().slice(0, 240) : null;
      const bookId = it.book_id ? (bookIdMap.get(safeBookId(it.book_id)) ?? null) : null;
      const readAt = normalizeDate(it.read_at);
      const rating = safeRating(it.rating);
      const gcdSeriesId = safeInt(it.gcd_series_id, { min: 1 });
      const gcdIssueId = safeInt(it.gcd_issue_id, { min: 1 });

      if (mergedGuideIds.has(guideId)) {
        const exists = db.prepare(`SELECT id, read_at, rating, book_id FROM reading_guide_items
          WHERE guide_id = ? AND lower(series_name) = lower(?) AND issue_number = ? AND COALESCE(series_year, 0) = COALESCE(?, 0) LIMIT 1`)
          .get(guideId, series, issueNum, seriesYear);
        if (exists) {
          db.prepare(`UPDATE reading_guide_items SET
              read_at = COALESCE(read_at, ?),
              rating = COALESCE(rating, ?),
              book_id = COALESCE(book_id, ?)
            WHERE id = ?`).run(readAt, rating, bookId, exists.id);
          continue;
        }
      }
      db.prepare(`INSERT INTO reading_guide_items
          (guide_id, position, arc, arc_order, series_name, series_year, issue_number, title, collected_in, optional, note, book_id, read_at, rating, gcd_series_id, gcd_issue_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(guideId, pos, arc, arcOrder, series, seriesYear, issueNum, title, collectedIn, optional, note, bookId, readAt, rating, gcdSeriesId, gcdIssueId);
    }
  });

  if (needsEnrich) enrichImported().catch((err) => console.warn(`Enriquecimento falhou: ${err.message}`));
  return result;
}

export function importData(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  if (!clean.trim()) throw new HttpError(400, 'O arquivo está vazio.');
  if (clean.trimStart().startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(clean);
    } catch {
      throw new HttpError(400, 'Arquivo JSON inválido.');
    }
    return importOrelhaJson(parsed);
  }
  if (isKindleClippings(clean)) {
    const result = importKindle(clean);
    if (result.books_added) enrichImported().catch((err) => console.warn(`Enriquecimento falhou: ${err.message}`));
    return result;
  }
  return importCsv(clean);
}

// Busca capa, ano e páginas na Open Library aos poucos, para não martelar a API.
let enriching = false;

export function catalogueCover(book, docs) {
  const title = norm(book.title);
  const authors = parseJsonArray(book.authors).map((a) => norm(a).split(' ').at(-1));
  return docs.find((d) => d.cover_id && norm(d.title) === title &&
    d.authors.some((a) => authors.some((surname) => surname.length >= 4 && norm(a).split(' ').includes(surname))));
}

function matchImportedDoc(book, authors, docs) {
  const bookIsbnKey = isbnCanonicalKey(book.isbn);
  if (bookIsbnKey) {
    // Busca por ISBN: prioriza resultado com ol_key cujo ISBN bate; se só veio BrasilAPI (ol_key null), aproveita.
    const olHit = docs.find((d) => d.ol_key && (!d.isbn || isbnCanonicalKey(d.isbn) === bookIsbnKey));
    if (olHit) return olHit;
    const brHit = docs.find((d) => d.source === 'brasilapi' && (!d.isbn || isbnCanonicalKey(d.isbn) === bookIsbnKey));
    if (brHit) return brHit;
    return null;
  }
  return docs.find((d) => {
    if (!d.ol_key) return false;
    const titleMatches = sameTitleShared(d.title, book.title)
      || (d.original_title && sameTitleShared(d.original_title, book.title));
    if (!titleMatches) return false;
    return authorsMatch(d.authors, authors);
  }) || null;
}

export async function enrichImported({ delayMs = 1200 } = {}) {
  if (enriching || process.env.ORELHA_NO_ENRICH) return;
  enriching = true;
  const pause = () => (delayMs > 0 ? new Promise((r) => setTimeout(r, delayMs)) : Promise.resolve());
  try {
    for (;;) {
      const book = db.prepare(`SELECT * FROM books WHERE details_at IS NULL AND (
        (source = 'import' AND ol_key IS NULL) OR
        (source = 'catalogue' AND cover_id IS NULL AND cover_file IS NULL AND cover_isbn IS NULL)
      ) LIMIT 1`).get();
      if (!book) break;
      try {
        const authors = parseJsonArray(book.authors);
        const query = book.isbn || `${book.title.split(/[:(]/)[0]} ${authors[0] || ''}`.trim();
        const docs = query ? await ol.searchBooks(query, { appleBooks: false }) : [];
        if (book.source === 'catalogue') {
          const doc = catalogueCover(book, docs);
          db.prepare(`UPDATE books SET cover_id = ?, details_at = datetime('now') WHERE id = ?
            AND cover_file IS NULL AND cover_id IS NULL`).run(doc?.cover_id ?? null, book.id);
          await pause();
          continue;
        }
        const candidate = matchImportedDoc(book, authors, docs);
        const olKeyFree = candidate?.ol_key
          ? !db.prepare('SELECT 1 FROM books WHERE ol_key = ?').get(candidate.ol_key)
          : false;
        const doc = candidate && (!candidate.ol_key || olKeyFree) ? candidate : null;
        const nowIso = new Date().toISOString();
        const nextOlKey = doc?.ol_key ?? null;
        // Condiciona no SQL a user_edited = 0: não sobrescreve ol_key nem metadados de livros editados,
        // mas ainda preenche cover_id ausente via COALESCE(cover_id, ?).
        db.prepare(`UPDATE books SET
            ol_key = CASE WHEN user_edited = 0 THEN ? ELSE ol_key END,
            cover_id = COALESCE(cover_id, ?),
            cover_isbn = COALESCE(cover_isbn, ?),
            pages = CASE WHEN user_edited = 0 THEN COALESCE(pages, ?) ELSE pages END,
            year = CASE WHEN user_edited = 0 THEN COALESCE(year, ?) ELSE year END,
            isbn = CASE WHEN user_edited = 0 THEN COALESCE(isbn, ?) ELSE isbn END,
            description = CASE WHEN user_edited = 0 THEN COALESCE(description, ?) ELSE description END,
            subjects = CASE WHEN user_edited = 0 AND subjects = '[]' THEN ? ELSE subjects END,
            details_at = CASE WHEN user_edited = 0 AND ? IS NOT NULL THEN NULL ELSE ? END
          WHERE id = ?`)
          .run(
            nextOlKey,
            doc?.cover_id ?? null,
            doc?.cover_isbn ?? null,
            doc?.pages ?? null,
            doc?.year ?? null,
            doc?.isbn ?? null,
            doc?.description ?? null,
            JSON.stringify(doc?.subjects ?? []),
            nextOlKey,
            nowIso,
            book.id,
          );
      } catch (err) {
        // Sem rede: tenta de novo na próxima importação ou reinício.
        console.warn(`Enriquecimento pausado: ${err.message}`);
        break;
      }
      await pause();
    }
  } finally {
    enriching = false;
  }
}
