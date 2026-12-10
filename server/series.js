// Descoberta e atualização de séries/coleções via Wikidata e Open Library, com cache em SQLite.
import { createHash } from 'node:crypto';
import { db } from './db.js';
import { USER_AGENT } from './version.js';

const HOUR = 3600_000;
const SERIES_TTL = 7 * 24 * HOUR;
const EDITION_TTL = 30 * 24 * HOUR;

const QID_RE = /^Q\d+$/;
const OL_WORK_RE = /^OL\d+W$/;
const OL_EDITION_RE = /^OL\d+M$/;
const OL_SERIES_RE = /^OL\d+L$/;

const foldTitle = (text) => String(text || '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

async function fetchCachedJson(url, { ttlMs = SERIES_TTL, forceRefresh = false, headers = {}, fetchImpl = globalThis.fetch } = {}) {
  const cacheKey = `series:${url}`;
  const cached = db.prepare('SELECT value, expires_at FROM api_cache WHERE key = ?').get(cacheKey);
  if (!forceRefresh && cached && cached.expires_at > Date.now()) {
    return JSON.parse(cached.value);
  }
  try {
    const res = await fetchImpl(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...headers },
      signal: AbortSignal.timeout(12_000),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    db.prepare(`INSERT INTO api_cache (key, value, expires_at) VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`)
      .run(cacheKey, JSON.stringify(data), Date.now() + ttlMs);
    return data;
  } catch (err) {
    if (cached) return JSON.parse(cached.value);
    return null;
  }
}

function parseNumericOrdinal(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim().replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function cleanLabel(val) {
  if (!val) return null;
  const s = String(val).trim();
  if (!s || QID_RE.test(s)) return null;
  return s;
}

function sortRawVolumes(items) {
  return [...items].sort((a, b) => {
    const na = parseNumericOrdinal(a.ordinal);
    const nb = parseNumericOrdinal(b.ordinal);
    if (na !== null && nb !== null && na !== nb) return na - nb;
    if (na !== null && nb === null) return -1;
    if (na === null && nb !== null) return 1;
    const ya = a.year ?? 99999;
    const yb = b.year ?? 99999;
    if (ya !== yb) return ya - yb;
    return (a.title || '').localeCompare(b.title || '', 'pt');
  });
}

function dedupeRawVolumes(items, seedOlKey = null) {
  const byTitle = new Map();
  for (const item of items) {
    const key = foldTitle(item.enTitle || item.title);
    if (!key) continue;
    const prev = byTitle.get(key);
    if (!prev) {
      byTitle.set(key, item);
      continue;
    }
    const score = (x) => (
      (seedOlKey && x.olKey === seedOlKey ? 100 : 0)
      + (x.olKey && OL_WORK_RE.test(x.olKey) ? 10 : x.olKey ? 4 : 0)
      + (parseNumericOrdinal(x.ordinal) !== null ? 5 : 0)
      + (x.year ? 2 : 0)
    );
    if (score(item) > score(prev)) byTitle.set(key, item);
  }
  return sortRawVolumes([...byTitle.values()]);
}

function groupWikidataBindings(bindings, { seedOlKey = null } = {}) {
  const bySeries = new Map();
  for (const b of bindings || []) {
    const seriesId = b.series?.value?.split('/').pop();
    const itemId = b.item?.value?.split('/').pop();
    if (!seriesId || !QID_RE.test(seriesId) || !itemId || !QID_RE.test(itemId)) continue;

    let series = bySeries.get(seriesId);
    if (!series) {
      series = {
        seriesId,
        title: cleanLabel(b.seriesLabel?.value),
        authors: new Set(),
        items: new Map(),
      };
      bySeries.set(seriesId, series);
    }
    if (!series.title) series.title = cleanLabel(b.seriesLabel?.value);

    let item = series.items.get(itemId);
    if (!item) {
      item = {
        itemId,
        title: cleanLabel(b.itemLabel?.value),
        enTitle: cleanLabel(b.itemEn?.value),
        ordinal: b.ordinal?.value ? String(b.ordinal.value).trim() : null,
        olKeys: new Set(),
        year: null,
        authors: new Set(),
      };
      series.items.set(itemId, item);
    }
    if (!item.title) item.title = cleanLabel(b.itemLabel?.value);
    if (!item.enTitle) item.enTitle = cleanLabel(b.itemEn?.value);
    if (!item.ordinal && b.ordinal?.value) item.ordinal = String(b.ordinal.value).trim();
    const olVal = b.ol?.value?.trim();
    if (olVal && (OL_WORK_RE.test(olVal) || OL_EDITION_RE.test(olVal))) item.olKeys.add(olVal);
    const pubYear = Number(b.pubYear?.value);
    if (Number.isInteger(pubYear) && pubYear > 0 && (!item.year || pubYear < item.year)) item.year = pubYear;
    const author = cleanLabel(b.authorLabel?.value);
    if (author) {
      item.authors.add(author);
      series.authors.add(author);
    }
  }

  const candidates = [];
  for (const s of bySeries.values()) {
    if (!s.title) continue;
    const items = [];
    for (const item of s.items.values()) {
      const title = item.title || item.enTitle;
      if (!title) continue;
      const keys = [...item.olKeys];
      const olKey = (seedOlKey && keys.includes(seedOlKey) ? seedOlKey : null)
        || keys.find((k) => OL_WORK_RE.test(k))
        || keys.find((k) => OL_EDITION_RE.test(k))
        || null;
      items.push({
        itemId: item.itemId,
        title,
        enTitle: item.enTitle,
        ordinal: item.ordinal,
        olKey,
        year: item.year,
        authors: [...item.authors].slice(0, 3),
      });
    }
    const deduped = dedupeRawVolumes(items, seedOlKey);
    if (deduped.length < 2) continue;
    candidates.push({
      title: s.title,
      source: 'wikidata',
      external_key: `wd:${s.seriesId}`,
      author: [...s.authors][0] || null,
      items: deduped.slice(0, 40),
    });
  }

  if (!candidates.length) return null;
  // Quando uma obra pertence a uma sub-série e a um universo enorme, prefere a série mais específica.
  candidates.sort((a, b) => {
    const aReasonable = a.items.length <= 25 ? 0 : 1;
    const bReasonable = b.items.length <= 25 ? 0 : 1;
    if (aReasonable !== bReasonable) return aReasonable - bReasonable;
    return a.items.length - b.items.length;
  });
  return candidates[0];
}

function buildWikidataQuery(whereClause) {
  return `
    SELECT ?series ?seriesLabel ?item ?itemLabel ?itemEn ?ordinal ?ol ?pubYear ?authorLabel WHERE {
      ${whereClause}
      ?item p:P179 ?st .
      ?st ps:P179 ?series .
      ?item wdt:P31/wdt:P279* wd:Q7725634 .
      OPTIONAL { ?st pq:P1545 ?ordinal . }
      OPTIONAL { ?item wdt:P648 ?ol . }
      OPTIONAL { ?item wdt:P577 ?pub . BIND(YEAR(?pub) AS ?pubYear) }
      OPTIONAL { ?item wdt:P50 ?author . }
      OPTIONAL { ?item rdfs:label ?itemEn . FILTER(LANG(?itemEn) = "en") }
      SERVICE wikibase:label { bd:serviceParam wikibase:language "pt-br,pt,mul,en". }
    }
  `.replace(/\s+/g, ' ').trim();
}

export async function fetchWikidataSeriesByOlKey(olKey, { forceRefresh = false, fetchImpl = globalThis.fetch } = {}) {
  if (!olKey || !OL_WORK_RE.test(olKey)) return null;
  const sparql = buildWikidataQuery(`?work wdt:P648 "${olKey}" . ?work wdt:P179 ?series .`);
  const url = `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`;
  const data = await fetchCachedJson(url, {
    ttlMs: SERIES_TTL,
    forceRefresh,
    headers: { Accept: 'application/sparql-results+json' },
    fetchImpl,
  });
  return groupWikidataBindings(data?.results?.bindings, { seedOlKey: olKey });
}

export async function fetchWikidataSeriesById(qid, { forceRefresh = false, fetchImpl = globalThis.fetch } = {}) {
  if (!qid || !QID_RE.test(qid)) return null;
  const sparql = buildWikidataQuery(`BIND(wd:${qid} AS ?series)`);
  const url = `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`;
  const data = await fetchCachedJson(url, {
    ttlMs: SERIES_TTL,
    forceRefresh,
    headers: { Accept: 'application/sparql-results+json' },
    fetchImpl,
  });
  return groupWikidataBindings(data?.results?.bindings);
}

function extractPtSeriesName(description) {
  const text = typeof description === 'string' ? description : description?.value;
  if (!text) return null;
  const br = text.match(/\*\s*([^\n*\[]+?)\s*\\?\[Brazilian Portuguese\\?\]/i)
    || text.match(/\*\s*([^\n*\[]+?)\s*\\?\[Portuguese\\?\]/i);
  return br ? br[1].replace(/\\+/g, '').trim() : null;
}

export async function fetchOpenLibrarySeriesById(seriesId, { forceRefresh = false, fetchImpl = globalThis.fetch } = {}) {
  if (!seriesId || !OL_SERIES_RE.test(seriesId)) return null;
  const [meta, seeds] = await Promise.all([
    fetchCachedJson(`https://openlibrary.org/series/${seriesId}.json`, { ttlMs: SERIES_TTL, forceRefresh, fetchImpl }),
    fetchCachedJson(`https://openlibrary.org/series/${seriesId}/seeds.json`, { ttlMs: SERIES_TTL, forceRefresh, fetchImpl }),
  ]);
  const entries = (seeds?.entries || [])
    .map((entry, idx) => {
      const m = String(entry?.url || '').match(/^\/works\/(OL\d+W)$/);
      if (!m) return null;
      return {
        title: entry.title || m[1],
        enTitle: entry.title || null,
        ordinal: String(idx + 1),
        olKey: m[1],
        year: null,
        authors: [],
      };
    })
    .filter(Boolean);
  if (entries.length < 2) return null;
  const title = extractPtSeriesName(meta?.description) || meta?.name;
  if (!title) return null;
  return {
    title: String(title).trim(),
    source: 'openlibrary',
    external_key: `ol:${seriesId}`,
    author: null,
    items: entries.slice(0, 40),
  };
}

export async function fetchOpenLibrarySeriesByWork(olKey, { forceRefresh = false, fetchImpl = globalThis.fetch } = {}) {
  if (!olKey || !OL_WORK_RE.test(olKey)) return null;
  const work = await fetchCachedJson(`https://openlibrary.org/works/${olKey}.json`, { ttlMs: SERIES_TTL, forceRefresh, fetchImpl });
  const rawSeries = Array.isArray(work?.series) ? work.series : [];
  for (const entry of rawSeries) {
    const key = typeof entry === 'string' ? entry : entry?.series?.key;
    const m = String(key || '').match(/^\/series\/(OL\d+L)$/);
    if (m) {
      const found = await fetchOpenLibrarySeriesById(m[1], { forceRefresh, fetchImpl });
      if (found) return found;
    }
  }
  return null;
}

export async function resolveEditionToWork(editionKey, { fetchImpl = globalThis.fetch } = {}) {
  if (!editionKey || !OL_EDITION_RE.test(editionKey)) return null;
  const ed = await fetchCachedJson(`https://openlibrary.org/books/${editionKey}.json`, { ttlMs: EDITION_TTL, fetchImpl });
  const key = ed?.works?.[0]?.key;
  const m = String(key || '').match(/^\/works\/(OL\d+W)$/);
  return m ? m[1] : null;
}

export async function discoverRawSeriesForBook(book, { forceRefresh = false, fetchImpl = globalThis.fetch } = {}) {
  const olKey = book?.ol_key;
  if (!olKey || !OL_WORK_RE.test(olKey)) return null;

  const [wd, olSeries] = await Promise.all([
    fetchWikidataSeriesByOlKey(olKey, { forceRefresh, fetchImpl }),
    fetchOpenLibrarySeriesByWork(olKey, { forceRefresh, fetchImpl }),
  ]);

  if (wd && olSeries) {
    // Prefere Wikidata quando traz a série tão completa quanto (ou mais completa que) a Open Library.
    return wd.items.length >= olSeries.items.length ? wd : olSeries;
  }
  return wd || olSeries || null;
}

export async function fetchRawSeriesByExternalKey(externalKey, { forceRefresh = false, fetchImpl = globalThis.fetch } = {}) {
  if (!externalKey || typeof externalKey !== 'string') return null;
  if (externalKey.startsWith('wd:')) return fetchWikidataSeriesById(externalKey.slice(3), { forceRefresh, fetchImpl });
  if (externalKey.startsWith('ol:')) return fetchOpenLibrarySeriesById(externalKey.slice(3), { forceRefresh, fetchImpl });
  return null;
}

async function mapBatched(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) {
    const chunk = await Promise.all(items.slice(i, i + size).map(fn));
    out.push(...chunk);
  }
  return out;
}

function stableSeriesBookId(item, fallbackAuthor) {
  const basis = item.itemId || `${foldTitle(item.title)}|${foldTitle(item.authors?.[0] || fallbackAuthor || '')}`;
  return `s_${createHash('sha256').update(basis).digest('hex').slice(0, 12)}`;
}

// Resolve os volumes de uma série para registros reais na tabela `books` (reaproveitando o que já existe localmente).
export async function resolveSeriesBooks(rawSeries, { seedBook = null, olModule, upsertFromOl, getBookRow, presentBook, fetchImpl = globalThis.fetch }) {
  if (!rawSeries?.items?.length) return null;
  const seedAuthor = seedBook?.authors?.[0] || rawSeries.author || null;

  const resolved = await mapBatched(rawSeries.items, 4, async (item) => {
    let workKey = item.olKey && OL_WORK_RE.test(item.olKey) ? item.olKey : null;
    if (!workKey && item.olKey && OL_EDITION_RE.test(item.olKey)) {
      workKey = await resolveEditionToWork(item.olKey, { fetchImpl });
    }

    const enrichPtTitle = (doc) => {
      const hasDistinctPt = item.title && item.enTitle && foldTitle(item.title) !== foldTitle(item.enTitle);
      return !doc.title_is_pt && hasDistinctPt
        ? { ...doc, title: item.title, title_is_pt: 1, original_title: doc.title }
        : doc;
    };

    let bookId = null;
    if (workKey) {
      const existing = db.prepare('SELECT id FROM books WHERE ol_key = ?').get(workKey);
      if (existing) {
        bookId = existing.id;
      } else {
        const doc = await olModule.fetchWorkDoc(workKey).catch(() => null);
        if (doc) bookId = upsertFromOl(enrichPtTitle(doc));
      }
    }

    if (!bookId && olModule?.searchBooks) {
      const searchQuery = `${item.enTitle || item.title} ${item.authors?.[0] || seedAuthor || ''}`.trim();
      const docs = await olModule.searchBooks(searchQuery).catch(() => []);
      const target = foldTitle(item.enTitle || item.title);
      const ptTarget = foldTitle(item.title);
      const match = docs.find((d) => {
        const dt = foldTitle(d.title);
        const orig = foldTitle(d.original_title);
        return dt === target || orig === target || dt === ptTarget;
      });
      if (match) bookId = upsertFromOl(enrichPtTitle(match));
    }

    if (!bookId) {
      const id = stableSeriesBookId(item, seedAuthor);
      const existing = db.prepare('SELECT id FROM books WHERE id = ?').get(id);
      if (!existing) {
        const authors = item.authors?.length ? item.authors : (seedAuthor ? [seedAuthor] : []);
        const originalTitle = item.enTitle && foldTitle(item.enTitle) !== foldTitle(item.title) ? item.enTitle : null;
        db.prepare(`INSERT INTO books (id, title, title_is_pt, original_title, authors, year, source)
                    VALUES (?, ?, 1, ?, ?, ?, ?)`)
          .run(id, item.title, originalTitle, JSON.stringify(authors), item.year ?? null, rawSeries.source || 'wikidata');
      }
      bookId = id;
    }

    const row = getBookRow(bookId);
    if (!row) return null;
    return {
      ...presentBook(row),
      volume_label: item.ordinal || null,
    };
  });

  const seen = new Set();
  const books = [];
  for (const b of resolved) {
    if (!b || seen.has(b.id)) continue;
    seen.add(b.id);
    books.push(b);
  }
  if (!books.length) return null;

  const firstAuthor = rawSeries.author || books.find((b) => b.authors?.length)?.authors?.[0] || seedAuthor || null;
  return {
    title: rawSeries.title,
    source: rawSeries.source,
    external_key: rawSeries.external_key,
    author: firstAuthor,
    books,
  };
}
