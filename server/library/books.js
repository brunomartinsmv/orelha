// Catálogo de livros, busca, cadastro manual e edição de metadados.
import { randomUUID } from 'node:crypto';
import { db, transaction } from '../db.js';
import * as ol from '../openlibrary.js';
import * as rec from '../recommend.js';
import { authorsMatch, sameTitle } from '../text.js';
import {
  BOOK_SELECT,
  HttpError,
  asCharacters,
  asComicFormat,
  asCredits,
  asDate,
  asInt,
  asIsbn,
  asMediaType,
  asSubjects,
  clampText,
  getBookRow,
  getBookRowsMap,
  maxBookYear,
  maybePruneExpiredApiCache,
  normalizeOwnedFormats,
  presentBook,
  requireBook,
  today,
} from './shared.js';

function isCacheOnlyBook(bookId) {
  const row = db.prepare(`SELECT 1 FROM books b
    LEFT JOIN shelf s ON s.book_id = b.id
    WHERE b.id = ? AND b.user_edited = 0
      AND s.status IS NULL AND COALESCE(s.owned_formats, '[]') = '[]'
      AND NOT EXISTS (SELECT 1 FROM logs l WHERE l.book_id = b.id)
      AND NOT EXISTS (SELECT 1 FROM list_items li WHERE li.book_id = b.id)
      AND NOT EXISTS (SELECT 1 FROM collection_items ci WHERE ci.book_id = b.id)
      AND NOT EXISTS (SELECT 1 FROM favorites f WHERE f.book_id = b.id)
      AND NOT EXISTS (SELECT 1 FROM quotes q WHERE q.book_id = b.id)
      AND NOT EXISTS (SELECT 1 FROM progress p WHERE p.book_id = b.id)
      AND NOT EXISTS (SELECT 1 FROM loans ln WHERE ln.book_id = b.id)
      AND NOT EXISTS (SELECT 1 FROM reading_guide_items rgi WHERE rgi.book_id = b.id)
    LIMIT 1`).get(bookId);
  return !!row;
}

function syncCacheMediaType(bookId, doc, mediaType) {
  if (!isCacheOnlyBook(bookId)) return;
  if (mediaType === 'comic') {
    db.prepare(`UPDATE books SET
        media_type = 'comic',
        comic_format = COALESCE(?, comic_format),
        publisher = COALESCE(?, publisher),
        collects = COALESCE(?, collects)
      WHERE id = ?`).run(doc.comic_format ?? null, doc.publisher ?? null, doc.collects ?? null, bookId);
  } else {
    db.prepare(`UPDATE books SET media_type = 'book' WHERE id = ? AND media_type != 'book'`).run(bookId);
  }
}

// Guarda metadados vindos de fora sem pisar em edições do usuário.
export function upsertFromOl(doc) {
  const mediaType = doc.media_type === 'comic' ? 'comic' : 'book';
  if (!doc.ol_key) {
    const existingByIsbn = doc.isbn && db.prepare('SELECT id FROM books WHERE isbn = ?').get(doc.isbn);
    if (existingByIsbn) {
      syncCacheMediaType(existingByIsbn.id, doc, mediaType);
      return existingByIsbn.id;
    }
    // Sem ISBN, o identificador da loja evita um cadastro novo a cada busca.
    const applePrefix = doc.apple_country === 'us' ? 'ap_us_' : 'ap_';
    const id = doc.apple_id ? `${applePrefix}${doc.apple_id}` : `b_${randomUUID().slice(0, 12)}`;
    const existingById = doc.apple_id && db.prepare('SELECT id FROM books WHERE id = ?').get(id);
    if (existingById) {
      syncCacheMediaType(existingById.id, doc, mediaType);
      return existingById.id;
    }
    db.prepare(`INSERT INTO books (
        id, title, title_is_pt, subtitle, authors, year, pages, isbn, cover_id, cover_isbn,
        description, subjects, media_type, comic_format, publisher, series_name, series_year,
        issue_number, issues_count, collects, credits_json, characters, universe, source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
      .run(
        id, doc.title, doc.title_is_pt || 0, doc.subtitle ?? null, JSON.stringify(doc.authors || []), doc.year ?? null,
        doc.pages ?? null, doc.isbn ?? null, doc.cover_id ?? null, doc.cover_isbn ?? null, doc.description ?? null,
        JSON.stringify(doc.subjects || []), mediaType, doc.comic_format ?? null, doc.publisher ?? null,
        doc.series_name ?? null, doc.series_year ?? null, doc.issue_number ?? null, doc.issues_count ?? null,
        doc.collects ?? null, doc.credits ? JSON.stringify(doc.credits) : null,
        JSON.stringify(doc.characters || []), doc.universe ?? null, doc.source || 'brasilapi',
      );
    return id;
  }
  const existing = db.prepare('SELECT * FROM books WHERE ol_key = ?').get(doc.ol_key);
  if (!existing) {
    db.prepare(`INSERT INTO books (id, ol_key, title, title_is_pt, original_title, subtitle, authors, year, pages, isbn, cover_id, subjects, media_type, comic_format)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(doc.ol_key, doc.ol_key, doc.title, doc.title_is_pt, doc.original_title, doc.subtitle,
        JSON.stringify(doc.authors), doc.year, doc.pages, doc.isbn, doc.cover_id, JSON.stringify(doc.subjects),
        mediaType, doc.comic_format ?? null);
    return doc.ol_key;
  }
  if (!existing.user_edited) {
    // Título só muda se o novo é em português; um resultado sem edição pt não desfaz uma tradução.
    const usePt = doc.title_is_pt && !existing.title_is_pt;
    db.prepare(`UPDATE books SET
        title = ?, title_is_pt = ?, original_title = ?,
        pages = COALESCE(pages, ?), year = COALESCE(year, ?), isbn = COALESCE(isbn, ?),
        cover_id = CASE WHEN ? THEN COALESCE(?, cover_id) ELSE COALESCE(cover_id, ?) END
      WHERE id = ?`)
      .run(usePt ? doc.title : existing.title, usePt ? 1 : existing.title_is_pt,
        usePt ? doc.original_title : existing.original_title,
        doc.pages, doc.year, doc.isbn, usePt ? 1 : 0, doc.cover_id, doc.cover_id, existing.id);
    if (existing.media_type !== mediaType) syncCacheMediaType(existing.id, doc, mediaType);
  }
  return existing.id;
}

export function presentDocs(docs, { excludeId } = {}) {
  const ids = [];
  for (const doc of docs) {
    const id = upsertFromOl(doc);
    if (id === excludeId) continue;
    ids.push(id);
  }
  const byId = getBookRowsMap(ids);
  return ids.map((id) => presentBook(byId.get(id)));
}

export function searchLocal(q) {
  if (!q?.trim()) return [];
  return db.prepare(`${BOOK_SELECT} WHERE b.media_type = 'book' AND b.source != 'openlibrary' AND b.title LIKE ?
    AND ((b.source NOT IN ('wikidata', 'series', 'applebooks') AND substr(b.id, 1, 2) != 's_')
      OR s.status IS NOT NULL OR s.owned_formats != '[]'
      OR EXISTS (SELECT 1 FROM logs l WHERE l.book_id = b.id)
      OR EXISTS (SELECT 1 FROM list_items li WHERE li.book_id = b.id)
      OR EXISTS (SELECT 1 FROM collection_items ci WHERE ci.book_id = b.id)
      OR EXISTS (SELECT 1 FROM favorites f WHERE f.book_id = b.id)
      OR EXISTS (SELECT 1 FROM quotes q WHERE q.book_id = b.id)
      OR EXISTS (SELECT 1 FROM progress p WHERE p.book_id = b.id)
      OR EXISTS (SELECT 1 FROM loans ln WHERE ln.book_id = b.id))
    LIMIT 5`).all(`%${q.trim()}%`).map(presentBook);
}

export async function search(q) {
  if (!q?.trim()) return [];
  maybePruneExpiredApiCache();
  const docs = await ol.searchBooks(q, { interactive: true });
  // O que já está na sua estante também aparece mesmo sem cadastro na Open Library.
  const local = searchLocal(q);
  const isLocal = (doc) => local.some((b) => sameTitle(b.title, doc.title) && authorsMatch(b.authors, doc.authors));
  const results = transaction(() => presentDocs(docs.filter((d) => d.source !== 'applebooks' || !isLocal(d))));
  const seen = new Set(results.map((b) => b.id));
  return [...local.filter((r) => !seen.has(r.id)), ...results];
}

export async function ensureDetails(id) {
  let row = getBookRow(id);
  if (!row && /^OL\d+W$/.test(id)) {
    const doc = await ol.fetchWorkDoc(id);
    if (!doc) throw new HttpError(404, 'Livro não encontrado.');
    upsertFromOl(doc);
    row = getBookRow(id);
  }
  if (!row) throw new HttpError(404, 'Livro não encontrado.');
  if (row.ol_key && !row.details_at) {
    const details = await ol.workDetails(row.ol_key).catch(() => null);
    if (details) {
      // Condiciona no SQL ao valor atual de user_edited: evita race se o leitor editou durante o fetch.
      db.prepare(`UPDATE books SET
          description = CASE WHEN user_edited = 0 THEN COALESCE(description, ?) ELSE description END,
          subjects = CASE WHEN user_edited = 0 AND subjects = '[]' THEN ? ELSE subjects END,
          cover_id = COALESCE(cover_id, ?),
          details_at = datetime('now')
        WHERE id = ?`)
        .run(details.description, JSON.stringify(details.subjects), details.cover_id, id);
      row = getBookRow(id);
    }
  }
  return row;
}

export function listGenres() {
  return rec.GENRES.map(({ id, label }) => ({ id, label }));
}

function parseAuthors(input) {
  if (Array.isArray(input)) {
    return input.map((a) => String(a ?? '').trim()).filter(Boolean);
  }
  return String(input || '').split(/[,;]/).map((a) => a.trim()).filter(Boolean);
}

export function createManualBook(body) {
  const title = clampText(body.title, 300);
  if (!title) throw new HttpError(400, 'O título é obrigatório.');
  const id = `m_${randomUUID().slice(0, 12)}`;
  const mediaType = asMediaType(body.media_type);
  const comicFormat = asComicFormat(body.comic_format);
  const publisher = clampText(body.publisher, 80);
  const seriesName = clampText(body.series_name, 160);
  const maxYear = maxBookYear();
  const seriesYear = asInt(body.series_year, { min: 1900, max: maxYear, message: 'Ano da série inválido.' });
  const issueNumber = clampText(body.issue_number, 32);
  const issuesCount = asInt(body.issues_count, { min: 1, message: 'Número de edições inválido.' });
  const currentIssue = asInt(body.current_issue, { min: 0, message: 'Edição atual inválida.' });
  if (issuesCount !== null && currentIssue !== null && currentIssue > issuesCount) {
    throw new HttpError(400, `Este quadrinho reúne ${issuesCount} edições.`);
  }
  const collects = clampText(body.collects, 300);
  const credits = asCredits(body.credits);
  const characters = asCharacters(body.characters);
  const universe = clampText(body.universe, 80);

  let authors = parseAuthors(body.authors);
  if (!authors.length && credits) {
    authors = [...new Set([...(credits.writer || []), ...(credits.artist || [])])].slice(0, 6);
  }
  const year = asInt(body.year, { min: 1, max: maxYear, message: 'Ano inválido.' });
  const pages = asInt(body.pages, { min: 1, message: 'Número de páginas inválido.' });
  const isbn = asIsbn(body.isbn);
  const description = clampText(body.description, 10_000);
  let subjects = asSubjects(body.subjects);
  if (mediaType === 'comic' && !subjects.length) subjects = ['Quadrinhos'];
  const VALID_STATUS = ['want', 'reading', 'read', 'dropped', null];
  if (body.status !== undefined && !VALID_STATUS.includes(body.status)) throw new HttpError(400, 'Status inválido.');
  const owned = body.owned_formats !== undefined ? normalizeOwnedFormats(body.owned_formats) : undefined;
  const droppedOn = body.dropped_on !== undefined ? asDate(body.dropped_on) : null;
  return transaction(() => {
    db.prepare(`INSERT INTO books (
        id, title, title_is_pt, authors, year, pages, isbn, cover_isbn, description, subjects,
        media_type, comic_format, publisher, series_name, series_year, issue_number,
        issues_count, current_issue, collects, credits_json, characters, universe,
        source, user_edited
      ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', 1)`)
      .run(
        id, title, JSON.stringify(authors), year, pages, isbn, isbn, description, JSON.stringify(subjects),
        mediaType, comicFormat, publisher, seriesName, seriesYear, issueNumber,
        issuesCount, currentIssue, collects, credits ? JSON.stringify(credits) : null,
        JSON.stringify(characters), universe,
      );
    if (body.status !== undefined || owned !== undefined) {
      db.prepare('INSERT INTO shelf (book_id, status, owned_formats, started_on) VALUES (?, ?, ?, ?)')
        .run(id, body.status ?? null, JSON.stringify(owned ?? []), body.status === 'reading' ? today() : null);
      if (body.status === 'dropped') {
        db.prepare(`INSERT INTO drops (book_id, dropped_on, created_at) VALUES (?, ?, datetime('now'))`)
          .run(id, droppedOn || today());
      }
    }
    return presentBook(getBookRow(id));
  });
}

const EDITABLE_FIELDS = new Set([
  'color', 'title', 'authors', 'pages', 'year', 'isbn', 'description', 'subjects',
  'media_type', 'comic_format', 'publisher', 'series_name', 'series_year', 'issue_number',
  'issues_count', 'current_issue', 'collects', 'credits', 'characters', 'universe',
]);

// Apaga o cadastro manual e, em cascata, tudo o que foi registrado nele.
// Obras de catálogo ficam: voltariam na próxima busca e basta tirá-las da estante.
export function deleteBook(id) {
  const row = requireBook(id);
  if (row.source !== 'manual') throw new HttpError(409, 'Só livros cadastrados à mão podem ser apagados. Tire este da estante.');
  db.prepare('DELETE FROM books WHERE id = ?').run(id);
  return row;
}

export function updateBook(id, body) {
  const existing = requireBook(id);
  const unknown = Object.keys(body).filter((key) => !EDITABLE_FIELDS.has(key));
  if (unknown.length) {
    throw new HttpError(400, `Campo não editável aqui: ${unknown.slice(0, 5).map((key) => key.slice(0, 40)).join(', ')}. Status e página ficam em PUT /shelf; notas, em /logs.`);
  }
  const color = body.color !== undefined ? body.color : undefined;
  if (color !== undefined && !/^#[0-9a-f]{6}$/i.test(color)) throw new HttpError(400, 'Cor inválida.');
  const title = body.title !== undefined ? clampText(body.title, 300) : undefined;
  if (body.title !== undefined && !title) throw new HttpError(400, 'O título é obrigatório.');
  const authors = body.authors !== undefined ? parseAuthors(body.authors) : undefined;
  const maxYear = maxBookYear();
  const pages = body.pages !== undefined ? asInt(body.pages, { min: 1, message: 'Número de páginas inválido.' }) : undefined;
  const year = body.year !== undefined ? asInt(body.year, { min: 1, max: maxYear, message: 'Ano inválido.' }) : undefined;
  const isbn = body.isbn !== undefined ? asIsbn(body.isbn) : undefined;
  const description = body.description !== undefined ? clampText(body.description, 10_000) : undefined;
  const subjects = body.subjects !== undefined ? asSubjects(body.subjects) : undefined;

  const mediaType = body.media_type !== undefined ? asMediaType(body.media_type) : undefined;
  const comicFormat = body.comic_format !== undefined ? asComicFormat(body.comic_format) : undefined;
  const publisher = body.publisher !== undefined ? clampText(body.publisher, 80) : undefined;
  const seriesName = body.series_name !== undefined ? clampText(body.series_name, 160) : undefined;
  const seriesYear = body.series_year !== undefined ? asInt(body.series_year, { min: 1900, max: maxYear, message: 'Ano da série inválido.' }) : undefined;
  const issueNumber = body.issue_number !== undefined ? clampText(body.issue_number, 32) : undefined;
  const issuesCount = body.issues_count !== undefined ? asInt(body.issues_count, { min: 1, message: 'Número de edições inválido.' }) : undefined;
  const currentIssue = body.current_issue !== undefined ? asInt(body.current_issue, { min: 0, message: 'Edição atual inválida.' }) : undefined;
  const collects = body.collects !== undefined ? clampText(body.collects, 300) : undefined;
  const credits = body.credits !== undefined ? asCredits(body.credits) : undefined;
  const characters = body.characters !== undefined ? asCharacters(body.characters) : undefined;
  const universe = body.universe !== undefined ? clampText(body.universe, 80) : undefined;

  const hasComicMeta = mediaType !== undefined || comicFormat !== undefined || publisher !== undefined
    || seriesName !== undefined || seriesYear !== undefined || issueNumber !== undefined
    || issuesCount !== undefined || collects !== undefined || credits !== undefined
    || characters !== undefined || universe !== undefined;

  const onlyFillingPages = pages !== undefined && pages !== null
    && title === undefined && authors === undefined && year === undefined
    && isbn === undefined && description === undefined && subjects === undefined && !hasComicMeta;

  return transaction(() => {
    if (color !== undefined) db.prepare('UPDATE books SET color = ? WHERE id = ?').run(color, id);
    if (title !== undefined) db.prepare('UPDATE books SET title = ?, user_edited = 1 WHERE id = ?').run(title, id);
    if (authors !== undefined) db.prepare('UPDATE books SET authors = ?, user_edited = 1 WHERE id = ?').run(JSON.stringify(authors), id);
    if (pages !== undefined) {
      if (onlyFillingPages) db.prepare('UPDATE books SET pages = ? WHERE id = ?').run(pages, id);
      else db.prepare('UPDATE books SET pages = ?, user_edited = 1 WHERE id = ?').run(pages, id);
    }
    if (year !== undefined) db.prepare('UPDATE books SET year = ?, user_edited = 1 WHERE id = ?').run(year, id);
    if (isbn !== undefined) {
      const resetColor = !existing.cover_id && !existing.cover_file && existing.cover_isbn !== isbn;
      db.prepare(`UPDATE books SET isbn = ?,
        cover_isbn = CASE WHEN cover_id IS NULL AND cover_file IS NULL THEN ? ELSE cover_isbn END,
        color = CASE WHEN ? THEN NULL ELSE color END,
        user_edited = 1 WHERE id = ?`).run(isbn, isbn, resetColor ? 1 : 0, id);
    }
    if (description !== undefined) db.prepare('UPDATE books SET description = ?, user_edited = 1 WHERE id = ?').run(description, id);
    if (subjects !== undefined) db.prepare('UPDATE books SET subjects = ?, user_edited = 1 WHERE id = ?').run(JSON.stringify(subjects), id);
    if (mediaType !== undefined) db.prepare('UPDATE books SET media_type = ?, user_edited = 1 WHERE id = ?').run(mediaType, id);
    if (comicFormat !== undefined) db.prepare('UPDATE books SET comic_format = ?, user_edited = 1 WHERE id = ?').run(comicFormat, id);
    if (publisher !== undefined) db.prepare('UPDATE books SET publisher = ?, user_edited = 1 WHERE id = ?').run(publisher, id);
    if (seriesName !== undefined) db.prepare('UPDATE books SET series_name = ?, user_edited = 1 WHERE id = ?').run(seriesName, id);
    if (seriesYear !== undefined) db.prepare('UPDATE books SET series_year = ?, user_edited = 1 WHERE id = ?').run(seriesYear, id);
    if (issueNumber !== undefined) db.prepare('UPDATE books SET issue_number = ?, user_edited = 1 WHERE id = ?').run(issueNumber, id);
    if (issuesCount !== undefined) {
      db.prepare('UPDATE books SET issues_count = ?, user_edited = 1 WHERE id = ?').run(issuesCount, id);
      if (currentIssue === undefined && issuesCount !== null && existing.current_issue != null && existing.current_issue > issuesCount) {
        db.prepare('UPDATE books SET current_issue = ? WHERE id = ?').run(issuesCount, id);
      }
    }
    if (currentIssue !== undefined) {
      const cap = issuesCount !== undefined ? issuesCount : existing.issues_count;
      if (cap && currentIssue !== null && currentIssue > cap) throw new HttpError(400, `Este quadrinho reúne ${cap} edições.`);
      db.prepare('UPDATE books SET current_issue = ? WHERE id = ?').run(currentIssue, id);
    }
    if (collects !== undefined) db.prepare('UPDATE books SET collects = ?, user_edited = 1 WHERE id = ?').run(collects, id);
    if (credits !== undefined) {
      db.prepare('UPDATE books SET credits_json = ?, user_edited = 1 WHERE id = ?').run(credits ? JSON.stringify(credits) : null, id);
      if (authors === undefined && credits) {
        const derived = [...new Set([...(credits.writer || []), ...(credits.artist || [])])].slice(0, 6);
        if (derived.length) db.prepare('UPDATE books SET authors = ? WHERE id = ?').run(JSON.stringify(derived), id);
      }
    }
    if (characters !== undefined) db.prepare('UPDATE books SET characters = ?, user_edited = 1 WHERE id = ?').run(JSON.stringify(characters), id);
    if (universe !== undefined) db.prepare('UPDATE books SET universe = ?, user_edited = 1 WHERE id = ?').run(universe, id);
    return presentBook(getBookRow(id));
  });
}
