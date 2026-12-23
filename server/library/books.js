// Catálogo de livros, busca, cadastro manual e edição de metadados.
import { randomUUID } from 'node:crypto';
import { db, transaction } from '../db.js';
import * as ol from '../openlibrary.js';
import * as rec from '../recommend.js';
import { authorsMatch, sameTitle } from '../text.js';
import {
  BOOK_SELECT,
  HttpError,
  asDate,
  asInt,
  asIsbn,
  asSubjects,
  clampText,
  getBookRow,
  getBookRowsMap,
  maybePruneExpiredApiCache,
  normalizeOwnedFormats,
  presentBook,
  requireBook,
  today,
} from './shared.js';

// Guarda metadados vindos de fora sem pisar em edições do usuário.
export function upsertFromOl(doc) {
  if (!doc.ol_key) {
    const existing = doc.isbn && db.prepare('SELECT id FROM books WHERE isbn = ?').get(doc.isbn);
    if (existing) return existing.id;
    // Sem ISBN, o identificador da loja evita um cadastro novo a cada busca.
    const id = doc.apple_id ? `ap_${doc.apple_id}` : `b_${randomUUID().slice(0, 12)}`;
    db.prepare(`INSERT INTO books (id, title, title_is_pt, subtitle, authors, year, pages, isbn, cover_id, cover_isbn, description, subjects, source)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
      .run(id, doc.title, doc.title_is_pt || 0, doc.subtitle ?? null, JSON.stringify(doc.authors || []), doc.year ?? null,
        doc.pages ?? null, doc.isbn ?? null, doc.cover_id ?? null, doc.cover_isbn ?? null, doc.description ?? null,
        JSON.stringify(doc.subjects || []), doc.source || 'brasilapi');
    return id;
  }
  const existing = db.prepare('SELECT * FROM books WHERE ol_key = ?').get(doc.ol_key);
  if (!existing) {
    db.prepare(`INSERT INTO books (id, ol_key, title, title_is_pt, original_title, subtitle, authors, year, pages, isbn, cover_id, subjects)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(doc.ol_key, doc.ol_key, doc.title, doc.title_is_pt, doc.original_title, doc.subtitle,
        JSON.stringify(doc.authors), doc.year, doc.pages, doc.isbn, doc.cover_id, JSON.stringify(doc.subjects));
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
  return db.prepare(`${BOOK_SELECT} WHERE b.source != 'openlibrary' AND b.title LIKE ?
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
  const docs = await ol.searchBooks(q);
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
  const authors = parseAuthors(body.authors);
  const year = asInt(body.year, { min: 1, message: 'Ano inválido.' });
  const pages = asInt(body.pages, { min: 1, message: 'Número de páginas inválido.' });
  const isbn = asIsbn(body.isbn);
  const description = clampText(body.description, 10_000);
  const subjects = asSubjects(body.subjects);
  const VALID_STATUS = ['want', 'reading', 'read', 'dropped', null];
  if (body.status !== undefined && !VALID_STATUS.includes(body.status)) throw new HttpError(400, 'Status inválido.');
  const owned = body.owned_formats !== undefined ? normalizeOwnedFormats(body.owned_formats) : undefined;
  const droppedOn = body.dropped_on !== undefined ? asDate(body.dropped_on) : null;
  return transaction(() => {
    db.prepare(`INSERT INTO books (id, title, title_is_pt, authors, year, pages, isbn, cover_isbn, description, subjects, source, user_edited)
                VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 'manual', 1)`)
      .run(id, title, JSON.stringify(authors), year, pages, isbn, isbn, description, JSON.stringify(subjects));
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

export function updateBook(id, body) {
  const existing = requireBook(id);
  const color = body.color !== undefined ? body.color : undefined;
  if (color !== undefined && !/^#[0-9a-f]{6}$/i.test(color)) throw new HttpError(400, 'Cor inválida.');
  const title = body.title !== undefined ? clampText(body.title, 300) : undefined;
  if (body.title !== undefined && !title) throw new HttpError(400, 'O título é obrigatório.');
  const authors = body.authors !== undefined ? parseAuthors(body.authors) : undefined;
  const pages = body.pages !== undefined ? asInt(body.pages, { min: 1, message: 'Número de páginas inválido.' }) : undefined;
  const year = body.year !== undefined ? asInt(body.year, { min: 1, message: 'Ano inválido.' }) : undefined;
  const isbn = body.isbn !== undefined ? asIsbn(body.isbn) : undefined;
  const description = body.description !== undefined ? clampText(body.description, 10_000) : undefined;
  const subjects = body.subjects !== undefined ? asSubjects(body.subjects) : undefined;

  const onlyFillingPages = pages !== undefined && pages !== null
    && title === undefined && authors === undefined && year === undefined
    && isbn === undefined && description === undefined && subjects === undefined;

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
    return presentBook(getBookRow(id));
  });
}
