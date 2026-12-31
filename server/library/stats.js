// Perfil, favoritos, estatísticas, exportação e limpeza de dados de demonstração.
import { db, getSetting, setSetting, transaction } from '../db.js';
import * as rec from '../recommend.js';
import {
  DEFAULT_DAILY_MINUTES,
  DEFAULT_MINUTES_PER_PAGE,
  getBookRowsMap,
  parseOwnedFormats,
  presentBook,
} from './shared.js';
import { appleCoversEnabled, comicModeEnabled, comicVineApiKey, exportSettings, homeQuoteSource, metronCredentials, readingTimerEnabled } from './settings.js';
import { comicCounts, completedArcShelfEntries, completedGuideSummaries } from './comics.js';
import { komgaStatus } from './komga.js';

export const FAVORITES_LIMIT = 6;

const FAVORITE_MEDIA_SQL = (includeComics) => (includeComics
  ? `(b.media_type = 'book' OR (b.media_type = 'comic' AND COALESCE(b.comic_format, '') != 'issue'))`
  : `b.media_type = 'book'`);

function compareFavorites(a, b) {
  const ratingDiff = (b.rating ?? 0) - (a.rating ?? 0);
  if (ratingDiff !== 0) return ratingDiff;
  const exactDiff = (b._rating_exact ?? b.rating ?? 0) - (a._rating_exact ?? a.rating ?? 0);
  if (exactDiff !== 0) return exactDiff;
  const aHasDate = a.last_finished ? 1 : 0;
  const bHasDate = b.last_finished ? 1 : 0;
  if (bHasDate !== aHasDate) return bHasDate - aHasDate;
  const dateDiff = (b.last_finished || '').localeCompare(a.last_finished || '');
  if (dateDiff !== 0) return dateDiff;
  const ratedAtDiff = (b._rated_at || '').localeCompare(a._rated_at || '');
  if (ratedAtDiff !== 0) return ratedAtDiff;
  return (a.title || '').localeCompare(b.title || '', 'pt-BR');
}

export function favorites({ limit = FAVORITES_LIMIT, comicsOn = comicModeEnabled() } = {}) {
  const mediaSql = FAVORITE_MEDIA_SQL(comicsOn);
  const rows = db.prepare(`
    WITH log_stats AS (
      SELECT book_id, MAX(finished_on) AS last_finished
      FROM logs
      GROUP BY book_id
    ),
    latest_rating AS (
      SELECT book_id, rating AS my_rating, rated_at FROM (
        SELECT book_id, rating, COALESCE(finished_on, created_at) AS rated_at,
          ROW_NUMBER() OVER (PARTITION BY book_id ORDER BY COALESCE(finished_on, created_at) DESC, id DESC) AS rn
        FROM logs
        WHERE rating IS NOT NULL
      ) WHERE rn = 1
    )
    SELECT b.*, s.status, s.liked, s.current_page, s.started_on, s.owned_formats,
      lr.my_rating, lr.rated_at, ls.last_finished,
      al.id AS active_loan_id, al.borrower AS active_loan_borrower,
      al.lent_on AS active_loan_lent_on, al.notes AS active_loan_notes
    FROM latest_rating lr
    JOIN books b ON b.id = lr.book_id
    LEFT JOIN shelf s ON s.book_id = b.id
    LEFT JOIN log_stats ls ON ls.book_id = b.id
    LEFT JOIN loans al ON al.book_id = b.id AND al.returned_on IS NULL
    WHERE ${mediaSql}
    ORDER BY lr.my_rating DESC, ls.last_finished IS NULL, ls.last_finished DESC, lr.rated_at DESC, b.title COLLATE NOCASE ASC
    LIMIT ?`).all(limit);

  const items = rows.map((row) => ({
    ...presentBook(row),
    _rating_exact: row.my_rating,
    _rated_at: row.rated_at || '',
  }));

  if (comicsOn) {
    for (const arc of completedArcShelfEntries({ includeInternal: true })) {
      if (arc.rating == null) continue;
      items.push({
        ...arc,
        _rating_exact: arc.rating_exact ?? arc.rating,
        _rated_at: arc._sort_at || '',
      });
    }
  }

  return items
    .sort(compareFavorites)
    .slice(0, limit)
    .map(({ _rating_exact, _rated_at, _sort_at, rating_exact, ...item }) => item);
}

// Encadernados, capa dura, omnibus, graphic novels e mangás somam em "livros lidos" e na meta
// quando o modo quadrinhos está ligado; páginas somam todas as HQs (inclusive edições avulsas).
const VOLUME_COMIC_COND = `(b.media_type = 'comic' AND b.comic_format IN ('tpb', 'hardcover', 'omnibus', 'graphic_novel', 'manga'))`;
const NON_VOLUME_COMIC_COND = `(b.media_type = 'comic' AND COALESCE(b.comic_format, '') NOT IN ('tpb', 'hardcover', 'omnibus', 'graphic_novel', 'manga'))`;
const bookOrVolumeSql = (includeComics) => (includeComics ? `(b.media_type = 'book' OR ${VOLUME_COMIC_COND})` : `b.media_type = 'book'`);
const bookOrAnyComicSql = (includeComics) => (includeComics ? `b.media_type IN ('book', 'comic')` : `b.media_type = 'book'`);

// Guias/sagas concluídas: todos os itens essenciais lidos (ou todos os itens se o guia só tiver opcionais),
// com nota dada pela média das edições avaliadas.
function completedGuides({ year = null } = {}) {
  return completedGuideSummaries({ year });
}

export function goal({ doneGuides = null } = {}) {
  const year = new Date().getFullYear();
  const target = Number(getSetting('goal', 0)) || null;
  const comicsOn = comicModeEnabled();
  const mediaSql = bookOrVolumeSql(comicsOn);
  const fromLogs = db.prepare(`SELECT COUNT(*) AS n FROM logs l JOIN books b ON b.id = l.book_id
    WHERE ${mediaSql} AND substr(l.finished_on, 1, 4) = ?`).get(String(year)).n;
  const yearStr = String(year);
  const fromGuides = comicsOn
    ? (doneGuides ? doneGuides.filter((g) => g.finished_on?.slice(0, 4) === yearStr).length : completedGuides({ year }).length)
    : 0;
  return { year, target, done: fromLogs + fromGuides };
}

export function readingPace() {
  const mpp = Number(getSetting('reading_min_per_page', DEFAULT_MINUTES_PER_PAGE));
  const daily = Number(getSetting('reading_daily_minutes', DEFAULT_DAILY_MINUTES));
  return {
    minutes_per_page: Number.isFinite(mpp) && mpp >= 0.2 && mpp <= 30 ? mpp : DEFAULT_MINUTES_PER_PAGE,
    daily_minutes: Number.isInteger(daily) && daily >= 5 && daily <= 720 ? daily : DEFAULT_DAILY_MINUTES,
  };
}

export function profile() {
  const comicsOn = comicModeEnabled();
  const mediaSql = bookOrVolumeSql(comicsOn);
  const pagesSql = bookOrAnyComicSql(comicsOn);
  const counts = db.prepare(`SELECT
      (SELECT COUNT(*) FROM (
        SELECT l.book_id FROM logs l JOIN books b ON b.id = l.book_id WHERE ${mediaSql}
        UNION
        SELECT s.book_id FROM shelf s JOIN books b ON b.id = s.book_id WHERE ${mediaSql} AND s.status = 'read'
      )) AS books,
      (SELECT COUNT(*) FROM shelf s JOIN books b ON b.id = s.book_id WHERE b.media_type = 'book' AND s.status = 'want') AS want,
      (SELECT COUNT(*) FROM shelf s JOIN books b ON b.id = s.book_id WHERE b.media_type = 'book' AND s.status = 'reading') AS reading,
      (SELECT COUNT(*) FROM lists) AS lists,
      (SELECT COUNT(*) FROM collections) AS collections,
      (SELECT COUNT(*) FROM quotes q JOIN books b ON b.id = q.book_id WHERE b.media_type = 'book') AS quotes,
      (SELECT COALESCE(SUM(b.pages), 0) FROM logs l JOIN books b ON b.id = l.book_id WHERE ${pagesSql}) AS pages`).get();
  const doneGuides = comicsOn ? completedGuides() : [];
  if (doneGuides.length) counts.books += doneGuides.length;

  const recapSet = new Set(
    db.prepare(`SELECT DISTINCT CAST(substr(l.finished_on, 1, 4) AS INTEGER) AS y
      FROM logs l JOIN books b ON b.id = l.book_id
      WHERE ${mediaSql} AND l.finished_on IS NOT NULL`).all()
      .map((r) => r.y)
      .filter((y) => Number.isInteger(y) && y > 0),
  );
  for (const g of doneGuides) {
    const y = Number(g.finished_on?.slice(0, 4));
    if (Number.isInteger(y) && y > 0) recapSet.add(y);
  }
  const recapYears = [...recapSet].sort((a, b) => b - a);
  return {
    name: getSetting('name', 'Leitor'),
    counts,
    favorites: favorites({ comicsOn }),
    goal: goal({ doneGuides }),
    reading_pace: readingPace(),
    home_quote: homeQuoteSource(),
    reading_timer: readingTimerEnabled(),
    apple_covers: appleCoversEnabled(),
    comic_mode: comicsOn,
    ...(comicsOn ? {
      comic_counts: comicCounts(),
      comic_cover_sources: {
        comicvine: !!comicVineApiKey(),
        metron: !!metronCredentials(),
      },
      komga: komgaStatus(),
    } : {}),
    recap_years: recapYears,
    demo: hasDemoData(),
  };
}

// ---- Números ----

// Tempo e ritmo medidos pelo cronômetro. Registros manuais de página não têm duração e ficam de fora.
export function readingTime({ bookId = null, year = null } = {}) {
  if (!readingTimerEnabled()) return null;
  const mediaSql = bookOrVolumeSql(comicModeEnabled());
  const row = db.prepare(`SELECT COUNT(*) AS sessions, SUM(p.duration_seconds) AS seconds,
      SUM(CASE WHEN p.start_page IS NOT NULL THEN MAX(p.page - p.start_page, 0) END) AS pages,
      SUM(CASE WHEN p.start_page IS NOT NULL THEN p.duration_seconds END) AS paced_seconds
    FROM progress p JOIN books b ON b.id = p.book_id
    WHERE p.duration_seconds IS NOT NULL
      AND (?1 IS NOT NULL OR ${mediaSql})
      AND (?1 IS NULL OR p.book_id = ?1)
      AND (?2 IS NULL OR substr(p.on_day, 1, 4) = ?2)`)
    .get(bookId, year);
  if (!row.sessions) return null;
  return {
    sessions: row.sessions,
    seconds: row.seconds,
    pages: row.pages || 0,
    pages_per_hour: row.pages ? (row.pages * 3600) / row.paced_seconds : null,
  };
}

const FORMAT_LABELS = { paper: 'Papel', ebook: 'E-book', audio: 'Áudio' };
const FORMAT_ORDER = ['paper', 'ebook', 'audio'];

export function stats({ year }) {
  const allTime = !year || year === 'all';
  const yearStr = allTime ? null : String(year);
  const comicsOn = comicModeEnabled();
  const mediaSql = bookOrVolumeSql(comicsOn);
  const rows = db.prepare(`SELECT l.*, b.title, b.pages, b.authors, b.year AS pub_year, b.subjects FROM logs l JOIN books b ON b.id = l.book_id
    WHERE ${mediaSql} AND l.finished_on IS NOT NULL ${allTime ? '' : 'AND substr(l.finished_on, 1, 4) = ?'}
    ORDER BY l.finished_on, l.id`).all(...(allTime ? [] : [yearStr]));

  const extraComicPageRows = comicsOn
    ? db.prepare(`SELECT l.finished_on, b.pages FROM logs l JOIN books b ON b.id = l.book_id
        WHERE ${NON_VOLUME_COMIC_COND} AND l.finished_on IS NOT NULL AND b.pages > 0
          ${allTime ? '' : 'AND substr(l.finished_on, 1, 4) = ?'}
        ORDER BY l.finished_on, l.id`).all(...(allTime ? [] : [yearStr]))
    : [];

  const allDoneGuides = comicsOn ? completedGuides() : [];
  const doneGuides = allTime
    ? allDoneGuides
    : allDoneGuides.filter((g) => g.finished_on?.slice(0, 4) === yearStr);

  const yearSet = new Set(db.prepare(`SELECT DISTINCT y FROM (
      SELECT substr(l.finished_on, 1, 4) AS y FROM logs l JOIN books b ON b.id = l.book_id WHERE ${mediaSql} AND l.finished_on IS NOT NULL
      ${comicsOn ? `UNION SELECT substr(l.finished_on, 1, 4) AS y FROM logs l JOIN books b ON b.id = l.book_id WHERE ${NON_VOLUME_COMIC_COND} AND l.finished_on IS NOT NULL AND b.pages > 0` : ''}
      UNION
      SELECT substr(d.dropped_on, 1, 4) AS y FROM drops d JOIN books b ON b.id = d.book_id WHERE b.media_type = 'book' AND d.dropped_on IS NOT NULL
      ${readingTimerEnabled() ? `UNION SELECT substr(p.on_day, 1, 4) AS y FROM progress p JOIN books b ON b.id = p.book_id WHERE ${mediaSql} AND p.duration_seconds IS NOT NULL` : ''}
    )`).all().map((r) => Number(r.y)).filter((y) => Number.isInteger(y) && y > 0));
  for (const g of allDoneGuides) {
    const y = Number(g.finished_on?.slice(0, 4));
    if (Number.isInteger(y) && y > 0) yearSet.add(y);
  }
  const years = [...yearSet].sort((a, b) => b - a);

  // Em "Sempre", soma todos os eventos em `drops` (datados e sem data) mais eventuais legados ainda não materializados.
  const dropped = allTime
    ? db.prepare(`SELECT
        (SELECT COUNT(*) FROM drops d JOIN books b ON b.id = d.book_id WHERE b.media_type = 'book') +
        (SELECT COUNT(*) FROM shelf s JOIN books b ON b.id = s.book_id WHERE b.media_type = 'book' AND s.status = 'dropped' AND NOT EXISTS (SELECT 1 FROM drops d WHERE d.book_id = s.book_id))
      AS n`).get().n
    : db.prepare(`SELECT COUNT(*) AS n FROM drops d JOIN books b ON b.id = d.book_id WHERE b.media_type = 'book' AND d.dropped_on IS NOT NULL AND substr(d.dropped_on, 1, 4) = ?`).get(yearStr).n;

  const ratings = Array(10).fill(0);
  const months = Array.from({ length: 12 }, () => ({ books: 0, pages: 0 }));
  const byYear = new Map(years.map((y) => [y, { year: y, books: 0, pages: 0 }]));
  const authors = new Map();
  const decades = new Map();
  const genres = new Map();
  const formats = new Map();
  const periodRatings = new Map();
  let pages = 0, ratingSum = 0, rated = 0, rereads = 0, daysSum = 0, daysCount = 0;

  for (const r of rows) {
    const p = r.pages || 0;
    pages += p;
    if (r.rating) {
      ratings[r.rating - 1]++;
      ratingSum += r.rating;
      rated++;
      const prev = periodRatings.get(r.book_id);
      if (!prev || r.rating > prev.rating || (r.rating === prev.rating && r.finished_on >= prev.finished_on)) {
        periodRatings.set(r.book_id, { rating: r.rating, finished_on: r.finished_on });
      }
    }
    if (r.reread) rereads++;
    const m = months[Number(r.finished_on.slice(5, 7)) - 1];
    if (m) { m.books++; m.pages += p; }
    const y = byYear.get(Number(r.finished_on.slice(0, 4)));
    if (y) { y.books++; y.pages += p; }
    for (const a of JSON.parse(r.authors || '[]').slice(0, 1)) {
      const entry = authors.get(a) || { name: a, books: 0, pages: 0 };
      entry.books++; entry.pages += p;
      authors.set(a, entry);
    }
    for (const gid of rec.genresOf(JSON.parse(r.subjects || '[]'))) {
      const entry = genres.get(gid) || { id: gid, label: rec.genre(gid).label, books: 0, pages: 0 };
      entry.books++; entry.pages += p;
      genres.set(gid, entry);
    }
    if (r.format && FORMAT_LABELS[r.format]) {
      const entry = formats.get(r.format) || { id: r.format, label: FORMAT_LABELS[r.format], books: 0, pages: 0 };
      entry.books++; entry.pages += p;
      formats.set(r.format, entry);
    }
    if (r.pub_year) {
      const d = Math.floor(r.pub_year / 10) * 10;
      const entry = decades.get(d) || { decade: d, count: 0, books: new Map() };
      entry.count++;
      if (!entry.books.has(r.book_id)) entry.books.set(r.book_id, { id: r.book_id, title: r.title, year: r.pub_year });
      decades.set(d, entry);
    }
    if (r.started_on) {
      const days = (Date.parse(r.finished_on) - Date.parse(r.started_on)) / 86_400_000;
      if (days >= 0) { daysSum += days + 1; daysCount++; }
    }
  }

  for (const r of extraComicPageRows) {
    const p = r.pages || 0;
    pages += p;
    const m = months[Number(r.finished_on.slice(5, 7)) - 1];
    if (m) m.pages += p;
    const y = byYear.get(Number(r.finished_on.slice(0, 4)));
    if (y) y.pages += p;
  }

  for (const g of doneGuides) {
    if (g.rating_exact != null) {
      const bucket = Math.min(10, Math.max(1, Math.round(g.rating_exact)));
      ratings[bucket - 1]++;
      ratingSum += g.rating_exact;
      rated++;
    }
    if (!g.finished_on) continue;
    const m = months[Number(g.finished_on.slice(5, 7)) - 1];
    if (m) m.books++;
    const y = byYear.get(Number(g.finished_on.slice(0, 4)));
    if (y) y.books++;
  }

  const ids = [...new Set(rows.map((r) => r.book_id))];
  const booksById = getBookRowsMap(ids);
  const books = ids.map((id) => presentBook(booksById.get(id)));
  const withPages = books.filter((b) => b.pages);
  const sortedByPages = [...withPages].sort((a, b) => b.pages - a.pages);
  // Favoritos do período usam a nota registrada dentro do próprio período, não a última nota global do livro.
  const guideTop = doneGuides
    .filter((g) => g.rating != null)
    .map(({ _sort_at, rating_exact, finished_on, ...g }) => g);
  const top = [
    ...books
      .filter((b) => periodRatings.has(b.id))
      .map((b) => {
        const pr = periodRatings.get(b.id);
        return { ...b, rating: pr.rating, last_finished: pr.finished_on };
      }),
    ...guideTop,
  ]
    .sort((a, b) => b.rating - a.rating || (b.last_finished || '').localeCompare(a.last_finished || ''))
    .slice(0, 5);

  return {
    year: allTime ? 'all' : Number(year),
    years,
    books: rows.length + doneGuides.length,
    unique_books: ids.length + doneGuides.length,
    pages,
    average_rating: rated ? ratingSum / rated / 2 : null,
    rereads,
    dropped,
    average_days: daysCount ? daysSum / daysCount : null,
    reading_time: readingTime({ year: yearStr }),
    ratings,
    months,
    by_year: [...byYear.values()].sort((a, b) => a.year - b.year),
    genres: [...genres.values()].sort((a, b) => b.books - a.books || b.pages - a.pages || a.label.localeCompare(b.label, 'pt-BR')),
    formats: [...formats.values()].sort((a, b) => b.books - a.books || b.pages - a.pages || FORMAT_ORDER.indexOf(a.id) - FORMAT_ORDER.indexOf(b.id)),
    authors: [...authors.values()].sort((a, b) => b.books - a.books || b.pages - a.pages).slice(0, 6),
    decades: [...decades.values()]
      .map(({ decade, count, books: list }) => ({
        decade,
        count,
        books: [...list.values()].sort((a, b) => a.year - b.year || a.title.localeCompare(b.title, 'pt-BR')),
      }))
      .sort((a, b) => a.decade - b.decade),
    longest: sortedByPages[0] || null,
    shortest: sortedByPages[sortedByPages.length - 1] || null,
    top,
    stack: withPages.slice(-60),
    goal: goal({ doneGuides: allDoneGuides }),
  };
}

// ---- Exportação ----

export function exportAll() {
  const q = (sql) => db.prepare(sql).all();
  return {
    exported_at: new Date().toISOString(),
    app: 'orelha',
    settings: exportSettings(),
    books: q(`SELECT b.* FROM books b WHERE
      EXISTS (SELECT 1 FROM shelf s WHERE s.book_id = b.id) OR EXISTS (SELECT 1 FROM logs l WHERE l.book_id = b.id)
      OR EXISTS (SELECT 1 FROM list_items i WHERE i.book_id = b.id) OR EXISTS (SELECT 1 FROM collection_items ci WHERE ci.book_id = b.id)
      OR EXISTS (SELECT 1 FROM quotes c WHERE c.book_id = b.id) OR EXISTS (SELECT 1 FROM favorites f WHERE f.book_id = b.id)
      OR EXISTS (SELECT 1 FROM progress p WHERE p.book_id = b.id) OR EXISTS (SELECT 1 FROM drops d WHERE d.book_id = b.id)
      OR EXISTS (SELECT 1 FROM loans ln WHERE ln.book_id = b.id)
      OR EXISTS (SELECT 1 FROM reading_guide_items rgi WHERE rgi.book_id = b.id)`),
    shelf: q('SELECT * FROM shelf'),
    logs: q('SELECT * FROM logs'),
    loans: q('SELECT * FROM loans'),
    drops: q('SELECT * FROM drops'),
    progress: q('SELECT * FROM progress'),
    quotes: q('SELECT * FROM quotes'),
    dismissed_quotes: q('SELECT * FROM dismissed_quotes'),
    lists: q('SELECT * FROM lists'),
    list_items: q('SELECT * FROM list_items'),
    collections: q('SELECT * FROM collections'),
    collection_items: q('SELECT * FROM collection_items'),
    favorites: q('SELECT * FROM favorites'),
    reading_guides: q('SELECT * FROM reading_guides'),
    reading_guide_items: q('SELECT * FROM reading_guide_items'),
  };
}

const csvCell = (v) => {
  if (v === null || v === undefined) return '';
  let s = String(v);
  // Evita que planilhas interpretem o texto de uma resenha como fórmula.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function exportCsv() {
  const rows = db.prepare(`SELECT b.title, b.authors, b.isbn, b.pages, b.year, b.media_type, l.rating, l.finished_on, l.started_on, l.reread, l.format, l.review, s.status, s.liked, s.owned_formats,
      al.borrower AS loan_borrower, al.lent_on AS loan_lent_on, al.notes AS loan_notes
    FROM logs l JOIN books b ON b.id = l.book_id
    LEFT JOIN shelf s ON s.book_id = b.id
    LEFT JOIN loans al ON al.book_id = b.id AND al.returned_on IS NULL
    UNION ALL
    SELECT b.title, b.authors, b.isbn, b.pages, b.year, b.media_type, NULL, NULL, s.started_on, 0, NULL, NULL, s.status, s.liked, s.owned_formats,
      al.borrower AS loan_borrower, al.lent_on AS loan_lent_on, al.notes AS loan_notes
    FROM books b
    LEFT JOIN shelf s ON s.book_id = b.id
    LEFT JOIN loans al ON al.book_id = b.id AND al.returned_on IS NULL
    WHERE (s.status IS NOT NULL OR (s.owned_formats IS NOT NULL AND s.owned_formats != '[]') OR al.id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM logs l WHERE l.book_id = b.id)`).all();
  const header = [
    'Título', 'Autores', 'ISBN', 'Páginas', 'Ano', 'Nota', 'Terminado em', 'Começado em',
    'Releitura', 'Formato', 'Resenha', 'Status', 'Marcou', 'Posse',
    'Emprestado para', 'Emprestado em', 'Obs. empréstimo', 'Tipo de obra',
  ];
  const lines = rows.map((r) => [
    r.title, JSON.parse(r.authors || '[]').join('; '), r.isbn, r.pages, r.year,
    r.rating ? r.rating / 2 : '', r.finished_on, r.started_on, r.reread ? 'sim' : '', r.format, r.review, r.status, r.liked ? 'sim' : '',
    parseOwnedFormats(r.owned_formats).join('; '),
    r.loan_borrower, r.loan_lent_on, r.loan_notes,
    r.media_type === 'comic' ? 'Quadrinho' : 'Livro',
  ].map(csvCell).join(','));
  return [header.join(','), ...lines].join('\n');
}

// ---- Dados de exemplo ----

export function hasDemoData() {
  return !!db.prepare(`SELECT 1 FROM logs WHERE demo = 1 UNION SELECT 1 FROM shelf WHERE demo = 1 UNION SELECT 1 FROM lists WHERE demo = 1 UNION SELECT 1 FROM collections WHERE demo = 1 UNION SELECT 1 FROM loans WHERE demo = 1 UNION SELECT 1 FROM reading_guides WHERE demo = 1 LIMIT 1`).get();
}

// Remove só o que foi semeado; o que o usuário registrou continua lá.
export function clearDemoData() {
  transaction(() => {
    db.exec(`
      DELETE FROM favorites WHERE demo = 1;
      DELETE FROM lists WHERE demo = 1;
      DELETE FROM collections WHERE demo = 1;
      DELETE FROM reading_guides WHERE demo = 1;
      DELETE FROM quotes WHERE demo = 1;
      DELETE FROM progress WHERE demo = 1;
      DELETE FROM drops WHERE demo = 1;
      DELETE FROM loans WHERE demo = 1;
      DELETE FROM logs WHERE demo = 1;
      DELETE FROM shelf WHERE demo = 1
        AND NOT EXISTS (SELECT 1 FROM logs l WHERE l.book_id = shelf.book_id)
        AND NOT EXISTS (SELECT 1 FROM loans ln WHERE ln.book_id = shelf.book_id)
        AND NOT EXISTS (SELECT 1 FROM progress p WHERE p.book_id = shelf.book_id)
        AND NOT EXISTS (SELECT 1 FROM drops d WHERE d.book_id = shelf.book_id)
        AND NOT EXISTS (SELECT 1 FROM quotes q WHERE q.book_id = shelf.book_id)
        AND NOT EXISTS (SELECT 1 FROM favorites f WHERE f.book_id = shelf.book_id);
      UPDATE shelf SET demo = 0;
    `);
    // A meta só é apagada se ainda for a da demonstração, não uma que o usuário definiu.
    if (getSetting('goal_is_demo')) {
      setSetting('goal', null);
      setSetting('goal_is_demo', null);
    }
  });
}
