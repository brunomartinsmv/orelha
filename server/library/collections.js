// Listas personalizadas, coleções e descoberta/atualização de séries.
import { db, transaction } from '../db.js';
import * as ol from '../openlibrary.js';
import * as rec from '../recommend.js';
import * as seriesApi from '../series.js';
import {
  BOOK_LOGS_CTE,
  BOOK_SELECT,
  HttpError,
  OWNED_FORMATS,
  applyShelfStatusChange,
  bookHasLog,
  clampText,
  ensureShelf,
  getBookRow,
  getBookRowsMap,
  hasActiveLoan,
  normalizeOwnedFormats,
  parseOwnedFormats,
  presentBook,
  requireBook,
  today,
} from './shared.js';
import { ensureDetails, upsertFromOl } from './books.js';

// ---- Listas ----

export function allLists() {
  const lists = db.prepare('SELECT l.*, (SELECT COUNT(*) FROM list_items i WHERE i.list_id = l.id) AS count FROM lists l ORDER BY l.id DESC').all();
  if (!lists.length) return [];
  const previewRows = db.prepare(`SELECT list_id, book_id FROM (
      SELECT list_id, book_id, ROW_NUMBER() OVER (PARTITION BY list_id ORDER BY position) AS rn
      FROM list_items
    ) WHERE rn <= 5 ORDER BY list_id, rn`).all();
  const booksById = getBookRowsMap(previewRows.map((r) => r.book_id));
  const byList = new Map();
  for (const r of previewRows) {
    const book = booksById.get(r.book_id);
    if (!book) continue;
    let arr = byList.get(r.list_id);
    if (!arr) { arr = []; byList.set(r.list_id, arr); }
    arr.push(presentBook(book));
  }
  return lists.map((l) => ({
    ...l,
    ranked: !!l.ranked,
    preview: byList.get(l.id) || [],
  }));
}

export function createList(body) {
  const title = clampText(body.title, 120);
  if (!title) throw new HttpError(400, 'Dê um nome à lista.');
  const { lastInsertRowid } = db.prepare('INSERT INTO lists (title, description, ranked) VALUES (?, ?, ?)')
    .run(title, clampText(body.description, 1000), body.ranked ? 1 : 0);
  return getList(lastInsertRowid);
}

export function getList(id) {
  const list = db.prepare('SELECT * FROM lists WHERE id = ?').get(id);
  if (!list) throw new HttpError(404, 'Lista não encontrada.');
  return {
    ...list,
    ranked: !!list.ranked,
    books: db.prepare(`${BOOK_SELECT} JOIN list_items i ON i.book_id = b.id WHERE i.list_id = ? ORDER BY i.position`).all(id).map(presentBook),
  };
}

export function updateList(id, body) {
  getList(id);
  const nextTitle = body.title !== undefined ? clampText(body.title, 120) : undefined;
  if (body.title !== undefined && !nextTitle) throw new HttpError(400, 'Dê um nome à lista.');
  transaction(() => {
    if (nextTitle !== undefined) db.prepare('UPDATE lists SET title = ? WHERE id = ?').run(nextTitle, id);
    if (body.description !== undefined) db.prepare('UPDATE lists SET description = ? WHERE id = ?').run(clampText(body.description, 1000), id);
    if (body.ranked !== undefined) db.prepare('UPDATE lists SET ranked = ? WHERE id = ?').run(body.ranked ? 1 : 0, id);
    if (Array.isArray(body.order)) {
      const stmt = db.prepare('UPDATE list_items SET position = ? WHERE list_id = ? AND book_id = ?');
      body.order.forEach((bookId, i) => stmt.run(i, id, String(bookId)));
    }
  });
  return getList(id);
}

export function deleteList(id) {
  db.prepare('DELETE FROM lists WHERE id = ?').run(id);
}

export function addListItem(listId, bookId) {
  getList(listId);
  requireBook(bookId);
  const next = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS n FROM list_items WHERE list_id = ?').get(listId).n;
  db.prepare('INSERT INTO list_items (list_id, book_id, position) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(listId, bookId, next);
  return getList(listId);
}

export function removeListItem(listId, bookId) {
  db.prepare('DELETE FROM list_items WHERE list_id = ? AND book_id = ?').run(listId, bookId);
  return getList(listId);
}

// ---- Coleções / Séries ----

function parseDismissedKeys(raw) {
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch { /* ignora */ }
  }
  return [...new Set(list.map((k) => String(k || '').trim().slice(0, 120)).filter(Boolean))];
}

export function bookCollections(bookId) {
  return db.prepare(`SELECT c.id, c.title, c.external_key, ci.position, ci.volume_label,
      (SELECT COUNT(*) FROM collection_items x WHERE x.collection_id = c.id) AS total,
      (SELECT COUNT(*) FROM collection_items x LEFT JOIN shelf s ON s.book_id = x.book_id
        WHERE x.collection_id = c.id AND (s.status = 'read' OR EXISTS (SELECT 1 FROM logs l WHERE l.book_id = x.book_id))) AS read
    FROM collections c
    JOIN collection_items ci ON ci.collection_id = c.id
    WHERE ci.book_id = ?
    ORDER BY c.title COLLATE NOCASE`).all(bookId);
}

const COLLECTION_ITEMS_SQL = `${BOOK_LOGS_CTE}
  SELECT b.*, s.status, s.liked, s.current_page, s.started_on, s.owned_formats,
    lr.my_rating, ls.last_finished,
    al.id AS active_loan_id, al.borrower AS active_loan_borrower,
    al.lent_on AS active_loan_lent_on, al.notes AS active_loan_notes,
    (ls.book_id IS NOT NULL) AS has_log,
    ci.collection_id, ci.position, ci.volume_label, ci.volume_key
  FROM collection_items ci
  JOIN books b ON b.id = ci.book_id
  LEFT JOIN shelf s ON s.book_id = b.id
  LEFT JOIN log_stats ls ON ls.book_id = b.id
  LEFT JOIN latest_rating lr ON lr.book_id = b.id
  LEFT JOIN loans al ON al.book_id = b.id AND al.returned_on IS NULL`;

function formatCollection(row, itemRows) {
  const books = itemRows.map((r) => ({
    ...presentBook(r),
    has_log: !!r.has_log,
    position: r.position,
    volume_label: r.volume_label ?? null,
    volume_key: r.volume_key ?? null,
    genres: rec.genresOf(JSON.parse(r.subjects || '[]')),
  }));
  let read = 0, reading = 0, want = 0, owned = 0;
  for (const b of books) {
    if (b.status === 'read' || b.has_log) read++;
    else if (b.status === 'reading') reading++;
    else if (b.status === 'want') want++;
    if (b.owned_formats?.length) owned++;
  }
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    source: row.source,
    external_key: row.external_key,
    author: row.author,
    dismissed_keys: parseDismissedKeys(row.dismissed_keys),
    checked_at: row.checked_at,
    created_at: row.created_at,
    total: books.length,
    read,
    reading,
    want,
    owned,
    books,
  };
}

export function allCollections() {
  const rows = db.prepare('SELECT * FROM collections ORDER BY id DESC').all();
  if (!rows.length) return [];
  const allItems = db.prepare(`${COLLECTION_ITEMS_SQL}
    ORDER BY ci.collection_id, ci.position, b.year IS NULL, b.year, b.title`).all();
  const byCollection = new Map();
  for (const item of allItems) {
    let arr = byCollection.get(item.collection_id);
    if (!arr) { arr = []; byCollection.set(item.collection_id, arr); }
    arr.push(item);
  }
  return rows.map((row) => formatCollection(row, byCollection.get(row.id) || []));
}

export function getCollection(id) {
  const row = db.prepare('SELECT * FROM collections WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, 'Coleção não encontrada.');
  const items = db.prepare(`${COLLECTION_ITEMS_SQL}
    WHERE ci.collection_id = ?
    ORDER BY ci.position, b.year IS NULL, b.year, b.title`).all(row.id);
  return formatCollection(row, items);
}

export async function bookSeries(bookId, { summary = false, forceRefresh = false, fetchImpl, olModule = ol } = {}) {
  const row = await ensureDetails(bookId);
  const saved = bookCollections(bookId);
  const raw = await seriesApi.discoverRawSeriesForBook(row, { forceRefresh, fetchImpl });
  if (!raw) return { saved, discovered: null };

  const existingByKey = raw.external_key
    ? db.prepare('SELECT id, title, dismissed_keys FROM collections WHERE external_key = ?').get(raw.external_key)
    : null;
  const existingCollection = existingByKey
    ? {
        id: existingByKey.id,
        title: existingByKey.title,
        book_ids: db.prepare('SELECT book_id FROM collection_items WHERE collection_id = ?').all(existingByKey.id).map((r) => r.book_id),
        dismissed_keys: parseDismissedKeys(existingByKey.dismissed_keys),
      }
    : null;

  if (summary) {
    return {
      saved,
      discovered: {
        title: raw.title,
        source: raw.source,
        external_key: raw.external_key,
        author: raw.author,
        count: raw.total_in_series || raw.items.length,
        truncated: !!raw.truncated,
        existing_collection_id: existingByKey?.id ?? null,
      },
    };
  }

  const discovered = await seriesApi.resolveSeriesBooks(raw, {
    seedBook: presentBook(row),
    olModule,
    upsertFromOl,
    getBookRow,
    presentBook,
    fetchImpl,
  });
  return {
    saved,
    discovered: discovered
      ? { ...discovered, existing_collection_id: existingByKey?.id ?? null, existing_collection: existingCollection }
      : null,
  };
}

function applyShelfRule(bookId, { status, owned, isPrimary, applyOwnershipToAll, day }) {
  ensureShelf(bookId);
  const prev = db.prepare('SELECT status, owned_formats FROM shelf WHERE book_id = ?').get(bookId);
  if (status !== undefined) {
    const keepExisting = !isPrimary && (
      prev?.status === 'read' || prev?.status === 'reading' || prev?.status === 'dropped' || bookHasLog(bookId)
    );
    if (!keepExisting) {
      applyShelfStatusChange(bookId, { prevStatus: prev?.status, status, startedDay: day, droppedDay: day });
    }
  }
  if (owned !== undefined) {
    if (isPrimary) {
      if (!owned.includes('physical') && hasActiveLoan(bookId)) {
        throw new HttpError(409, 'Registre a devolução antes de remover a posse física.', { code: 'active_loan' });
      }
      db.prepare(`UPDATE shelf SET owned_formats = ?, updated_at = datetime('now') WHERE book_id = ?`)
        .run(JSON.stringify(owned), bookId);
    } else if (applyOwnershipToAll && owned.length) {
      const merged = OWNED_FORMATS.filter((f) => parseOwnedFormats(prev?.owned_formats).includes(f) || owned.includes(f));
      db.prepare(`UPDATE shelf SET owned_formats = ?, updated_at = datetime('now') WHERE book_id = ?`)
        .run(JSON.stringify(merged), bookId);
    }
  }
}

export function createCollection(body) {
  const title = clampText(body.title, 120);
  if (!title) throw new HttpError(400, 'Dê um nome à coleção.');
  const description = clampText(body.description, 1000);
  const author = clampText(body.author, 120);
  const source = ['manual', 'wikidata', 'openlibrary'].includes(body.source) ? body.source : 'manual';
  const externalKey = clampText(body.external_key, 80);
  const rawItems = Array.isArray(body.items) ? body.items : [];
  const incomingDismissed = parseDismissedKeys(body.dismissed_keys);
  const apply = body.apply_shelf && typeof body.apply_shelf === 'object' ? body.apply_shelf : null;

  let applyStatus;
  let applyCollectionStatus;
  let applyOwned;
  if (apply) {
    const VALID = ['want', 'reading', 'read', 'dropped', null];
    if (apply.status !== undefined && !VALID.includes(apply.status)) throw new HttpError(400, 'Status inválido.');
    if (apply.collection_status !== undefined && !VALID.includes(apply.collection_status)) throw new HttpError(400, 'Status inválido.');
    applyStatus = apply.status;
    applyCollectionStatus = apply.collection_status !== undefined ? apply.collection_status : (apply.status === 'read' ? 'want' : apply.status);
    applyOwned = apply.owned_formats !== undefined ? normalizeOwnedFormats(apply.owned_formats) : undefined;
  }

  return transaction(() => {
    let collectionId = null;
    let existingDismissed = [];
    if (externalKey) {
      const existing = db.prepare('SELECT id, dismissed_keys FROM collections WHERE external_key = ?').get(externalKey);
      if (existing) {
        collectionId = existing.id;
        existingDismissed = parseDismissedKeys(existing.dismissed_keys);
        db.prepare(`UPDATE collections SET title = ?, author = COALESCE(?, author),
          checked_at = datetime('now') WHERE id = ?`).run(title, author, collectionId);
      }
    }
    if (!collectionId) {
      const { lastInsertRowid } = db.prepare(`INSERT INTO collections (title, description, source, external_key, author, dismissed_keys, checked_at)
        VALUES (?, ?, ?, ?, ?, ?, CASE WHEN ? IS NOT NULL THEN datetime('now') ELSE NULL END)`)
        .run(title, description, source, externalKey, author, JSON.stringify(incomingDismissed), externalKey);
      collectionId = Number(lastInsertRowid);
    }

    let nextPos = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS n FROM collection_items WHERE collection_id = ?').get(collectionId).n;
    const normalizedItems = [];
    const seenIds = new Set();
    for (const raw of rawItems) {
      const bookId = typeof raw === 'string' ? raw : String(raw?.book_id || '');
      if (!bookId || seenIds.has(bookId)) continue;
      const row = requireBook(bookId);
      seenIds.add(bookId);
      const label = typeof raw === 'object' ? clampText(raw.volume_label, 24) : null;
      const volKey = typeof raw === 'object' && raw.volume_key
        ? clampText(raw.volume_key, 120)
        : (row.ol_key ? `ol:${row.ol_key}` : null);
      normalizedItems.push({ bookId, label, volKey, olKey: row.ol_key });
    }

    const primaryId = apply?.primary_book_id ? String(apply.primary_book_id) : null;
    if (primaryId && !seenIds.has(primaryId)) {
      const row = requireBook(primaryId);
      seenIds.add(primaryId);
      normalizedItems.push({ bookId: primaryId, label: null, volKey: row.ol_key ? `ol:${row.ol_key}` : null, olKey: row.ol_key });
    }

    const addedKeys = new Set();
    for (const item of normalizedItems) {
      if (item.volKey) addedKeys.add(item.volKey);
      if (item.olKey) addedKeys.add(`ol:${item.olKey}`);
      const exists = db.prepare('SELECT 1 FROM collection_items WHERE collection_id = ? AND book_id = ?').get(collectionId, item.bookId);
      if (!exists) {
        // Se a coleção já tinha o mesmo volume sob outro book_id (ex.: provisório s_... substituído pela obra real), atualiza in-place sem sobrescrever histórico pessoal.
        const itemKeys = [item.volKey, item.olKey ? `ol:${item.olKey}` : null].filter(Boolean);
        const sameVolume = itemKeys.length
          ? db.prepare(`SELECT ci.book_id,
                (s.status IN ('reading', 'read', 'dropped') OR s.owned_formats != '[]'
                  OR EXISTS (SELECT 1 FROM logs l WHERE l.book_id = ci.book_id)
                  OR EXISTS (SELECT 1 FROM quotes q WHERE q.book_id = ci.book_id)
                  OR EXISTS (SELECT 1 FROM loans ln WHERE ln.book_id = ci.book_id)) AS has_personal
              FROM collection_items ci
              JOIN books b ON b.id = ci.book_id
              LEFT JOIN shelf s ON s.book_id = ci.book_id
              WHERE ci.collection_id = ? AND (ci.volume_key IN (${itemKeys.map(() => '?').join(',')})
                OR (b.ol_key IS NOT NULL AND ('ol:' || b.ol_key) IN (${itemKeys.map(() => '?').join(',')})))
              LIMIT 1`).get(collectionId, ...itemKeys, ...itemKeys)
          : null;
        if (sameVolume && sameVolume.book_id !== item.bookId && !seenIds.has(sameVolume.book_id)) {
          const incomingHasPersonal = !!db.prepare(`SELECT 1 FROM books b LEFT JOIN shelf s ON s.book_id = b.id
            WHERE b.id = ? AND (s.status IN ('reading', 'read', 'dropped') OR s.owned_formats != '[]'
              OR EXISTS (SELECT 1 FROM logs l WHERE l.book_id = b.id)
              OR EXISTS (SELECT 1 FROM quotes q WHERE q.book_id = b.id)
              OR EXISTS (SELECT 1 FROM loans ln WHERE ln.book_id = b.id))`).get(item.bookId);
          if (sameVolume.has_personal && !incomingHasPersonal && item.bookId !== primaryId) {
            db.prepare(`UPDATE collection_items SET
                volume_label = COALESCE(volume_label, ?),
                volume_key = COALESCE(volume_key, ?)
              WHERE collection_id = ? AND book_id = ?`)
              .run(item.label, item.volKey, collectionId, sameVolume.book_id);
            item.bookId = sameVolume.book_id;
            seenIds.add(sameVolume.book_id);
          } else {
            db.prepare(`UPDATE collection_items SET
                book_id = ?,
                volume_label = COALESCE(volume_label, ?),
                volume_key = COALESCE(?, volume_key)
              WHERE collection_id = ? AND book_id = ?`)
              .run(item.bookId, item.label, item.volKey, collectionId, sameVolume.book_id);
          }
        } else {
          db.prepare('INSERT INTO collection_items (collection_id, book_id, position, volume_label, volume_key) VALUES (?, ?, ?, ?, ?)')
            .run(collectionId, item.bookId, nextPos++, item.label, item.volKey);
        }
      } else {
        db.prepare(`UPDATE collection_items SET
            volume_label = COALESCE(volume_label, ?),
            volume_key = COALESCE(volume_key, ?)
          WHERE collection_id = ? AND book_id = ?`)
          .run(item.label, item.volKey, collectionId, item.bookId);
      }
    }

    const mergedDismissed = [...new Set([...existingDismissed, ...incomingDismissed])].filter((k) => !addedKeys.has(k));
    db.prepare('UPDATE collections SET dismissed_keys = ? WHERE id = ?').run(JSON.stringify(mergedDismissed), collectionId);

    // Se o usuário desmarcou volumes que já pertenciam a uma coleção existente, remove-os da coleção.
    if (incomingDismissed.length > 0) {
      const dismissedSet = new Set(incomingDismissed);
      const currentItems = db.prepare(`SELECT ci.book_id, ci.volume_key, b.ol_key FROM collection_items ci
        JOIN books b ON b.id = ci.book_id WHERE ci.collection_id = ?`).all(collectionId);
      for (const cur of currentItems) {
        if (seenIds.has(cur.book_id)) continue;
        const keys = [cur.volume_key, cur.ol_key ? `ol:${cur.ol_key}` : null].filter(Boolean);
        if (keys.some((k) => dismissedSet.has(k))) {
          db.prepare('DELETE FROM collection_items WHERE collection_id = ? AND book_id = ?').run(collectionId, cur.book_id);
        }
      }
    }

    if (apply) {
      const day = today();
      for (const item of normalizedItems) {
        const isPrimary = primaryId ? item.bookId === primaryId : false;
        applyShelfRule(item.bookId, {
          status: isPrimary ? applyStatus : applyCollectionStatus,
          owned: applyOwned,
          isPrimary,
          applyOwnershipToAll: !!apply.apply_ownership_to_all,
          day,
        });
      }
    }

    return getCollection(collectionId);
  });
}

export function updateCollection(id, body) {
  getCollection(id);
  return transaction(() => {
    if (body.title !== undefined) {
      const title = clampText(body.title, 120);
      if (!title) throw new HttpError(400, 'Dê um nome à coleção.');
      db.prepare('UPDATE collections SET title = ? WHERE id = ?').run(title, id);
    }
    if (body.description !== undefined) {
      db.prepare('UPDATE collections SET description = ? WHERE id = ?').run(clampText(body.description, 1000), id);
    }
    if (body.author !== undefined) {
      db.prepare('UPDATE collections SET author = ? WHERE id = ?').run(clampText(body.author, 120), id);
    }
    if (Array.isArray(body.order)) {
      const stmt = db.prepare('UPDATE collection_items SET position = ? WHERE collection_id = ? AND book_id = ?');
      body.order.forEach((bookId, i) => stmt.run(i, id, String(bookId)));
    }
    if (body.volume_labels && typeof body.volume_labels === 'object') {
      const stmt = db.prepare('UPDATE collection_items SET volume_label = ? WHERE collection_id = ? AND book_id = ?');
      for (const [bookId, label] of Object.entries(body.volume_labels)) {
        stmt.run(clampText(label, 24), id, String(bookId));
      }
    }
    return getCollection(id);
  });
}

export function deleteCollection(id) {
  db.prepare('DELETE FROM collections WHERE id = ?').run(id);
}

export function addCollectionItem(collectionId, body) {
  const col = db.prepare('SELECT id, dismissed_keys FROM collections WHERE id = ?').get(collectionId);
  if (!col) throw new HttpError(404, 'Coleção não encontrada.');
  const bookId = String(body.book_id || '');
  const row = requireBook(bookId);
  const label = clampText(body.volume_label, 24);
  const volKey = clampText(body.volume_key, 120) || (row.ol_key ? `ol:${row.ol_key}` : null);
  return transaction(() => {
    const next = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS n FROM collection_items WHERE collection_id = ?').get(collectionId).n;
    db.prepare('INSERT INTO collection_items (collection_id, book_id, position, volume_label, volume_key) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
      .run(collectionId, bookId, next, label, volKey);
    const removeSet = new Set([volKey, row.ol_key ? `ol:${row.ol_key}` : null].filter(Boolean));
    if (removeSet.size) {
      const nextDismissed = parseDismissedKeys(col.dismissed_keys).filter((k) => !removeSet.has(k));
      db.prepare('UPDATE collections SET dismissed_keys = ? WHERE id = ?').run(JSON.stringify(nextDismissed), collectionId);
    }
    if (body.add_to_want && !bookHasLog(bookId)) {
      ensureShelf(bookId);
      db.prepare(`UPDATE shelf SET status = COALESCE(status, 'want'), updated_at = datetime('now') WHERE book_id = ?`).run(bookId);
    }
    return getCollection(collectionId);
  });
}

export function removeCollectionItem(collectionId, bookId) {
  const col = db.prepare('SELECT id, dismissed_keys FROM collections WHERE id = ?').get(collectionId);
  if (!col) throw new HttpError(404, 'Coleção não encontrada.');
  return transaction(() => {
    const item = db.prepare(`SELECT ci.volume_key, b.ol_key FROM collection_items ci
      JOIN books b ON b.id = ci.book_id
      WHERE ci.collection_id = ? AND ci.book_id = ?`).get(collectionId, bookId);
    if (item) {
      const keys = parseDismissedKeys(col.dismissed_keys);
      const next = new Set(keys);
      if (item.volume_key) next.add(item.volume_key);
      if (item.ol_key) next.add(`ol:${item.ol_key}`);
      if (next.size !== keys.length) {
        db.prepare('UPDATE collections SET dismissed_keys = ? WHERE id = ?').run(JSON.stringify([...next]), collectionId);
      }
    }
    db.prepare('DELETE FROM collection_items WHERE collection_id = ? AND book_id = ?').run(collectionId, bookId);
    return getCollection(collectionId);
  });
}

export function addMissingCollectionBooksToWant(collectionId) {
  const col = getCollection(collectionId);
  return transaction(() => {
    let addedCount = 0;
    for (const book of col.books) {
      if (!book.status && !book.has_log) {
        ensureShelf(book.id);
        db.prepare(`UPDATE shelf SET status = 'want', updated_at = datetime('now') WHERE book_id = ? AND status IS NULL`).run(book.id);
        addedCount++;
      }
    }
    return { collection: getCollection(collectionId), added_count: addedCount };
  });
}

export async function refreshCollection(collectionId, { fetchImpl, olModule = ol } = {}) {
  const row = db.prepare('SELECT * FROM collections WHERE id = ?').get(collectionId);
  if (!row) throw new HttpError(404, 'Coleção não encontrada.');
  if (!row.external_key) throw new HttpError(400, 'Esta coleção é manual e não possui vínculo externo para verificar novos volumes.');

  const raw = await seriesApi.fetchRawSeriesByExternalKey(row.external_key, { forceRefresh: true, fetchImpl });
  if (!raw) throw new HttpError(502, 'Não foi possível consultar novos volumes agora.');
  const resolved = await seriesApi.resolveSeriesBooks(raw, {
    seedBook: row.author ? { authors: [row.author] } : null,
    olModule,
    upsertFromOl,
    getBookRow,
    presentBook,
    fetchImpl,
  });
  const added = [];
  transaction(() => {
    const current = db.prepare('SELECT id, dismissed_keys FROM collections WHERE id = ?').get(collectionId);
    if (!current) throw new HttpError(404, 'Coleção não encontrada.');
    db.prepare(`UPDATE collections SET checked_at = datetime('now') WHERE id = ?`).run(collectionId);

    const dismissed = new Set(parseDismissedKeys(current.dismissed_keys));
    const existingRows = db.prepare(`SELECT ci.book_id, ci.volume_key, b.ol_key FROM collection_items ci
      JOIN books b ON b.id = ci.book_id WHERE ci.collection_id = ?`).all(collectionId);
    const existingIds = new Set(existingRows.map((r) => r.book_id));
    const existingKeys = new Set();
    for (const r of existingRows) {
      if (r.volume_key) existingKeys.add(r.volume_key);
      if (r.ol_key) existingKeys.add(`ol:${r.ol_key}`);
    }

    let nextPos = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS n FROM collection_items WHERE collection_id = ?').get(collectionId).n;
    for (const book of resolved?.books || []) {
      const volKeys = [book.volume_key, book.ol_key ? `ol:${book.ol_key}` : null].filter(Boolean);
      if (existingIds.has(book.id)) continue;
      if (volKeys.some((k) => dismissed.has(k) || existingKeys.has(k))) continue;

      db.prepare('INSERT INTO collection_items (collection_id, book_id, position, volume_label, volume_key) VALUES (?, ?, ?, ?, ?)')
        .run(collectionId, book.id, nextPos++, book.volume_label ?? null, book.volume_key ?? null);
      existingIds.add(book.id);
      for (const k of volKeys) existingKeys.add(k);

      if (!bookHasLog(book.id)) {
        ensureShelf(book.id);
        db.prepare(`UPDATE shelf SET status = COALESCE(status, 'want'), updated_at = datetime('now') WHERE book_id = ?`).run(book.id);
      }
      added.push(presentBook(getBookRow(book.id)));
    }
  });
  return { collection: getCollection(collectionId), added };
}
