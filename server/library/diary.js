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
  nextBookTimestamp,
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
    const createdAt = nextBookTimestamp(db, bookId);
    const { lastInsertRowid } = db.prepare(`INSERT INTO logs (book_id, finished_on, started_on, rating, review, spoilers, reread, format, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(bookId, f.finished_on, started, f.rating, f.review, f.spoilers, f.reread, f.format, createdAt);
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
    const bookRow = getBookRow(existing.book_id);
    if (existing.finished_on && bookRow?.media_type === 'comic' && bookRow.comic_format === 'issue') {
      const sameDayLeft = db.prepare('SELECT 1 FROM logs WHERE book_id = ? AND finished_on = ? LIMIT 1').get(existing.book_id, existing.finished_on);
      if (!sameDayLeft) {
        db.prepare('UPDATE reading_guide_items SET read_at = NULL WHERE book_id = ? AND read_at = ?')
          .run(existing.book_id, existing.finished_on);
      }
    }
    const left = db.prepare('SELECT COUNT(*) AS n FROM logs WHERE book_id = ?').get(existing.book_id).n;
    if (!left) db.prepare(`UPDATE shelf SET status = NULL WHERE book_id = ? AND status = 'read'`).run(existing.book_id);
    const result = { ok: true, id, book_id: existing.book_id, has_log: left > 0, book: presentBook(getBookRow(existing.book_id)) };
    saveSyncOp(opId, 'delete_log', scope, result);
    return result;
  });
}

function resolveDiaryMedia(media) {
  if (media === 'book' || media === 'comic' || media === 'all') return media;
  return comicModeEnabled() ? 'all' : 'book';
}

function formatGuideDiaryTitle(items) {
  const first = items[0];
  const ref = (it) => `${it.series_name}${it.series_year ? ` (${it.series_year})` : ''} #${it.issue_number}`;
  if (items.length === 1) return ref(first);
  const sameSeries = items.every((it) => it.series_name === first.series_name && it.series_year === first.series_year);
  if (sameSeries) {
    const last = items[items.length - 1];
    return `${first.series_name}${first.series_year ? ` (${first.series_year})` : ''} #${first.issue_number}–#${last.issue_number}`;
  }
  return `${ref(first)} + ${items.length - 1} ${items.length - 1 === 1 ? 'edição' : 'edições'}`;
}

function buildGuideDiaryEntries(rows, loggedBookDays) {
  const groups = new Map();
  for (const r of rows) {
    if (r.book_id && loggedBookDays.has(`${r.book_id}:${r.read_at}`)) continue;
    const key = `${r.guide_id}:${r.read_at}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        guide_id: r.guide_id,
        guide_title: r.guide_title,
        publisher: r.guide_publisher ?? null,
        creator: r.guide_creator ?? null,
        read_at: r.read_at,
        items: [],
      };
      groups.set(key, group);
    }
    group.items.push(r);
  }
  if (!groups.size) return [];
  const linkedIds = [...groups.values()].flatMap((g) => g.items.map((i) => i.book_id).filter(Boolean));
  const booksById = getBookRowsMap(linkedIds);

  return [...groups.values()].map((g) => {
    let cover = null;
    for (const it of g.items) {
      if (!it.book_id) continue;
      const b = booksById.get(it.book_id);
      if (b) {
        const presented = presentBook(b);
        if (presented?.cover) { cover = presented.cover; break; }
      }
    }
    return {
      id: `guide:${g.guide_id}:${g.read_at}`,
      entry_type: 'guide',
      guide_id: g.guide_id,
      guide_title: g.guide_title,
      issues_count: g.items.length,
      finished_on: g.read_at,
      rating: g.items.length === 1 ? (g.items[0].rating ?? null) : null,
      reread: false,
      review: null,
      book: {
        id: `guide:${g.guide_id}`,
        media_type: 'comic',
        title: formatGuideDiaryTitle(g.items),
        authors: g.creator ? [g.creator] : (g.publisher ? [g.publisher] : []),
        publisher: g.publisher,
        cover,
        color: null,
      },
    };
  });
}

function getBookGuidesMap(bookIds) {
  const unique = [...new Set(bookIds.filter(Boolean))];
  const map = new Map();
  if (!unique.length) return map;
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db.prepare(`SELECT i.book_id, g.id, g.title,
        MAX(CASE WHEN i.read_at IS NOT NULL THEN 1 ELSE 0 END) AS has_read
      FROM reading_guide_items i
      JOIN reading_guides g ON g.id = i.guide_id
      WHERE i.book_id IN (${placeholders})
      GROUP BY i.book_id, g.id
      ORDER BY has_read DESC, g.title COLLATE NOCASE, g.id`).all(...chunk);
    for (const r of rows) {
      let arr = map.get(r.book_id);
      if (!arr) { arr = []; map.set(r.book_id, arr); }
      arr.push({ id: r.id, title: r.title });
    }
  }
  return map;
}

export function diary({ year, media } = {}) {
  const effectiveMedia = resolveDiaryMedia(media);
  const mediaFilter = effectiveMedia === 'all' ? '' : effectiveMedia === 'comic' ? `AND b.media_type = 'comic'` : `AND b.media_type = 'book'`;
  const rows = db.prepare(`SELECT l.*, l.id AS log_id FROM logs l JOIN books b ON b.id = l.book_id
    WHERE l.finished_on IS NOT NULL ${mediaFilter} ${year ? 'AND substr(l.finished_on, 1, 4) = ?' : ''}
    ORDER BY l.finished_on DESC, l.id DESC`).all(...(year ? [String(year)] : []));
  const booksById = getBookRowsMap(rows.map((r) => r.book_id));
  const guidesByBook = effectiveMedia !== 'book'
    ? getBookGuidesMap(rows.filter((r) => booksById.get(r.book_id)?.media_type === 'comic').map((r) => r.book_id))
    : new Map();
  const logEntries = rows.map((r) => {
    const guides = guidesByBook.get(r.book_id);
    return {
      ...presentLog(r),
      book: presentBook(booksById.get(r.book_id)),
      ...(guides?.length ? { guides } : {}),
    };
  });

  let guideEntries = [];
  if (effectiveMedia !== 'book') {
    const loggedBookDays = new Set(rows.map((r) => `${r.book_id}:${r.finished_on}`));
    const guideRows = db.prepare(`SELECT i.*, g.title AS guide_title, g.publisher AS guide_publisher, g.creator AS guide_creator
      FROM reading_guide_items i JOIN reading_guides g ON g.id = i.guide_id
      WHERE i.read_at IS NOT NULL ${year ? 'AND substr(i.read_at, 1, 4) = ?' : ''}
      ORDER BY i.read_at DESC, i.guide_id DESC, i.position ASC, i.id ASC`).all(...(year ? [String(year)] : []));
    guideEntries = buildGuideDiaryEntries(guideRows, loggedBookDays);
  }

  const entries = [...logEntries, ...guideEntries].sort((a, b) => {
    if (a.finished_on !== b.finished_on) return b.finished_on.localeCompare(a.finished_on);
    const aGuide = a.entry_type === 'guide' ? 1 : 0;
    const bGuide = b.entry_type === 'guide' ? 1 : 0;
    if (aGuide !== bGuide) return aGuide - bGuide;
    return String(b.id).localeCompare(String(a.id), undefined, { numeric: true });
  });

  const yearSet = new Set(
    db.prepare(`SELECT DISTINCT substr(l.finished_on, 1, 4) AS y FROM logs l JOIN books b ON b.id = l.book_id WHERE l.finished_on IS NOT NULL ${mediaFilter}`)
      .all()
      .map((r) => Number(r.y))
      .filter((y) => Number.isInteger(y) && y > 0),
  );
  if (effectiveMedia !== 'book') {
    for (const r of db.prepare('SELECT DISTINCT substr(read_at, 1, 4) AS y FROM reading_guide_items WHERE read_at IS NOT NULL').all()) {
      const y = Number(r.y);
      if (Number.isInteger(y) && y > 0) yearSet.add(y);
    }
  }
  return {
    years: [...yearSet].sort((a, b) => b - a),
    entries,
  };
}

export function diaryCalendar(month, { media } = {}) {
  if (!/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new HttpError(400, 'Informe o mês no formato AAAA-MM.');
  const first = `${month}-01`;
  const end = new Date(`${first}T00:00:00Z`);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  const last = end.toISOString().slice(0, 10);
  const effectiveMedia = resolveDiaryMedia(media);
  const mediaFilter = effectiveMedia === 'all' ? '' : effectiveMedia === 'comic' ? `AND b.media_type = 'comic'` : `AND b.media_type = 'book'`;
  const finishesRows = db.prepare(`SELECT b.*, l.id AS log_id, l.finished_on, l.rating AS my_rating,
      s.status, s.liked, s.current_page, s.started_on, s.owned_formats,
      al.id AS active_loan_id, al.borrower AS active_loan_borrower,
      al.lent_on AS active_loan_lent_on, al.notes AS active_loan_notes
    FROM logs l JOIN books b ON b.id = l.book_id
    LEFT JOIN shelf s ON s.book_id = b.id
    LEFT JOIN loans al ON al.book_id = b.id AND al.returned_on IS NULL
    WHERE l.finished_on BETWEEN ? AND ? ${mediaFilter} ORDER BY l.finished_on, l.id`).all(first, last);
  const finishes = finishesRows.map((row) => ({ id: row.log_id, finished_on: row.finished_on, book: presentBook(row) }));

  if (effectiveMedia !== 'book') {
    const loggedBookDays = new Set(finishesRows.map((r) => `${r.id}:${r.finished_on}`));
    const guideRows = db.prepare(`SELECT i.*, g.title AS guide_title, g.publisher AS guide_publisher, g.creator AS guide_creator
      FROM reading_guide_items i JOIN reading_guides g ON g.id = i.guide_id
      WHERE i.read_at BETWEEN ? AND ?
      ORDER BY i.read_at ASC, i.guide_id ASC, i.position ASC, i.id ASC`).all(first, last);
    for (const entry of buildGuideDiaryEntries(guideRows, loggedBookDays)) {
      finishes.push({
        id: entry.id,
        guide_id: entry.guide_id,
        guide_title: entry.guide_title,
        issues_count: entry.issues_count,
        finished_on: entry.finished_on,
        book: entry.book,
      });
    }
    finishes.sort((a, b) => (a.finished_on !== b.finished_on
      ? a.finished_on.localeCompare(b.finished_on)
      : String(a.id).localeCompare(String(b.id), undefined, { numeric: true })));
  }

  const progress = db.prepare(`SELECT DISTINCT p.on_day FROM progress p JOIN books b ON b.id = p.book_id
    WHERE p.on_day BETWEEN ? AND ? ${mediaFilter} ORDER BY p.on_day`).all(first, last);
  return {
    month,
    finishes,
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
