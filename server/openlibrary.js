// Busca de livros: Open Library, com BrasilAPI (ISBN) e Apple Books (título e autor) cobrindo o que falta nela.
import { findByIsbn, searchAppleBooks } from './applebooks.js';
import { fetchJson } from './fetch-json.js';
import { maxBookYear } from './library/shared.js';
import { authorsMatch, cleanIsbn, compactKey, foldText, isValidOlWorkKey, sameTitle } from './text.js';

const HOUR = 3600_000;
// O Descobrir abre com a cópia vencida e atualiza por trás.
const DISCOVER_STALE_MS = 7 * 24 * HOUR;

const DOC_FIELDS = [
  'key', 'title', 'subtitle', 'author_name', 'first_publish_year', 'cover_i',
  'number_of_pages_median', 'isbn', 'subject', 'editions', 'editions.title',
  'editions.cover_i', 'editions.language', 'editions.isbn',
  'ratings_average', 'ratings_count', 'readinglog_count', 'author_alternative_name',
].join(',');

const LIGHT_DOC_FIELDS = DOC_FIELDS
  .split(',')
  .filter((f) => f !== 'editions' && !f.startsWith('editions.'))
  .join(',');

const NOISE_SUBJECT = /^(fiction$|ficção$|novel$|novels$|literature$|general$|large type|accessible|protected|in library|overdrive|open_syllabus|open library staff picks|nyt:|new york times|reading level|internet archive|lending library|spanish language|translations|english |american |long now|ficción$|roman$|fiction,? general|award|staff picks|thesis|textbooks)/i;

export function cleanSubjects(subjects = []) {
  const seen = new Set();
  const out = [];
  for (const raw of subjects) {
    const s = String(raw).trim();
    const k = s.toLowerCase();
    if (!s || s.length > 40 || NOISE_SUBJECT.test(s) || /[=:(]|\d{4}/.test(s) || seen.has(k)) continue;
    seen.add(k);
    out.push(s);
    if (out.length === 10) break;
  }
  return out;
}

export function cleanDescription(desc) {
  const text = typeof desc === 'string' ? desc : desc?.value;
  if (!text) return null;
  return text
    .split(/\n-{3,}\n|\n\*\*Also in|\nContains:|\n\(source:/i)[0]
    .replace(/^\s*\[\d+\]:.*$/gm, '')
    .replace(/\[([^\]]+)\]\[?\d*\]?(\([^)]*\))?/g, '$1')
    .replace(/\r/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim() || null;
}

const isLatin = (name) => /^[\p{Script=Latin}\s.,'’-]+$/u.test(name);

// Mostra "Haruki Murakami", não 村上春樹, quando o catálogo conhece a grafia latina.
function readableAuthors(doc) {
  // Marcadores de catalogação como "[author not identified]" não são autores.
  const names = (doc.author_name || []).filter((a) => a && !/^\[.*\]$/.test(String(a).trim()));
  const aliases = (doc.author_alternative_name || []).filter((a) => isLatin(a) && a !== a.toUpperCase());
  // A mais curta: as longas costumam ser instituições ("Murakami Haruki Kenkyūkai").
  const latinAlias = names.length === 1 && !isLatin(names[0]) && aliases.sort((a, b) => a.length - b.length)[0];
  if (latinAlias) return [latinAlias];
  // A OL repete a mesma pessoa com grafias diferentes ("Vieira Junior", "Vieira Júnior").
  const dedup = new Map();
  for (const a of names) {
    const k = compactKey(a) || String(a).trim();
    if (!k) continue;
    if (!dedup.has(k)) dedup.set(k, a);
  }
  return [...dedup.values()].slice(0, 4);
}

// Normaliza um doc da busca. Se houver edição em português, usa título/capa dela.
export function normalizeDoc(doc) {
  const edition = doc.editions?.docs?.[0];
  const editionIsPt = !!edition?.language?.includes('por');
  let ptTitle = editionIsPt && edition?.title;
  // Catálogos antigos trazem coisas como "Capita es da areia". Se só o acento ou o espaço
  // diferem do título da obra, o da obra é o confiável e continua sendo o título em português.
  const ptKey = ptTitle ? compactKey(ptTitle) : '';
  if (ptKey && ptKey === compactKey(doc.title)) ptTitle = doc.title;
  const key = doc.key?.replace('/works/', '');
  if (!isValidOlWorkKey(key) || !doc.title) return null;
  const rawIsbns = doc.isbn || edition?.isbn || [];
  const isbns = rawIsbns.map(cleanIsbn).filter(Boolean);
  return {
    ol_key: key,
    title: ptTitle || doc.title,
    title_is_pt: ptTitle ? 1 : 0,
    original_title: ptTitle && ptTitle !== doc.title ? doc.title : null,
    subtitle: ptTitle ? null : doc.subtitle || null,
    authors: readableAuthors(doc),
    year: validYear(doc.first_publish_year),
    pages: doc.number_of_pages_median || null,
    isbn: isbns.find((i) => i.length === 13) || isbns[0] || null,
    cover_id: (editionIsPt && edition?.cover_i) || doc.cover_i || null,
    subjects: cleanSubjects(doc.subject),
    // Só para ranquear recomendações; não vai para o banco.
    signals: {
      avg: doc.ratings_average || 0,
      count: doc.ratings_count || 0,
      log: doc.readinglog_count || 0,
      subjects: doc.subject || [],
    },
  };
}

// Neutraliza ":" e operadores Solr/Lucene em consultas digitadas pelo usuário sem alterar buscas simples.
export function sanitizeSearchQuery(rawQuery) {
  return String(rawQuery || '')
    .replace(/[:\\"{}()[\]^~*?+!&|]+/g, ' ')
    .replace(/(^|\s)-+(?=\S)/g, '$1')
    .replace(/\b(AND|OR|NOT)\b/g, (op) => op.toLowerCase())
    .replace(/\s+/g, ' ')
    .trim();
}

async function searchDocs(query, { limit = 20, sort, ttl = 24 * HOUR, staleMs, editions = true, timeoutMs, totalTimeoutMs, retries } = {}) {
  const params = new URLSearchParams({ q: query, limit: String(limit), fields: editions ? DOC_FIELDS : LIGHT_DOC_FIELDS, lang: 'por' });
  if (sort) params.set('sort', sort);
  const opts = { staleMs };
  if (timeoutMs !== undefined) opts.timeoutMs = timeoutMs;
  if (totalTimeoutMs !== undefined) opts.totalTimeoutMs = totalTimeoutMs;
  if (retries !== undefined) opts.retries = retries;
  const data = await fetchJson(`https://openlibrary.org/search.json?${params}`, ttl, opts);
  return (data?.docs || []).map(normalizeDoc).filter(Boolean);
}

const ISBN_RE = /^(97[89])?\d{9}[\dX]$/;

const isSameBook = (a, b) => (sameTitle(a.title, b.title) || (a.original_title && sameTitle(a.original_title, b.title)))
  && authorsMatch(a.authors, b.authors);

// "s.h.i.e.l.d." -> "shield" para casar siglas pontuadas sem quebrar em letras soltas.
const DOTTED_ACRONYM_RE = /\b(?:[A-Za-z]\.){2,}/;
const compactAcronym = (s) => String(s || '').replace(/\b(?:[A-Za-z]\.){2,}/g, (m) => m.replace(/\./g, ''));

function queryTerms(query) {
  const folded = foldText(compactAcronym(query));
  return folded.split(' ').filter((w) => w.length >= 2);
}

function matchesQuery(doc, query) {
  const raw = [doc.title, doc.original_title, ...(doc.authors || [])].join(' ');
  const text = ` ${foldText(raw)} ${foldText(compactAcronym(raw))} `;
  const terms = queryTerms(query);
  if (!terms.length) return foldText(query).split(' ').every((word) => text.includes(` ${word} `));
  return terms.every((word) => text.includes(` ${word} `));
}

function matchesAnyQueryTerm(doc, query) {
  const raw = [doc.title, doc.original_title, ...(doc.authors || [])].join(' ');
  const text = ` ${foldText(raw)} ${foldText(compactAcronym(raw))} `;
  const terms = queryTerms(query);
  if (!terms.length) return true;
  return terms.some((word) => text.includes(` ${word} `));
}

// Duas consultas em paralelo: a geral e a restrita a edições em português.
// Obras com edição em pt sobem para o topo e aparecem com o título brasileiro.
// Na busca interativa (/api/search), a consulta geral dispensa `editions` (que multiplica o tempo na Open Library)
// e usa orçamento curto; o enriquecimento em segundo plano mantém o modo completo com retries padrão.
export async function searchBooks(rawQuery, { appleBooks = true, interactive = false } = {}) {
  const query = String(rawQuery || '').trim();
  if (!query) return [];
  const compact = query.replace(/[-\s]/g, '').toUpperCase();
  if (ISBN_RE.test(compact)) return searchIsbn(compact, { appleBooks, interactive });

  const safeQuery = sanitizeSearchQuery(query);
  if (!safeQuery) return [];

  const generalOpts = interactive
    ? { limit: 20, editions: false, timeoutMs: 6_500, totalTimeoutMs: 6_500, retries: 1 }
    : { limit: 20 };
  const ptOpts = interactive
    ? { limit: 15, editions: true, timeoutMs: 6_000, totalTimeoutMs: 6_000, retries: 1 }
    : { limit: 15 };

  const [general, pt, apple] = await Promise.allSettled([
    searchDocs(safeQuery, generalOpts),
    searchDocs(`${safeQuery} language:por`, ptOpts),
    appleBooks ? searchAppleBooks(safeQuery) : [],
  ]);
  const appleDocs = apple.status === 'fulfilled' ? apple.value : [];
  if (general.status === 'rejected' && pt.status === 'rejected' && !appleDocs.length) throw general.reason;

  const generalDocs = general.status === 'fulfilled' ? general.value : [];
  const ptDocs = pt.status === 'fulfilled' ? pt.value : [];
  const ptByKey = new Map(ptDocs.map((d) => [d.ol_key, d]));
  const generalKeys = new Set(generalDocs.map((d) => d.ol_key));
  const merged = generalDocs.map((d) => {
    const ptDoc = ptByKey.get(d.ol_key);
    return ptDoc?.title_is_pt
      ? {
          ...d,
          ...ptDoc,
          authors: ptDoc.authors?.length ? ptDoc.authors : d.authors,
          year: ptDoc.year || d.year,
          pages: d.pages || ptDoc.pages,
          isbn: ptDoc.isbn || d.isbn,
          cover_id: ptDoc.cover_id || d.cover_id,
          subjects: ptDoc.subjects?.length ? ptDoc.subjects : d.subjects,
        }
      : d;
  });
  const hasDottedAcronym = DOTTED_ACRONYM_RE.test(query);
  const extra = ptDocs.filter((d) => !generalKeys.has(d.ol_key) && (!hasDottedAcronym || !generalDocs.length || matchesAnyQueryTerm(d, safeQuery)));
  // Mantém a relevância da busca geral, mas com as obras exclusivas em pt logo depois do 1º resultado.
  const catalogue = [...merged.slice(0, 1), ...extra.slice(0, 5), ...merged.slice(1)];
  const missing = appleDocs.filter((a) => !catalogue.some((d) => isSameBook(d, a))).slice(0, 6);
  // Se o primeiro resultado do catálogo nem contém o que foi digitado, o achado brasileiro vem antes.
  const lead = catalogue.length && matchesQuery(catalogue[0], safeQuery) ? 1 : 0;
  return [...catalogue.slice(0, lead), ...missing, ...catalogue.slice(lead)].slice(0, 24);
}

const positiveInt = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const validYear = (v) => {
  const n = positiveInt(v);
  return n !== null && n <= maxBookYear() ? n : null;
};

const brasilApi = (isbn, opts) => fetchJson(`https://brasilapi.com.br/api/isbn/v1/${isbn}`, 7 * 24 * HOUR, opts);

// A BrasilAPI às vezes aponta para uma capa da própria Open Library.
const olCoverId = (url) => Number(String(url || '').match(/^https:\/\/covers\.openlibrary\.org\/b\/id\/(\d+)-/)?.[1]) || null;

async function searchIsbn(isbn, { appleBooks, interactive = false }) {
  const olOpts = interactive ? { limit: 5, timeoutMs: 5_000, totalTimeoutMs: 5_000, retries: 1 } : { limit: 5 };
  const brOpts = interactive ? { timeoutMs: 5_000, totalTimeoutMs: 5_000, retries: 1 } : undefined;
  const brFillOpts = interactive ? { timeoutMs: 3_500, totalTimeoutMs: 3_500, retries: 0 } : undefined;
  let olErr = null;
  let docs = [];
  try {
    docs = await searchDocs(`isbn:${isbn}`, olOpts);
  } catch (err) {
    olErr = err;
  }
  if (docs.length) {
    // Mesmo ISBN, mesma edição: a BrasilAPI pode completar o que a Open Library não tem.
    const br = docs.some((d) => !d.pages) ? await brasilApi(isbn, brFillOpts).catch(() => null) : null;
    return docs.map((d) => ({ ...d, isbn, pages: d.pages || positiveInt(br?.page_count) }));
  }

  let br = null;
  let brErr = null;
  try {
    br = await brasilApi(isbn, brOpts);
  } catch (err) {
    brErr = err;
  }
  if (br?.title) {
    return [{
      ol_key: null,
      title: br.title,
      title_is_pt: 1,
      original_title: null,
      subtitle: br.subtitle || null,
      authors: Array.isArray(br.authors) ? br.authors : [],
      year: validYear(br.year),
      pages: positiveInt(br.page_count),
      isbn,
      cover_id: olCoverId(br.cover_url),
      cover_isbn: isbn,
      subjects: cleanSubjects(br.subjects || []),
      description: cleanDescription(br.synopsis),
      source: 'brasilapi',
    }];
  }
  const apple = appleBooks ? await findByIsbn(isbn).catch(() => null) : null;
  if (apple) return [{ ...apple, isbn, cover_isbn: isbn }];
  if (olErr || brErr) throw olErr || brErr;
  return [];
}

export async function workDetails(olKey) {
  if (!isValidOlWorkKey(olKey)) return null;
  const work = await fetchJson(`https://openlibrary.org/works/${olKey}.json`, 7 * 24 * HOUR);
  if (!work) return null;
  const firstCover = (work.covers || []).find((c) => c > 0) || null;
  return {
    title: work.title,
    description: cleanDescription(work.description),
    subjects: cleanSubjects(work.subjects),
    cover_id: firstCover,
  };
}

// Quando a obra é aberta direto pelo ID (sem passar pela busca).
export async function fetchWorkDoc(olKey) {
  if (!isValidOlWorkKey(olKey)) return null;
  const [general, pt] = await Promise.allSettled([
    searchDocs(`key:/works/${olKey}`, { limit: 1, ttl: 7 * 24 * HOUR }),
    searchDocs(`key:/works/${olKey} language:por`, { limit: 1, ttl: 7 * 24 * HOUR }),
  ]);
  const ptDoc = pt.status === 'fulfilled' && pt.value[0]?.title_is_pt ? pt.value[0] : null;
  return ptDoc || (general.status === 'fulfilled' ? general.value[0] : null) || null;
}

export async function communityData(olKey) {
  if (!isValidOlWorkKey(olKey)) {
    return { average: null, count: 0, counts: null, want: 0, reading: 0, read: 0 };
  }
  const [ratings, shelves] = await Promise.allSettled([
    fetchJson(`https://openlibrary.org/works/${olKey}/ratings.json`, 24 * HOUR),
    fetchJson(`https://openlibrary.org/works/${olKey}/bookshelves.json`, 24 * HOUR),
  ]);
  const r = ratings.status === 'fulfilled' ? ratings.value : null;
  const s = shelves.status === 'fulfilled' ? shelves.value?.counts : null;
  return {
    average: r?.summary?.average ?? null,
    count: r?.summary?.count ?? 0,
    counts: r?.counts ?? null,
    want: s?.want_to_read ?? 0,
    reading: s?.currently_reading ?? 0,
    read: s?.already_read ?? 0,
  };
}

export async function trending() {
  const data = await fetchJson('https://openlibrary.org/trending/weekly.json?limit=40', 6 * HOUR, { staleMs: DISCOVER_STALE_MS });
  return (data?.works || []).map(normalizeDoc).filter((d) => d && d.cover_id).slice(0, 18);
}

// O que muita gente lê e tem edição em português: separa livro de verdade de catalogação perdida.
export const popularInPortuguese = (query, limit = 60) =>
  searchDocs(`${query} language:por`, { limit, sort: 'readinglog', ttl: 7 * 24 * HOUR, staleMs: DISCOVER_STALE_MS });

export const byAuthor = (author, limit = 14) =>
  searchDocs(`author:"${String(author || '').replace(/["\\]/g, '')}"`, { limit, ttl: 7 * 24 * HOUR })
    .then((docs) => docs.filter((d) => d.cover_id));

const COMIC_SUBJECT_RE = /comic|graphic novel|superhero|manga|quadrinh|bande dessin/i;

export async function searchComicsOpenLibrary(rawQuery) {
  const query = String(rawQuery || '').trim();
  if (!query) return [];
  const compact = query.replace(/[-\s]/g, '').toUpperCase();
  if (ISBN_RE.test(compact)) return searchIsbn(compact, { appleBooks: true, interactive: true });
  const safeQuery = sanitizeSearchQuery(compactAcronym(query));
  if (!safeQuery) return [];
  const docs = await searchDocs(`${safeQuery} subject:"Comics & graphic novels"`, { limit: 12, timeoutMs: 6_500, totalTimeoutMs: 6_500, retries: 1 });
  return docs.filter((d) => d.cover_id || (d.subjects || []).some((s) => COMIC_SUBJECT_RE.test(s)));
}
