// Regras de domínio: livros, estante, diário, trechos, listas, coleções e números.
import { db, getSetting, transaction } from './db.js';
import * as ol from './openlibrary.js';
import * as rec from './recommend.js';
import { dailyQuote } from './quotations.js';
import {
  BOOK_LOGS_CTE,
  HttpError,
  applyShelfStatusChange,
  asDate,
  asInt,
  checkShelfConflict,
  ensureShelf,
  findSyncOp,
  getBookRow,
  getBookRowsMap,
  hasActiveLoan,
  maybePruneExpiredApiCache,
  nextBookTimestamp,
  normalizeOwnedFormats,
  parseOpId,
  presentBook,
  presentLog,
  preserveLegacyDrop,
  requireBook,
  saveSyncOp,
  today,
} from './library/shared.js';
import { ensureDetails, presentDocs } from './library/books.js';
import { presentLoan } from './library/loans.js';
import { bookCollections } from './library/collections.js';
import { goal, hasDemoData, readingTime } from './library/stats.js';
import { ownDailyQuote } from './library/diary.js';
import { homeQuoteSource, readingTimerEnabled, comicModeEnabled } from './library/settings.js';
import { completedArcShelfEntries, homeComics } from './library/comics.js';

export {
  OWNED_FORMATS,
  COMIC_OWNED_FORMATS,
  ALL_OWNED_FORMATS,
  COMIC_FORMATS,
  parseOwnedFormats,
  HttpError,
  presentBook,
  getBookRow,
  maxBookYear,
  nextBookTimestamp,
  pruneSyncOps,
  pruneExpiredApiCache,
} from './library/shared.js';

export {
  upsertFromOl,
  searchLocal,
  search,
  listGenres,
  createManualBook,
  updateBook,
  deleteBook,
} from './library/books.js';

export {
  createLoan,
  updateLoan,
  returnLoan,
  deleteLoan,
} from './library/loans.js';

export {
  createLog,
  updateLog,
  deleteLog,
  diary,
  diaryCalendar,
  addQuote,
  updateQuote,
  deleteQuote,
  allQuotes,
} from './library/diary.js';

export {
  allLists,
  createList,
  getList,
  updateList,
  deleteList,
  addListItem,
  removeListItem,
  allCollections,
  getCollection,
  bookSeries,
  createCollection,
  updateCollection,
  deleteCollection,
  addCollectionItem,
  removeCollectionItem,
  addMissingCollectionBooksToWant,
  refreshCollection,
} from './library/collections.js';

export { updateSettings } from './library/settings.js';

export {
  setFavorite,
  profile,
  stats,
  exportAll,
  exportCsv,
  hasDemoData,
  clearDemoData,
} from './library/stats.js';

export {
  searchLocalComics,
  searchComics,
  getComicIssue,
  importComicIssue,
  getGcdSeries,
  importFromGcd,
  comicShelfList,
  listPresetGuides,
  getPresetGuide,
  listReadingGuides,
  getReadingGuide,
  installPresetGuide,
  createReadingGuide,
  updateReadingGuide,
  deleteReadingGuide,
  updateGuideItem,
  batchUpdateGuideItems,
  deleteGuideItem,
  comicStats,
} from './library/comics.js';

export { syncKomga } from './library/komga.js';

// ---- Página do livro e recomendações relacionadas ----

export async function bookPage(id) {
  const row = await ensureDetails(id);
  const community = row.ol_key ? ol.communityData(row.ol_key).catch(() => null) : null;
  const subjects = JSON.parse(row.subjects || '[]');
  const bounds = row.status === 'reading' ? progressBounds(row) : null;
  const progress = bounds ? currentProgress(row.id, bounds) : [];
  return {
    book: {
      ...presentBook(row),
      reading_estimate: readingEstimate(row, progress, today(), bounds?.after),
      description: row.description,
      subjects,
      genres: rec.genresOf(subjects),
      subject_genres: subjects.map((s) => rec.genresOf([s])),
      other_subjects: rec.otherSubjectsOf(subjects),
    },
    progress,
    reading_timer: readingTimerEnabled(),
    reading_time: readingTime({ bookId: id }),
    logs: db.prepare('SELECT * FROM logs WHERE book_id = ? ORDER BY COALESCE(finished_on, created_at) DESC, id DESC').all(id).map(presentLog),
    loans: db.prepare('SELECT * FROM loans WHERE book_id = ? ORDER BY (returned_on IS NOT NULL), lent_on DESC, id DESC').all(id).map(presentLoan),
    quotes: db.prepare('SELECT * FROM quotes WHERE book_id = ? ORDER BY COALESCE(page, 999999), id').all(id),
    lists: db.prepare('SELECT l.id, l.title FROM lists l JOIN list_items i ON i.list_id = l.id WHERE i.book_id = ?').all(id),
    collections: bookCollections(id),
    guides: db.prepare(`SELECT DISTINCT g.id, g.title FROM reading_guides g
      JOIN reading_guide_items i ON i.guide_id = g.id WHERE i.book_id = ? ORDER BY g.title COLLATE NOCASE`).all(id),
    comic_mode: comicModeEnabled(),
    favorite_slot: db.prepare('SELECT slot FROM favorites WHERE book_id = ?').get(id)?.slot ?? null,
    community: await community,
  };
}

export async function relatedRails(id) {
  const row = requireBook(id);
  const book = { title: row.title, original_title: row.original_title };
  const author = JSON.parse(row.authors || '[]')[0];
  const genres = rec.genresOf(JSON.parse(row.subjects || '[]')).slice(0, 3);
  const quoted = (text) => `"${text.replace(/"/g, '')}"`;
  const [authorPt, ...genrePools] = await Promise.allSettled([
    author ? ol.popularInPortuguese(`author:${quoted(author)}`, 40) : [],
    ...genres.map((g) => ol.popularInPortuguese(`subject:${quoted(rec.genre(g).query)}`)),
  ]);
  const value = (result) => (result.status === 'fulfilled' ? result.value : []);

  let authorDocs = author ? rec.authorRail(value(authorPt), { author, book }) : [];
  if (author && authorDocs.length < 3) {
    // Autor sem tradução: melhor mostrar a obra no original do que nada.
    const any = await ol.byAuthor(author).catch(() => []);
    authorDocs = rec.authorRail(any, { author, book, ptOnly: false });
  }

  const books = shelfBooks();
  // O autor já tem a seleção dele: as de gênero mostram outras pessoas.
  const ctx = { shelf: rec.shelfIndex(books), taste: rec.tasteProfile(books), seen: new Set(authorDocs.map((d) => d.ol_key)) };
  const others = (docs) => docs.filter((d) => !rec.sameAuthor(d.authors?.[0], author));
  // Os parecidos escolhem primeiro: precisam bater em dois gêneros do livro, então são os mais próximos.
  const similar = genres.length >= 2
    ? rec.rankRail(others(genrePools.flatMap(value)), { ...ctx, seedGenres: genres, minSeedMatch: 2, minLog: 10 })
    : [];
  const sameGenre = genres.length
    ? rec.rankRail(others(value(genrePools[0])), { ...ctx, seedGenres: [genres[0]], perAuthor: 2, requireSeedGenre: true })
    : [];

  return transaction(() => {
    const rails = [];
    const add = (title, docs) => {
      const presented = presentDocs(docs, { excludeId: id });
      if (presented.length >= 3) rails.push({ title, books: presented });
    };
    if (author) add(`Mais de ${author}`, authorDocs);
    if (genres.length) add(`Prateleira de ${rec.genre(genres[0]).label.toLowerCase()}`, sameGenre);
    add('Parecidos com este livro', similar);
    return rails;
  });
}

// ---- Estante e progresso ----

export function updateShelf(bookId, body) {
  const opId = parseOpId(body.op_id);
  const onDay = asDate(body.on_day);
  const VALID = ['want', 'reading', 'read', 'dropped', null];
  if (body.status !== undefined && !VALID.includes(body.status)) throw new HttpError(400, 'Status inválido.');
  const owned = body.owned_formats !== undefined ? normalizeOwnedFormats(body.owned_formats) : undefined;
  const explicitStartedOn = body.started_on !== undefined ? asDate(body.started_on) : undefined;
  const explicitDroppedOn = body.dropped_on !== undefined ? asDate(body.dropped_on) : undefined;
  return transaction(() => {
    const replayed = findSyncOp(opId, 'shelf', bookId);
    if (replayed) return replayed;
    const existing = requireBook(bookId);
    checkShelfConflict(existing, body.expected);
    if (owned !== undefined && !owned.includes('physical') && hasActiveLoan(bookId)) {
      throw new HttpError(409, 'Registre a devolução antes de remover a posse física.', { code: 'active_loan' });
    }
    ensureShelf(bookId);
    const prev = db.prepare('SELECT status FROM shelf WHERE book_id = ?').get(bookId);
    if (body.status !== undefined) {
      applyShelfStatusChange(bookId, {
        prevStatus: prev.status,
        status: body.status,
        startedDay: onDay || today(),
        droppedDay: explicitDroppedOn || onDay || today(),
      });
    }
    if (body.liked !== undefined) {
      db.prepare(`UPDATE shelf SET liked = ?, demo = 0, updated_at = datetime('now') WHERE book_id = ?`).run(body.liked ? 1 : 0, bookId);
    }
    if (owned !== undefined) {
      db.prepare(`UPDATE shelf SET owned_formats = ?, demo = 0, updated_at = datetime('now') WHERE book_id = ?`).run(JSON.stringify(owned), bookId);
    }
    if (explicitStartedOn !== undefined) {
      db.prepare('UPDATE shelf SET started_on = ?, demo = 0 WHERE book_id = ?').run(explicitStartedOn, bookId);
    }
    const result = presentBook(getBookRow(bookId));
    saveSyncOp(opId, 'shelf', bookId, result);
    return result;
  });
}

export function addProgress(bookId, body) {
  const opId = parseOpId(body.op_id);
  const page = asInt(body.page, { min: 0, message: 'Página inválida.' });
  if (page === null) throw new HttpError(400, 'Página inválida.');
  const day = asDate(body.on_day) || today();
  // Campos do cronômetro: a duração e a página entram na mesma linha, na mesma transação.
  const seconds = asInt(body.duration_seconds, { min: 1, message: 'Duração inválida.' });
  if (seconds > 86_400) throw new HttpError(400, 'Uma sessão pode ter no máximo 24 horas.');
  const startPage = seconds === null ? null : asInt(body.start_page, { min: 0, message: 'Página inicial inválida.' });
  return transaction(() => {
    const replayed = findSyncOp(opId, 'progress', bookId);
    if (replayed) return replayed;
    const book = requireBook(bookId);
    if (book.pages && page > book.pages) throw new HttpError(400, `Este livro tem ${book.pages} páginas.`);
    checkShelfConflict(book, body.expected);
    ensureShelf(bookId);
    const prev = db.prepare('SELECT status FROM shelf WHERE book_id = ?').get(bookId);
    preserveLegacyDrop(bookId, prev?.status);
    const lateTimerOnRead = seconds !== null && prev?.status === 'read';
    // Encerrar o cronômetro depois de já ter registrado a leitura não reabre o livro.
    if (!lateTimerOnRead) {
      db.prepare(`UPDATE shelf SET status = 'reading', current_page = ?, demo = 0,
        started_on = COALESCE(CASE WHEN status IS NOT 'read' THEN started_on END, ?), updated_at = datetime('now') WHERE book_id = ?`)
        .run(page, day, bookId);
    }
    const createdAt = lateTimerOnRead ? null : nextBookTimestamp(db, bookId);
    const { lastInsertRowid: id } = db.prepare(
      `INSERT INTO progress (book_id, page, on_day, start_page, duration_seconds, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(bookId, page, day, startPage, seconds, createdAt);
    const result = presentBook(getBookRow(bookId));
    const bounds = progressBounds(result);
    result.progress_id = id;
    result.progress_entry = result.status === 'reading'
      && isProgressInBounds({ on_day: day, created_at: createdAt }, bounds)
      ? { id, page, on_day: day, duration_seconds: seconds }
      : null;
    saveSyncOp(opId, 'progress', bookId, result);
    return result;
  });
}

function progressBounds(book) {
  const start = book.started_on || '';
  let after = book.last_finished || '';
  let afterCreatedAt = null;
  if (start && start === after) {
    afterCreatedAt = db.prepare(`SELECT MAX(created_at) AS cutoff FROM logs
      WHERE book_id = ? AND (finished_on = ? OR (finished_on IS NULL AND date(created_at, 'localtime') = ?))`)
      .get(book.id, start, start)?.cutoff ?? null;
  } else if (start > after) {
    // Um registro de conclusão sem data também torna ambíguo o dia em que foi salvo.
    const undated = db.prepare(`SELECT MAX(created_at) AS cutoff FROM logs
      WHERE book_id = ? AND finished_on IS NULL AND date(created_at, 'localtime') = ?`)
      .get(book.id, start)?.cutoff ?? null;
    if (undated) {
      after = start;
      afterCreatedAt = undated;
    }
  }
  return { start, after, afterCreatedAt };
}

function isProgressInBounds(point, { start, after, afterCreatedAt }) {
  if (!point.on_day || point.on_day < start) return false;
  if (point.on_day > after) return true;
  // Em empate exato de timestamp ou linha antiga (NULL), fica de fora para não vazar a leitura anterior.
  return point.on_day === after && !!afterCreatedAt && !!point.created_at && point.created_at > afterCreatedAt;
}

function currentProgress(bookId, { start, after, afterCreatedAt }) {
  const rows = db.prepare(`SELECT id, page, on_day, duration_seconds FROM progress
    WHERE book_id = ? AND on_day >= ?
      AND (on_day > ? OR (on_day = ? AND ? IS NOT NULL AND created_at > ?))
    ORDER BY on_day DESC, id DESC`).all(bookId, start, after, after, afterCreatedAt, afterCreatedAt);
  if (!rows.length) return rows;
  const opByProgressId = new Map();
  const ops = db.prepare(`SELECT op_id, response_json FROM sync_ops WHERE kind = 'progress' AND book_id = ?`).all(bookId);
  for (const op of ops) {
    try {
      const entryId = JSON.parse(op.response_json)?.progress_entry?.id;
      if (entryId != null && !opByProgressId.has(entryId)) opByProgressId.set(entryId, op.op_id);
    } catch { /* ignora JSON malformado */ }
  }
  return rows.map((row) => {
    const confirmedOpId = opByProgressId.get(row.id);
    return confirmedOpId ? { ...row, confirmed_op_id: confirmedOpId } : row;
  });
}

const DAY_MS = 86_400_000;
const RECENT_MS = 14 * DAY_MS;
const SPARSE_MS = 28 * DAY_MS;

function readingEstimate(book, progress, day, after) {
  const latest = progress[0];
  if (!latest || latest.page !== book.current_page || !book.pages || latest.page >= book.pages) return null;
  const latestTime = Date.parse(latest.on_day);
  const age = Date.parse(day) - latestTime;
  // O celular pode já estar no dia seguinte ao do servidor.
  if (!Number.isFinite(age) || age < -DAY_MS || age > RECENT_MS) return null;

  const cutoff = latestTime - RECENT_MS;
  const daily = progress.filter((point, i) => point.on_day !== progress[i - 1]?.on_day);
  const earliestRecent = daily.findLast((point) => Date.parse(point.on_day) >= cutoff);
  const sparse = earliestRecent === latest;
  const baselineCutoff = sparse ? latestTime - SPARSE_MS : cutoff;
  let baseline = sparse && Date.parse(daily[1]?.on_day) >= baselineCutoff ? daily[1] : earliestRecent;
  if (baseline !== latest && latest.page <= baseline.page) return null;

  if (book.started_on && book.started_on > after && book.started_on < progress.at(-1).on_day &&
      Date.parse(book.started_on) >= (baseline === latest ? baselineCutoff : cutoff)) {
    baseline = { on_day: book.started_on, page: 0 };
  }
  const days = (latestTime - Date.parse(baseline.on_day)) / DAY_MS;
  const pages = latest.page - baseline.page;
  if (!(days > 0 && pages > 0)) return null;
  const pagesPerDay = pages / days;
  const validUntil = new Date(latestTime + RECENT_MS).toISOString().slice(0, 10);
  return {
    pages_per_day: pagesPerDay,
    days_left: Math.ceil(((book.pages - latest.page) * days) / pages),
    valid_until: validUntil,
  };
}

export function shelfList({ status, q, media = 'book' }) {
  const where = [`(s.status IS NOT NULL OR s.owned_formats != '[]' OR ls.book_id IS NOT NULL OR al.id IS NOT NULL)`];
  const args = [];
  if (media === 'comic') where.push(`b.media_type = 'comic' AND COALESCE(b.comic_format, '') != 'issue'`);
  else if (media === 'all') where.push(`(b.media_type = 'book' OR COALESCE(b.comic_format, '') != 'issue')`);
  else where.push(`b.media_type = 'book'`);
  if (status === 'lent') {
    where.push('al.id IS NOT NULL');
  } else if (status && status !== 'all') {
    where.push('s.status = ?');
    args.push(status);
  }
  if (q) { where.push('(b.title LIKE ? OR b.authors LIKE ? OR al.borrower LIKE ?)'); args.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  const orderBy = status === 'lent'
    ? 'al.lent_on DESC, al.id DESC'
    : 'COALESCE(ls.last_finished, s.updated_at, b.created_at) DESC';
  let rows = db.prepare(`${BOOK_LOGS_CTE}
    SELECT b.*, s.status, s.liked, s.current_page, s.started_on, s.owned_formats,
      lr.my_rating, ls.last_finished,
      COALESCE(ls.last_finished, s.updated_at, b.created_at) AS _sort_at,
      al.id AS active_loan_id, al.borrower AS active_loan_borrower,
      al.lent_on AS active_loan_lent_on, al.notes AS active_loan_notes
    FROM books b
    LEFT JOIN shelf s ON s.book_id = b.id
    LEFT JOIN log_stats ls ON ls.book_id = b.id
    LEFT JOIN latest_rating lr ON lr.book_id = b.id
    LEFT JOIN loans al ON al.book_id = b.id AND al.returned_on IS NULL
    WHERE ${where.join(' AND ')}
    ORDER BY ${orderBy}`)
    // Os gêneros escolhem a tipografia da lombada.
    .all(...args).map((row) => ({ ...presentBook(row), genres: rec.genresOf(JSON.parse(row.subjects || '[]')), _sort_at: row._sort_at || '' }));

  const includeCompletedArcs = comicModeEnabled() && (!status || status === 'all' || status === 'read');
  if (includeCompletedArcs) {
    const completedArcs = completedArcShelfEntries({ q, includeInternal: true });
    if (completedArcs.length) {
      rows = [...rows, ...completedArcs].sort((a, b) => (b._sort_at || '').localeCompare(a._sort_at || ''));
    }
  }
  return rows.map(({ _sort_at, rating_exact, ...item }) => item);
}

// ---- Início e descoberta ----

export async function home() {
  maybePruneExpiredApiCache();
  // Ordem de quando começou a ler: atualizar a página não tira o livro do lugar.
  const day = today();
  const readingRows = db.prepare(`${BOOK_LOGS_CTE}
    SELECT b.*, s.status, s.liked, s.current_page, s.started_on, s.owned_formats,
      lr.my_rating, ls.last_finished,
      al.id AS active_loan_id, al.borrower AS active_loan_borrower,
      al.lent_on AS active_loan_lent_on, al.notes AS active_loan_notes
    FROM books b
    JOIN shelf s ON s.book_id = b.id
    LEFT JOIN log_stats ls ON ls.book_id = b.id
    LEFT JOIN latest_rating lr ON lr.book_id = b.id
    LEFT JOIN loans al ON al.book_id = b.id AND al.returned_on IS NULL
    WHERE b.media_type = 'book' AND s.status = 'reading'
    ORDER BY s.started_on IS NULL, s.started_on DESC, b.title`).all();

  const readingIds = readingRows.map((r) => r.id);
  const progressByBook = new Map();
  const anyLogCutoffByBookDay = new Map();
  const undatedLogCutoffByBookDay = new Map();
  if (readingIds.length) {
    const placeholders = readingIds.map(() => '?').join(',');
    const progRows = db.prepare(`SELECT id, book_id, page, on_day, created_at FROM progress
      WHERE book_id IN (${placeholders})
      ORDER BY on_day DESC, id DESC`).all(...readingIds);
    for (const p of progRows) {
      let arr = progressByBook.get(p.book_id);
      if (!arr) { arr = []; progressByBook.set(p.book_id, arr); }
      arr.push(p);
    }
    const logCutoffs = db.prepare(`SELECT book_id,
        CASE WHEN finished_on IS NOT NULL THEN finished_on ELSE date(created_at, 'localtime') END AS day,
        finished_on IS NULL AS undated,
        MAX(created_at) AS max_created_at
      FROM logs
      WHERE book_id IN (${placeholders})
      GROUP BY book_id, day, undated`).all(...readingIds);
    for (const row of logCutoffs) {
      if (!row.day || !row.max_created_at) continue;
      const key = `${row.book_id}:${row.day}`;
      const prev = anyLogCutoffByBookDay.get(key);
      if (!prev || row.max_created_at > prev) anyLogCutoffByBookDay.set(key, row.max_created_at);
      if (row.undated) undatedLogCutoffByBookDay.set(key, row.max_created_at);
    }
  }

  const reading = readingRows.map((row) => {
    const start = row.started_on || '';
    let after = row.last_finished || '';
    let afterCreatedAt = null;
    if (start && start === after) {
      afterCreatedAt = anyLogCutoffByBookDay.get(`${row.id}:${start}`) ?? null;
    } else if (start > after) {
      const undated = undatedLogCutoffByBookDay.get(`${row.id}:${start}`) ?? null;
      if (undated) {
        after = start;
        afterCreatedAt = undated;
      }
    }
    const bounds = { start, after, afterCreatedAt };
    const progress = (progressByBook.get(row.id) || []).filter((p) => isProgressInBounds(p, bounds));
    return { ...presentBook(row), reading_estimate: readingEstimate(row, progress, day, after) };
  });

  const recentLogs = db.prepare(`SELECT l.* FROM logs l JOIN books b ON b.id = l.book_id
    WHERE b.media_type = 'book' AND l.finished_on IS NOT NULL ORDER BY l.finished_on DESC, l.id DESC LIMIT 10`).all();
  const recentBooks = getBookRowsMap(recentLogs.map((l) => l.book_id));
  const recent = recentLogs.map((l) => ({ ...presentLog(l), book: presentBook(recentBooks.get(l.book_id)) }));

  const quote = (homeQuoteSource() === 'own' ? ownDailyQuote(day) : null) ?? await wikiquoteOfTheDay();

  const hasBooks = !!db.prepare(`SELECT 1 FROM shelf s JOIN books b ON b.id = s.book_id WHERE b.media_type = 'book' AND s.status IS NOT NULL
    UNION SELECT 1 FROM logs l JOIN books b ON b.id = l.book_id WHERE b.media_type = 'book' LIMIT 1`).get();
  const comicsOn = comicModeEnabled();
  return {
    name: getSetting('name', 'Leitor'),
    reading,
    recent,
    quote,
    has_books: hasBooks,
    goal: goal(),
    reading_timer: readingTimerEnabled(),
    comic_mode: comicsOn,
    comics: comicsOn ? homeComics() : null,
    demo: hasDemoData(),
  };
}

async function wikiquoteOfTheDay() {
  const candidates = db.prepare(`SELECT b.id, b.title, b.original_title, b.authors, s.status
    FROM books b
    LEFT JOIN shelf s ON s.book_id = b.id
    WHERE b.media_type = 'book' AND (s.status IN ('reading', 'read')
      OR EXISTS (SELECT 1 FROM logs l WHERE l.book_id = b.id AND l.finished_on IS NOT NULL))
    ORDER BY b.id`).all().map((r) => ({
      id: r.id,
      title: r.title,
      original_title: r.original_title,
      authors: JSON.parse(r.authors || '[]'),
      status: r.status,
    }));
  const rawQuote = await dailyQuote(candidates);
  return rawQuote ? { ...rawQuote, book: presentBook(getBookRow(rawQuote.book.id)) } : null;
}

function shelfBooks() {
  return db.prepare(`${BOOK_LOGS_CTE}
    SELECT b.id, b.ol_key, b.title, b.original_title, b.authors, b.subjects, s.status, lr.my_rating
    FROM books b
    JOIN shelf s ON s.book_id = b.id
    LEFT JOIN latest_rating lr ON lr.book_id = b.id
    WHERE b.media_type = 'book'`).all().map((row) => ({
    id: row.id,
    ol_key: row.ol_key,
    title: row.title,
    original_title: row.original_title,
    authors: JSON.parse(row.authors || '[]'),
    subjects: JSON.parse(row.subjects || '[]'),
    status: row.status,
    rating: row.my_rating,
  }));
}

export async function discover() {
  maybePruneExpiredApiCache();
  const books = shelfBooks();
  const day = Math.floor(Date.now() / 86_400_000);
  const seeds = rec.pickSeeds(books, { day });
  const authors = rec.lovedAuthors(books, { day });

  // A Open Library pede poucas requisições por segundo: o cache cobre as próximas visitas.
  const inPortuguese = (query) => ol.popularInPortuguese(query);
  const seedPools = allSettledInBatches(seeds.map((seed) => async () => {
    const pools = await Promise.all(seed.genres.slice(0, 2).map((id) => inPortuguese(`subject:"${rec.genre(id).query}"`)));
    return pools.flat();
  }));
  const authorPools = allSettledInBatches(authors.map((author) => () => inPortuguese(`author:"${author.replace(/"/g, '')}"`)));
  const [seedResults, authorResults, brazilian, trending] = await Promise.all([
    seedPools,
    authorPools,
    inPortuguese('subject:"Brazilian fiction"').catch(() => []),
    ol.trending().catch(() => []),
  ]);
  const fulfilled = (results) => results.filter((r) => r.status === 'fulfilled').flatMap((r) => r.value);

  const shelf = rec.shelfIndex(books);
  const taste = rec.tasteProfile(books);
  const seen = new Set();
  const rails = [];
  const addRail = (title, docs) => { if (docs.length >= 3) rails.push({ title, docs }); };

  seeds.forEach((seed, i) => {
    const pool = seedResults[i].status === 'fulfilled' ? seedResults[i].value : [];
    addRail(`Porque você amou ${seed.title}`, rec.rankRail(pool, { shelf, taste, seen, seedGenres: seed.genres, excludeKnownAuthors: true, requireSeedGenre: true, minLog: 10 }));
  });
  addRail('De quem você já gosta', rec.rankRail(fulfilled(authorResults), { shelf, taste, seen, onlyKnownAuthors: true }));
  addRail('Prosa brasileira', rec.rankRail(brazilian, { shelf, taste, seen, perAuthor: 2 }));
  addRail('Em alta no mundo', rec.rankRail(trending, { shelf, taste, seen, perAuthor: 2, ptOnly: false }));

  return transaction(() => ({ rails: rails.map(({ title, docs }) => ({ title, books: presentDocs(docs) })) }));
}

// Três consultas por vez, mantendo a ordem de entrada. Falha em uma não derruba as outras.
async function allSettledInBatches(tasks, size = 3) {
  const results = [];
  for (let i = 0; i < tasks.length; i += size) {
    results.push(...await Promise.allSettled(tasks.slice(i, i + size).map((task) => task())));
  }
  return results;
}
