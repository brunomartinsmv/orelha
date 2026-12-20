// Descoberta e atualização de séries/coleções via Wikidata e Open Library, com cache em SQLite.
import { createHash } from 'node:crypto';
import { db } from './db.js';
import {
  OL_EDITION_RE,
  OL_SERIES_RE,
  OL_WORK_RE,
  authorsMatch,
  foldText,
  isbnCanonicalKey,
  sameTitle,
  titlePrefixKey,
} from './text.js';
import { USER_AGENT } from './version.js';

const HOUR = 3600_000;
const SERIES_TTL = 7 * 24 * HOUR;
const EDITION_TTL = 30 * 24 * HOUR;
const MAX_SERIES_ITEMS = 100;

const QID_RE = /^Q\d+$/;
const inFlight = new Map();

export const foldTitle = foldText;
export { authorsMatch };

const titlePrefix = (text) => titlePrefixKey(text);

function volumeKeyOf(item) {
  if (item.itemId && QID_RE.test(item.itemId)) return `wd:${item.itemId}`;
  if (item.olKey && (OL_WORK_RE.test(item.olKey) || OL_EDITION_RE.test(item.olKey))) return `ol:${item.olKey}`;
  const t = foldTitle(item.enTitle || item.title);
  return t ? `title:${t}` : null;
}

async function fetchCachedJson(url, { ttlMs = SERIES_TTL, forceRefresh = false, headers = {}, fetchImpl = globalThis.fetch, cacheKey = `series:${url}` } = {}) {
  const cached = db.prepare('SELECT value, expires_at FROM api_cache WHERE key = ?').get(cacheKey);
  if (!forceRefresh && cached && cached.expires_at > Date.now()) {
    return JSON.parse(cached.value);
  }
  const canCoalesce = fetchImpl === globalThis.fetch && !forceRefresh;
  if (canCoalesce && inFlight.has(cacheKey)) return inFlight.get(cacheKey);

  const task = (async () => {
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
    } catch {
      if (!forceRefresh && cached) return JSON.parse(cached.value);
      return null;
    } finally {
      if (canCoalesce) inFlight.delete(cacheKey);
    }
  })();

  if (canCoalesce) inFlight.set(cacheKey, task);
  return task;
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
    const key = foldTitle(item.enTitle || item.title) || item.itemId || item.olKey;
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

function capKeepingSeed(items, seedOlKey = null, limit = MAX_SERIES_ITEMS) {
  if (items.length <= limit) return { items, truncated: false, totalInSeries: items.length };
  const sliced = items.slice(0, limit);
  if (seedOlKey && !sliced.some((i) => i.olKey === seedOlKey)) {
    const seed = items.find((i) => i.olKey === seedOlKey);
    if (seed) sliced[sliced.length - 1] = seed;
  }
  return { items: sliced, truncated: true, totalInSeries: items.length };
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
    for (const rawOl of String(b.ol?.value || '').split('|')) {
      const olVal = rawOl.trim();
      if (olVal && (OL_WORK_RE.test(olVal) || OL_EDITION_RE.test(olVal))) item.olKeys.add(olVal);
    }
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
      const entry = {
        itemId: item.itemId,
        title,
        enTitle: item.enTitle,
        ordinal: item.ordinal,
        olKey,
        olKeys: keys,
        year: item.year,
        authors: [...item.authors].slice(0, 3),
      };
      entry.volumeKey = volumeKeyOf(entry);
      items.push(entry);
    }
    const deduped = dedupeRawVolumes(items, seedOlKey);
    if (deduped.length < 2) continue;
    const capped = capKeepingSeed(deduped, seedOlKey);
    candidates.push({
      title: s.title,
      source: 'wikidata',
      external_key: `wd:${s.seriesId}`,
      author: [...s.authors][0] || null,
      items: capped.items,
      truncated: capped.truncated,
      total_in_series: capped.totalInSeries,
    });
  }

  if (!candidates.length) return null;
  // Quando uma obra pertence a uma sub-série e a um universo enorme, prefere a série mais específica.
  candidates.sort((a, b) => {
    const aReasonable = a.total_in_series <= 25 ? 0 : 1;
    const bReasonable = b.total_in_series <= 25 ? 0 : 1;
    if (aReasonable !== bReasonable) return aReasonable - bReasonable;
    return a.total_in_series - b.total_in_series;
  });
  return candidates[0];
}

function buildWikidataQuery(whereClause) {
  // Subselect com GROUP BY por (series, item) evita produto cartesiano entre múltiplas datas, autores e IDs OL.
  return `
    SELECT ?series ?seriesLabel ?item ?itemLabel ?itemEn ?ordinal ?ol ?pubYear ?authorLabel WHERE {
      {
        SELECT ?series ?item
          (SAMPLE(?ord) AS ?ordinal)
          (GROUP_CONCAT(DISTINCT ?olRaw; separator="|") AS ?ol)
          (MIN(YEAR(?pub)) AS ?pubYear)
          (SAMPLE(?auth) AS ?author)
        WHERE {
          ${whereClause}
          ?item p:P179 ?st .
          ?st ps:P179 ?series .
          ?item wdt:P31/wdt:P279* wd:Q7725634 .
          OPTIONAL { ?st pq:P1545 ?ord . }
          OPTIONAL { ?item wdt:P648 ?olRaw . }
          OPTIONAL { ?item wdt:P577 ?pub . }
          OPTIONAL { ?item wdt:P50 ?auth . }
        }
        GROUP BY ?series ?item
      }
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

export async function fetchOpenLibrarySeriesById(seriesId, { seedOlKey = null, forceRefresh = false, fetchImpl = globalThis.fetch } = {}) {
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
        volumeKey: `ol:${m[1]}`,
        year: null,
        authors: [],
      };
    })
    .filter(Boolean);
  if (entries.length < 2) return null;
  const title = extractPtSeriesName(meta?.description) || meta?.name;
  if (!title) return null;
  const capped = capKeepingSeed(entries, seedOlKey);
  return {
    title: String(title).trim(),
    source: 'openlibrary',
    external_key: `ol:${seriesId}`,
    author: null,
    items: capped.items,
    truncated: capped.truncated,
    total_in_series: capped.totalInSeries,
  };
}

export async function fetchOpenLibrarySeriesByWork(olKey, { forceRefresh = false, fetchImpl = globalThis.fetch } = {}) {
  if (!olKey || !OL_WORK_RE.test(olKey)) return null;
  const workUrl = `https://openlibrary.org/works/${olKey}.json`;
  // Compartilha a mesma chave de cache usada por openlibrary.js para evitar buscas/entradas duplicadas.
  const work = await fetchCachedJson(workUrl, { ttlMs: SERIES_TTL, forceRefresh, fetchImpl, cacheKey: workUrl });
  const rawSeries = Array.isArray(work?.series) ? work.series : [];
  for (const entry of rawSeries) {
    const key = typeof entry === 'string' ? entry : entry?.series?.key;
    const m = String(key || '').match(/^\/series\/(OL\d+L)$/);
    if (m) {
      const found = await fetchOpenLibrarySeriesById(m[1], { seedOlKey: olKey, forceRefresh, fetchImpl });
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
    // Alinha com groupWikidataBindings: prefere séries específicas (<= 25) a universos gigantes.
    const wdReasonable = wd.total_in_series <= 25;
    const olReasonable = olSeries.total_in_series <= 25;
    if (wdReasonable !== olReasonable) return wdReasonable ? wd : olSeries;
    return wd.total_in_series >= olSeries.total_in_series ? wd : olSeries;
  }
  return wd || olSeries || null;
}

export async function fetchRawSeriesByExternalKey(externalKey, { forceRefresh = false, fetchImpl = globalThis.fetch } = {}) {
  if (!externalKey || typeof externalKey !== 'string') return null;
  if (externalKey.startsWith('wd:')) return fetchWikidataSeriesById(externalKey.slice(3), { forceRefresh, fetchImpl });
  if (externalKey.startsWith('ol:')) return fetchOpenLibrarySeriesById(externalKey.slice(3), { forceRefresh, fetchImpl });
  return null;
}

const sleep = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

async function mapBatched(items, size, fn, { delayMs = 0, shouldDelay = null } = {}) {
  const out = [];
  for (let i = 0; i < items.length; i += size) {
    const slice = items.slice(i, i + size);
    const chunk = await Promise.all(slice.map((item, j) => fn(item, i + j)));
    out.push(...chunk);
    if (delayMs > 0 && i + size < items.length && (!shouldDelay || chunk.some(shouldDelay))) {
      await sleep(delayMs);
    }
  }
  return out;
}

function stableSeriesBookId(item, fallbackAuthor) {
  const basis = item.itemId || item.olKey || `${foldTitle(item.title)}|${foldTitle(item.authors?.[0] || fallbackAuthor || '')}`;
  return `s_${createHash('sha256').update(basis).digest('hex').slice(0, 12)}`;
}

function exactTitleMatch(a, b) {
  const na = foldTitle(a);
  const nb = foldTitle(b);
  return !!na && na === nb;
}

function parseAuthors(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function pushToMap(map, key, value) {
  if (!key) return;
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(value);
}

// Carrega e indexa `books` uma única vez por resolução de série, evitando centenas de full table scans.
function createLocalBookIndex() {
  const rows = db.prepare(`SELECT b.id, b.ol_key, b.isbn, b.title, b.original_title, b.authors, b.source, b.created_at,
      (s.status IS NOT NULL OR s.owned_formats != '[]' OR EXISTS (SELECT 1 FROM logs l WHERE l.book_id = b.id)) AS owned_or_logged
    FROM books b LEFT JOIN shelf s ON s.book_id = b.id
    ORDER BY owned_or_logged DESC, b.created_at`).all();

  const byId = new Map();
  const byOlKey = new Map();
  const byIsbn = new Map();
  const byTitle = new Map();
  const byPrefix = new Map();

  for (const raw of rows) {
    const entry = {
      id: raw.id,
      ol_key: raw.ol_key,
      isbnKey: isbnCanonicalKey(raw.isbn),
      title: raw.title,
      original_title: raw.original_title,
      authors: parseAuthors(raw.authors),
      source: raw.source,
      owned_or_logged: !!raw.owned_or_logged,
    };
    byId.set(entry.id, entry);
    if (entry.ol_key && !byOlKey.has(entry.ol_key)) byOlKey.set(entry.ol_key, entry);
    if (entry.isbnKey) pushToMap(byIsbn, entry.isbnKey, entry);

    const exactKeys = new Set([foldTitle(entry.title), foldTitle(entry.original_title)].filter(Boolean));
    for (const k of exactKeys) pushToMap(byTitle, k, entry);

    const prefixKeys = new Set([titlePrefix(entry.title), titlePrefix(entry.original_title)].filter(Boolean));
    for (const k of prefixKeys) pushToMap(byPrefix, k, entry);
  }

  return { byId, byOlKey, byIsbn, byTitle, byPrefix };
}

// Reaproveita livros que o leitor já tem no banco (mesmo sem ol_key: manuais, CSV, "Em casa"),
// dando prioridade a registros com estante ou diário, sem nunca confundir obras com ol_key distinto
// nem deixar um mesmo livro local engolir múltiplos volumes da mesma série.
function findLocalBookMatch(index, { workKey, workKeys = [], isbn, titles, authors, excludeIds, allowPrefix = true, allowRedirectedShelf = false, seriesWorkKeys = null }) {
  const excluded = excludeIds || new Set();
  const keys = [...new Set([workKey, ...workKeys].filter((k) => k && OL_WORK_RE.test(k)))];
  for (const k of keys) {
    const byOl = index.byOlKey.get(k);
    if (byOl && !excluded.has(byOl.id)) return byOl.id;
  }
  const wantedIsbnKey = isbnCanonicalKey(isbn);
  if (wantedIsbnKey) {
    const byIsbn = index.byIsbn.get(wantedIsbnKey) || [];
    const hit = byIsbn.find((r) => !excluded.has(r.id) && !(keys.length && r.ol_key && !keys.includes(r.ol_key)));
    if (hit) return hit.id;
  }

  const wantedTitles = [...new Set((titles || []).filter(Boolean))];
  if (!wantedTitles.length) return null;

  const candidateSet = new Set();
  for (const t of wantedTitles) {
    const exactKey = foldTitle(t);
    if (exactKey) {
      for (const row of index.byTitle.get(exactKey) || []) candidateSet.add(row);
    }
    if (allowPrefix) {
      const pKey = titlePrefix(t);
      if (pKey) {
        for (const row of index.byPrefix.get(pKey) || []) candidateSet.add(row);
      }
    }
  }

  let best = null;
  let bestScore = -1;
  for (const row of candidateSet) {
    if (excluded.has(row.id)) continue;
    const keyDiffers = keys.length > 0 && row.ol_key && !keys.includes(row.ol_key);
    if (keyDiffers) {
      // Fallback para chaves redirecionadas na Open Library quando ela está offline:
      // só aceita livro do leitor com título+autor exatos cuja chave não pertence a outro volume da série.
      if (!allowRedirectedShelf || !row.owned_or_logged || (seriesWorkKeys && seriesWorkKeys.has(row.ol_key))) continue;
    }
    if (!authorsMatch(row.authors, authors)) continue;

    const exact = wantedTitles.some((t) => exactTitleMatch(row.title, t) || (row.original_title && exactTitleMatch(row.original_title, t)));
    const prefix = !exact && !keyDiffers && allowPrefix && !row.ol_key && wantedTitles.some(
      (t) => sameTitle(row.title, t) || (row.original_title && sameTitle(row.original_title, t)),
    );
    if (!exact && !prefix) continue;

    const score = (exact ? 1000 : 0) + (row.owned_or_logged ? 100 : 0) + (!['wikidata', 'series'].includes(row.source) ? 10 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = row.id;
    }
  }
  return best;
}

// Quando um livro provisório (`s_...`) já existe (criado numa falha temporária da Open Library)
// e a obra real é resolvida depois, promove o registro existente em vez de criar duplicata.
function promoteProvisionalBook(provisionalId, doc) {
  const existing = db.prepare('SELECT * FROM books WHERE id = ?').get(provisionalId);
  if (!existing || existing.ol_key) return null;
  if (doc.ol_key && db.prepare('SELECT 1 FROM books WHERE ol_key = ? AND id != ?').get(doc.ol_key, provisionalId)) {
    return null;
  }
  if (existing.user_edited) {
    db.prepare(`UPDATE books SET
        ol_key = COALESCE(ol_key, ?),
        cover_id = COALESCE(cover_id, ?),
        source = CASE WHEN source IN ('wikidata', 'series') THEN 'openlibrary' ELSE source END
      WHERE id = ?`).run(doc.ol_key ?? null, doc.cover_id ?? null, provisionalId);
    return provisionalId;
  }
  const usePt = doc.title_is_pt && !existing.title_is_pt;
  db.prepare(`UPDATE books SET
      ol_key = COALESCE(ol_key, ?),
      title = CASE WHEN ? THEN ? ELSE title END,
      title_is_pt = CASE WHEN ? THEN 1 ELSE title_is_pt END,
      original_title = COALESCE(original_title, ?),
      subtitle = COALESCE(subtitle, ?),
      authors = CASE WHEN authors = '[]' THEN ? ELSE authors END,
      year = COALESCE(year, ?),
      pages = COALESCE(pages, ?),
      isbn = COALESCE(isbn, ?),
      cover_id = COALESCE(cover_id, ?),
      subjects = CASE WHEN subjects = '[]' THEN ? ELSE subjects END,
      source = CASE WHEN source IN ('wikidata', 'series') THEN 'openlibrary' ELSE source END
    WHERE id = ?`).run(
    doc.ol_key ?? null,
    usePt ? 1 : 0, doc.title,
    usePt ? 1 : 0,
    doc.original_title ?? null,
    doc.subtitle ?? null,
    JSON.stringify(doc.authors || []),
    doc.year ?? null,
    doc.pages ?? null,
    doc.isbn ?? null,
    doc.cover_id ?? null,
    JSON.stringify(doc.subjects || []),
    provisionalId,
  );
  return provisionalId;
}

// Resolve os volumes de uma série para registros reais na tabela `books` (reaproveitando o que já existe localmente).
export async function resolveSeriesBooks(rawSeries, { seedBook = null, olModule, upsertFromOl, getBookRow, presentBook, fetchImpl = globalThis.fetch, batchDelayMs = 80 }) {
  if (!rawSeries?.items?.length) return null;
  const seedAuthor = seedBook?.authors?.[0] || rawSeries.author || null;

  // Passo 1: resolve chaves de edição (M -> W) em lotes para já conhecermos todos os workKeys da série.
  const prepared = await mapBatched(rawSeries.items, 4, async (item) => {
    let workKey = item.olKey && OL_WORK_RE.test(item.olKey) ? item.olKey : null;
    if (!workKey && item.olKey && OL_EDITION_RE.test(item.olKey)) {
      workKey = await resolveEditionToWork(item.olKey, { fetchImpl });
    }
    const workKeys = [...new Set([workKey, ...(item.olKeys || [])].filter((k) => k && OL_WORK_RE.test(k)))];
    const expectedAuthors = item.authors?.length ? item.authors : (seedAuthor ? [seedAuthor] : []);
    const itemTitles = [item.title, item.enTitle].filter(Boolean);
    const provisionalId = stableSeriesBookId(item, seedAuthor);
    return { item, workKey, workKeys, expectedAuthors, itemTitles, provisionalId };
  });

  const localIndex = createLocalBookIndex();
  const seriesWorkKeys = new Set(prepared.flatMap((p) => p.workKeys));

  // Conta quantos volumes compartilham o mesmo prefixo de título: se mais de um volume tiver o mesmo
  // prefixo (ex.: "Mistborn: ..."), casamento local por prefixo fica ambíguo e é desabilitado para esse prefixo.
  const prefixCounts = new Map();
  for (const entry of prepared) {
    const prefixes = new Set(entry.itemTitles.map(titlePrefix).filter(Boolean));
    for (const p of prefixes) prefixCounts.set(p, (prefixCounts.get(p) || 0) + 1);
  }
  const allowsPrefixFor = (titles) => titles.every((t) => {
    const p = titlePrefix(t);
    return !p || (prefixCounts.get(p) || 0) <= 1;
  });

  // Passo 2: reserva casamentos locais exatos antes de qualquer prefixo ou consulta remota,
  // impedindo que um único livro local seja reivindicado por dois volumes da mesma série.
  const claimedIds = new Set();
  const initialMatches = prepared.map(() => null);

  for (let i = 0; i < prepared.length; i++) {
    const p = prepared[i];
    const match = findLocalBookMatch(localIndex, {
      workKey: p.workKey,
      workKeys: p.workKeys,
      titles: p.itemTitles,
      authors: p.expectedAuthors,
      excludeIds: claimedIds,
      allowPrefix: false,
    });
    if (match) {
      initialMatches[i] = match;
      claimedIds.add(match);
    }
  }
  for (let i = 0; i < prepared.length; i++) {
    if (initialMatches[i]) continue;
    const p = prepared[i];
    if (!allowsPrefixFor(p.itemTitles)) continue;
    const match = findLocalBookMatch(localIndex, {
      workKey: p.workKey,
      workKeys: p.workKeys,
      titles: p.itemTitles,
      authors: p.expectedAuthors,
      excludeIds: claimedIds,
      allowPrefix: true,
    });
    if (match) {
      initialMatches[i] = match;
      claimedIds.add(match);
    }
  }

  // Passo 3: para os volumes ainda não resolvidos (ou provisórios sem ol_key), consulta a Open Library
  // em lotes menores e cadenciados para evitar rajadas de 429.
  const fetchedDocs = await mapBatched(prepared, 2, async (entry, idx) => {
    const localId = initialMatches[idx];
    const provisionalRow = localIndex.byId.get(entry.provisionalId);
    const hasProvisional = !!provisionalRow;
    const foundOnlyProvisional = localId === entry.provisionalId && hasProvisional && !provisionalRow.ol_key;

    if (localId && !foundOnlyProvisional) {
      return { olDoc: null, foundOnlyProvisional: false, hasProvisional, remoteQueried: false };
    }

    let olDoc = null;
    let remoteQueried = false;
    if (entry.workKey && olModule?.fetchWorkDoc) {
      remoteQueried = true;
      olDoc = await olModule.fetchWorkDoc(entry.workKey).catch(() => null);
    }
    if (!olDoc && olModule?.searchBooks) {
      remoteQueried = true;
      const searchQuery = `${entry.item.enTitle || entry.item.title} ${entry.expectedAuthors[0] || ''}`.trim();
      const docs = await olModule.searchBooks(searchQuery).catch(() => []);
      olDoc = docs.find((d) => {
        if (!authorsMatch(d.authors, entry.expectedAuthors)) return false;
        return entry.itemTitles.some((t) => exactTitleMatch(d.title, t)
          || (d.original_title && exactTitleMatch(d.original_title, t))
          || (allowsPrefixFor(entry.itemTitles) && (sameTitle(d.title, t) || (d.original_title && sameTitle(d.original_title, t)))));
      }) || null;
    }
    return { olDoc, foundOnlyProvisional, hasProvisional, remoteQueried };
  }, { delayMs: batchDelayMs, shouldDelay: (r) => r.remoteQueried });

  // Passo 4: persiste/promove sequencialmente respeitando `claimedIds`.
  const resolved = [];
  for (let i = 0; i < prepared.length; i++) {
    const { item, expectedAuthors, itemTitles, provisionalId } = prepared[i];
    const { olDoc, foundOnlyProvisional, hasProvisional } = fetchedDocs[i];
    let bookId = initialMatches[i];

    const enrichPtTitle = (doc) => {
      const hasDistinctPt = item.title && item.enTitle && foldTitle(item.title) !== foldTitle(item.enTitle);
      return !doc.title_is_pt && hasDistinctPt
        ? { ...doc, title: item.title, title_is_pt: 1, original_title: doc.title }
        : doc;
    };

    if ((!bookId || foundOnlyProvisional) && olDoc) {
      const enriched = enrichPtTitle(olDoc);
      const allTitles = [...itemTitles, enriched.title, enriched.original_title].filter(Boolean);
      const allAuthors = [...expectedAuthors, ...(enriched.authors || [])];
      const existingLocal = !foundOnlyProvisional
        ? findLocalBookMatch(localIndex, {
            workKey: enriched.ol_key,
            isbn: enriched.isbn,
            titles: allTitles,
            authors: allAuthors,
            excludeIds: claimedIds,
            allowPrefix: allowsPrefixFor(allTitles),
          })
        : null;
      if (existingLocal && existingLocal !== provisionalId) {
        bookId = existingLocal;
      } else if (hasProvisional && (!claimedIds.has(provisionalId) || foundOnlyProvisional)) {
        bookId = promoteProvisionalBook(provisionalId, enriched) || upsertFromOl(enriched);
      } else {
        bookId = upsertFromOl(enriched);
      }
    }

    if (!bookId) {
      // Último recurso quando a Open Library não responde: casa livro já na estante com título+autor
      // exatos mesmo se a chave na Wikidata for um redirecionamento antigo da OL.
      const redirectedLocal = findLocalBookMatch(localIndex, {
        workKey: prepared[i].workKey,
        workKeys: prepared[i].workKeys,
        titles: itemTitles,
        authors: expectedAuthors,
        excludeIds: claimedIds,
        allowPrefix: false,
        allowRedirectedShelf: true,
        seriesWorkKeys,
      });
      if (redirectedLocal) {
        bookId = redirectedLocal;
      } else {
        const originalTitle = item.enTitle && foldTitle(item.enTitle) !== foldTitle(item.title) ? item.enTitle : null;
        const titleIsPt = originalTitle ? 1 : 0;
        db.prepare(`INSERT OR IGNORE INTO books (id, title, title_is_pt, original_title, authors, year, source)
                    VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(provisionalId, item.title, titleIsPt, originalTitle, JSON.stringify(expectedAuthors), item.year ?? null, 'series');
        bookId = provisionalId;
      }
    }

    claimedIds.add(bookId);
    const row = getBookRow(bookId);
    if (!row) continue;
    resolved.push({
      ...presentBook(row),
      volume_label: item.ordinal || null,
      volume_key: item.volumeKey || volumeKeyOf(item) || (row.ol_key ? `ol:${row.ol_key}` : null),
    });
  }

  const seen = new Set();
  const books = [];
  for (const b of resolved) {
    if (!b || seen.has(b.id)) continue;
    seen.add(b.id);
    books.push(b);
  }
  if (seedBook?.id && !seen.has(seedBook.id)) {
    const seedRow = getBookRow(seedBook.id);
    if (seedRow) {
      books.push({
        ...presentBook(seedRow),
        volume_label: null,
        volume_key: seedRow.ol_key ? `ol:${seedRow.ol_key}` : null,
      });
    }
  }
  if (!books.length) return null;

  const firstAuthor = rawSeries.author || books.find((b) => b.authors?.length)?.authors?.[0] || seedAuthor || null;
  return {
    title: rawSeries.title,
    source: rawSeries.source,
    external_key: rawSeries.external_key,
    author: firstAuthor,
    truncated: !!rawSeries.truncated,
    total_in_series: rawSeries.total_in_series || books.length,
    books,
  };
}
