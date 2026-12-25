// Diário de leitura, calendário mensal e trechos sublinhados.
import { db, transaction } from '../db.js';
import { comicModeEnabled } from './settings.js';
import {
  HttpError,
  asDate,
  asInt,
  checkLogConflict,
  checkQuoteConflict,
  clampText,
  ensureShelf,
  findSyncOp,
  getBookRow,
  getBookRowsMap,
  parseOpId,
  presentBook,
  presentLog,
  preserveLegacyDrop,
  requireBook,
  saveSyncOp,
} from './shared.js';

function logFields(body, existing = null) {
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k) && body[k] !== undefined;
  let rating;
  if (has('rating')) {
    rating = body.rating === null || body.rating === '' ? null : Number(body.rating);
    if (rating !== null && (!Number.isInteger(rating) || rating < 1 || rating > 10)) throw new HttpError(400, 'Nota inválida.');
  } else {
    rating = existing ? existing.rating : null;
  }
  let format;
  if (has('format')) {
    format = body.format || null;
    if (format && !['paper', 'ebook', 'audio'].includes(format)) throw new HttpError(400, 'Formato inválido.');
  } else {
    format = existing ? existing.format : null;
  }
  const finished_on = has('finished_on') ? asDate(body.finished_on) : (existing ? existing.finished_on : null);
  const started_on = has('started_on') ? asDate(body.started_on) : (existing ? existing.started_on : null);
  if (started_on && finished_on && started_on > finished_on) throw new HttpError(400, 'O início não pode ser depois do fim.');
  const review = has('review') ? clampText(body.review, 20_000) : (existing ? existing.review : null);
  const spoilers = has('spoilers') ? (body.spoilers ? 1 : 0) : (existing ? (existing.spoilers ? 1 : 0) : 0);
  const reread = has('reread') ? (body.reread ? 1 : 0) : (existing ? (existing.reread ? 1 : 0) : 0);
  return { finished_on, started_on, rating, format, review, spoilers, reread };
}

export function createLog(bookId, body) {
  const opId = parseOpId(body.op_id);
  const f = logFields(body);
  return transaction(() => {
    const replayed = findSyncOp(opId, 'log', bookId);
    if (replayed) return replayed;
    const book = requireBook(bookId);
    const started = f.started_on || book.started_on || null;
    if (started && f.finished_on && started > f.finished_on) {
      throw new HttpError(400, 'O início não pode ser depois do fim.');
    }
    ensureShelf(bookId);
    const prev = db.prepare('SELECT status FROM shelf WHERE book_id = ?').get(bookId);
    preserveLegacyDrop(bookId, prev?.status);
    const { lastInsertRowid } = db.prepare(`INSERT INTO logs (book_id, finished_on, started_on, rating, review, spoilers, reread, format)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(bookId, f.finished_on, started, f.rating, f.review, f.spoilers, f.reread, f.format);
    db.prepare(`UPDATE shelf SET status = 'read', current_page = NULL, started_on = NULL, liked = COALESCE(?, liked), demo = 0, updated_at = datetime('now') WHERE book_id = ?`)
      .run(body.liked === undefined ? null : (body.liked ? 1 : 0), bookId);
    db.prepare('UPDATE books SET current_issue = NULL WHERE id = ? AND current_issue IS NOT NULL').run(bookId);
    const result = presentLog(db.prepare('SELECT * FROM logs WHERE id = ?').get(lastInsertRowid));
    saveSyncOp(opId, 'log', bookId, result);
    return result;
  });
}

export function updateLog(id, body) {
  const opId = parseOpId(body.op_id);
  return transaction(() => {
    const scope = `log:${id}`;
    const replayed = findSyncOp(opId, 'update_log', scope);
    if (replayed) return replayed;
    const existing = db.prepare('SELECT * FROM logs WHERE id = ?').get(id);
    if (!existing) throw new HttpError(404, 'Registro não encontrado.', { code: 'log_deleted' });
    checkLogConflict(existing, body.expected);
    const f = logFields(body, existing);
    db.prepare(`UPDATE logs SET finished_on = ?, started_on = ?, rating = ?, review = ?, spoilers = ?, reread = ?, format = ? WHERE id = ?`)
      .run(f.finished_on, f.started_on, f.rating, f.review, f.spoilers, f.reread, f.format, id);
    if (body.liked !== undefined) {
      ensureShelf(existing.book_id);
      db.prepare('UPDATE shelf SET liked = ?, demo = 0 WHERE book_id = ?').run(body.liked ? 1 : 0, existing.book_id);
    }
    const result = presentLog(db.prepare('SELECT * FROM logs WHERE id = ?').get(id));
    saveSyncOp(opId, 'update_log', scope, result);
    return result;
  });
}

export function deleteLog(id, rawOpId = null) {
  const opId = parseOpId(rawOpId);
  return transaction(() => {
    const scope = `log:${id}`;
    const replayed = findSyncOp(opId, 'delete_log', scope);
    if (replayed) return replayed;
    const existing = db.prepare('SELECT * FROM logs WHERE id = ?').get(id);
    if (!existing) {
      if (!opId) throw new HttpError(404, 'Registro não encontrado.');
      const result = { ok: true, id, already_deleted: true, book_id: null, has_log: null, book: null };
      saveSyncOp(opId, 'delete_log', scope, result);
      return result;
    }
    db.prepare('DELETE FROM logs WHERE id = ?').run(id);
    const left = db.prepare('SELECT COUNT(*) AS n FROM logs WHERE book_id = ?').get(existing.book_id).n;
    if (!left) db.prepare(`UPDATE shelf SET status = NULL WHERE book_id = ? AND status = 'read'`).run(existing.book_id);
    const result = { ok: true, id, book_id: existing.book_id, has_log: left > 0, book: presentBook(getBookRow(existing.book_id)) };
    saveSyncOp(opId, 'delete_log', scope, result);
    return result;
  });
}

export function diary({ year, media = 'book' }) {
  const mediaFilter = media === 'all' ? '' : media === 'comic' ? `AND b.media_type = 'comic'` : `AND b.media_type = 'book'`;
  const rows = db.prepare(`SELECT l.*, l.id AS log_id FROM logs l JOIN books b ON b.id = l.book_id
    WHERE l.finished_on IS NOT NULL ${mediaFilter} ${year ? 'AND substr(l.finished_on, 1, 4) = ?' : ''}
    ORDER BY l.finished_on DESC, l.id DESC`).all(...(year ? [String(year)] : []));
  const booksById = getBookRowsMap(rows.map((r) => r.book_id));
  return {
    years: db.prepare(`SELECT DISTINCT substr(l.finished_on, 1, 4) AS y FROM logs l JOIN books b ON b.id = l.book_id WHERE l.finished_on IS NOT NULL ${mediaFilter} ORDER BY y DESC`).all().map((r) => Number(r.y)),
    entries: rows.map((r) => ({ ...presentLog(r), book: presentBook(booksById.get(r.book_id)) })),
  };
}

export function diaryCalendar(month, { media = 'book' } = {}) {
  if (!/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new HttpError(400, 'Informe o mês no formato AAAA-MM.');
  const first = `${month}-01`;
  const end = new Date(`${first}T00:00:00Z`);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  const last = end.toISOString().slice(0, 10);
  const mediaFilter = media === 'all' ? '' : media === 'comic' ? `AND b.media_type = 'comic'` : `AND b.media_type = 'book'`;
  const finishes = db.prepare(`SELECT b.*, l.id AS log_id, l.finished_on, l.rating AS my_rating,
      s.status, s.liked, s.current_page, s.started_on, s.owned_formats,
      al.id AS active_loan_id, al.borrower AS active_loan_borrower,
      al.lent_on AS active_loan_lent_on, al.notes AS active_loan_notes
    FROM logs l JOIN books b ON b.id = l.book_id
    LEFT JOIN shelf s ON s.book_id = b.id
    LEFT JOIN loans al ON al.book_id = b.id AND al.returned_on IS NULL
    WHERE l.finished_on BETWEEN ? AND ? ${mediaFilter} ORDER BY l.finished_on, l.id`).all(first, last);
  const progress = db.prepare(`SELECT DISTINCT p.on_day FROM progress p JOIN books b ON b.id = p.book_id
    WHERE p.on_day BETWEEN ? AND ? ${mediaFilter} ORDER BY p.on_day`).all(first, last);
  return {
    month,
    finishes: finishes.map((row) => ({ id: row.log_id, finished_on: row.finished_on, book: presentBook(row) })),
    progress_days: progress.map((row) => row.on_day),
  };
}

export function addQuote(bookId, body) {
  const opId = parseOpId(body.op_id);
  const text = clampText(body.text, 5000);
  if (!text) throw new HttpError(400, 'Escreva o trecho.');
  const page = asInt(body.page, { min: 0, message: 'Página inválida.' });
  return transaction(() => {
    const replayed = findSyncOp(opId, 'quote', bookId);
    if (replayed) return replayed;
    requireBook(bookId);
    const { lastInsertRowid } = db.prepare('INSERT INTO quotes (book_id, text, page) VALUES (?, ?, ?)').run(bookId, text, page);
    const result = db.prepare('SELECT * FROM quotes WHERE id = ?').get(lastInsertRowid);
    saveSyncOp(opId, 'quote', bookId, result);
    return result;
  });
}

export function updateQuote(id, body) {
  const opId = parseOpId(body.op_id);
  return transaction(() => {
    const scope = `quote:${id}`;
    const replayed = findSyncOp(opId, 'update_quote', scope);
    if (replayed) return replayed;
    const existing = db.prepare('SELECT * FROM quotes WHERE id = ?').get(id);
    if (!existing) throw new HttpError(404, 'Trecho não encontrado.');
    checkQuoteConflict(existing, body.expected);
    const text = body.text === undefined ? existing.text : clampText(body.text, 5000);
    if (!text) throw new HttpError(400, 'Escreva o trecho.');
    const page = body.page === undefined ? existing.page : asInt(body.page, { min: 0, message: 'Página inválida.' });
    db.prepare('UPDATE quotes SET text = ?, page = ? WHERE id = ?').run(text, page, id);
    const result = db.prepare('SELECT * FROM quotes WHERE id = ?').get(id);
    saveSyncOp(opId, 'update_quote', scope, result);
    return result;
  });
}

export function deleteQuote(id, rawOpId = null) {
  const opId = parseOpId(rawOpId);
  return transaction(() => {
    const scope = `quote:${id}`;
    const replayed = findSyncOp(opId, 'delete_quote', scope);
    if (replayed) return replayed;
    const existing = db.prepare('SELECT id, book_id, source_key FROM quotes WHERE id = ?').get(id);
    if (existing?.source_key) {
      db.prepare('INSERT INTO dismissed_quotes (source_key) VALUES (?) ON CONFLICT DO NOTHING').run(existing.source_key);
    }
    db.prepare('DELETE FROM quotes WHERE id = ?').run(id);
    const result = { ok: true, id, book_id: existing?.book_id ?? null };
    saveSyncOp(opId, 'delete_quote', scope, result);
    return result;
  });
}

// Um trecho do próprio caderno por dia, em rodízio (apenas livros, sem vazar HQs).
export function ownDailyQuote(day) {
  const { n } = db.prepare(`SELECT COUNT(*) AS n FROM quotes q JOIN books b ON b.id = q.book_id WHERE b.media_type = 'book'`).get();
  if (!n) return null;
  const index = Math.floor(Date.parse(day) / 86_400_000) % n;
  const row = db.prepare(`SELECT q.* FROM quotes q JOIN books b ON b.id = q.book_id WHERE b.media_type = 'book' ORDER BY q.id LIMIT 1 OFFSET ?`).get(index);
  return { quote_id: row.id, text: row.text, page: row.page, book: presentBook(getBookRow(row.book_id)) };
}

export function allQuotes() {
  const filter = comicModeEnabled() ? '' : `WHERE b.media_type = 'book'`;
  const rows = db.prepare(`SELECT q.* FROM quotes q JOIN books b ON b.id = q.book_id ${filter} ORDER BY q.id DESC`).all();
  const booksById = getBookRowsMap(rows.map((q) => q.book_id));
  return rows.map((q) => ({ ...q, book: presentBook(booksById.get(q.book_id)) }));
}
