// Catálogo de quadrinhos: Grand Comics Database (API pública CC-BY-SA, sem chave),
// Apple Books (encadernados BR/US) e Open Library.
import { db } from './db.js';
import { searchAppleComics } from './applebooks.js';
import { HttpError } from './library/shared.js';
import { searchComicsOpenLibrary } from './openlibrary.js';
import { authorsMatch, foldText, sameTitle } from './text.js';
import { USER_AGENT } from './version.js';

const GCD_API = 'https://www.comics.org/api';
const DAY = 24 * 3600_000;
const GCD_DEFAULT_COOLDOWN_MS = 15 * 60_000;
const GCD_MAX_COOLDOWN_MS = 60 * 60_000;
const GCD_RATE_LIMIT_MSG = 'O catálogo Grand Comics Database atingiu o limite temporário de consultas. Tente novamente em alguns minutos.';

let gcdBlockedUntil = 0;
const gcdInFlight = new Map();

export function resetGcdCooldown() {
  gcdBlockedUntil = 0;
}

function parseRetryAfterMs(res) {
  const hdr = res.headers?.get?.('retry-after');
  if (hdr) {
    const secs = Number(hdr);
    if (Number.isFinite(secs) && secs > 0) return Math.min(GCD_MAX_COOLDOWN_MS, Math.round(secs * 1000));
    const dateMs = Date.parse(hdr);
    if (Number.isFinite(dateMs) && dateMs > Date.now()) {
      return Math.min(GCD_MAX_COOLDOWN_MS, dateMs - Date.now());
    }
  }
  return GCD_DEFAULT_COOLDOWN_MS;
}

async function gcdFetchJson(url, ttlMs, { fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  const cached = db.prepare('SELECT value, expires_at FROM api_cache WHERE key = ?').get(url);
  if (cached && cached.expires_at > Date.now()) return JSON.parse(cached.value);
  if (Date.now() < gcdBlockedUntil) {
    if (cached) return JSON.parse(cached.value);
    throw new HttpError(503, GCD_RATE_LIMIT_MSG);
  }
  const canCoalesce = fetchImpl === globalThis.fetch;
  if (canCoalesce && gcdInFlight.has(url)) return gcdInFlight.get(url);

  const task = (async () => {
    try {
      const res = await fetchImpl(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 404) return null;
      if (res.status === 429) {
        gcdBlockedUntil = Date.now() + parseRetryAfterMs(res);
        if (cached) return JSON.parse(cached.value);
        throw new HttpError(503, GCD_RATE_LIMIT_MSG);
      }
      if (!res.ok) return cached ? JSON.parse(cached.value) : null;
      const data = await res.json();
      db.prepare(`INSERT INTO api_cache (key, value, expires_at) VALUES (?, ?, ?)
                  ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`)
        .run(url, JSON.stringify(data), Date.now() + ttlMs);
      return data;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      return cached ? JSON.parse(cached.value) : null;
    } finally {
      if (canCoalesce) gcdInFlight.delete(url);
    }
  })();

  if (canCoalesce) gcdInFlight.set(url, task);
  return task;
}

// Editoras mais comuns no GCD (evita consultas extras de publisher na maioria das buscas).
const KNOWN_PUBLISHERS = new Map([
  [78, 'Marvel'],
  [54, 'DC'],
  [709, 'Image'],
  [114, 'Dark Horse'],
  [199, 'Vertigo'],
  [1190, 'IDW'],
  [2172, 'BOOM! Studios'],
  [3012, 'Dynamite'],
  [1962, 'Valiant'],
  [4999, 'Panini Brasil'],
  [523, 'Editora Abril'],
  [10557, 'Salvat'],
  [2444, 'Mythos'],
  [12915, 'Pipoca & Nanquim'],
  [8599, 'Devir'],
  [2539, 'Conrad'],
  [1295, 'JBC'],
  [3947, 'NewPOP'],
  [1671, 'Shueisha'],
  [4129, 'Kodansha'],
]);

const extractGcdId = (url, resource) => {
  const m = String(url || '').match(new RegExp(`/${resource}/(\\d+)/`));
  return m ? Number(m[1]) : null;
};

export function parseComicQuery(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return { name: '', year: null, issue: null };
  const maxYear = new Date().getFullYear() + 1;
  let rest = clean;
  let year = null;
  let issue = null;

  const issueMatch = rest.match(/#(\d+(?:\.\d+)?)\b/);
  if (issueMatch) {
    issue = issueMatch[1];
    rest = rest.replace(issueMatch[0], ' ');
  }
  const parenYear = rest.match(/\((\d{4})\)/);
  if (parenYear) {
    const y = Number(parenYear[1]);
    if (y >= 1930 && y <= maxYear) {
      year = y;
      rest = rest.replace(parenYear[0], ' ');
    }
  } else {
    const trailYear = rest.match(/\b(19[3-9]\d|20\d{2})$/);
    if (trailYear && rest.length > 5) {
      const y = Number(trailYear[1]);
      if (y <= maxYear) {
        year = y;
        rest = rest.slice(0, -4);
      }
    }
  }
  return { name: rest.replace(/\s+/g, ' ').trim(), year, issue };
}

function mapGcdFormat(rawFormat, issueCount) {
  const f = foldText(rawFormat || '');
  if (f.includes('omnibus') || f.includes('integral')) return 'omnibus';
  if (f.includes('manga')) return 'manga';
  if (f.includes('hardcover') || f.includes('capa dura')) return 'hardcover';
  if (f.includes('collected') || f.includes('trade paperback') || f.includes('encadernado') || f.includes('album')) return 'tpb';
  if (f.includes('graphic novel')) return 'graphic_novel';
  if (f.includes('one shot')) return 'issue';
  if (issueCount === 1) return 'issue';
  return 'series';
}

function cleanCreditList(raw) {
  const s = String(raw || '').trim();
  if (!s || s === 'None' || s === '?') return [];
  const seen = new Set();
  const out = [];
  for (const part of s.split(';')) {
    const name = part.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
    if (!name || name === '?' || name.toLowerCase() === 'none') continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length === 8) break;
  }
  return out;
}

function cleanCharacters(raw) {
  const s = String(raw || '').trim();
  if (!s || s === 'None') return [];
  const seen = new Set();
  const out = [];
  for (const part of s.split(';')) {
    const name = part.replace(/\s*\[[^\]]*\]\s*/g, ' ').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
    if (!name || name.length < 2 || name.length > 60) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length === 16) break;
  }
  return out;
}

function parsePages(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

export async function resolveGcdPublisher(publisherUrl, { fetchImpl = globalThis.fetch } = {}) {
  const pubId = extractGcdId(publisherUrl, 'publisher');
  if (!pubId) return null;
  if (KNOWN_PUBLISHERS.has(pubId)) return KNOWN_PUBLISHERS.get(pubId);
  const data = await gcdFetchJson(`${GCD_API}/publisher/${pubId}/?format=json`, 30 * DAY, { fetchImpl });
  return data?.name ? String(data.name).trim() : null;
}

function countNonVariantIssues(series) {
  const descriptors = Array.isArray(series.issue_descriptors) ? series.issue_descriptors : [];
  if (!descriptors.length) return Array.isArray(series.active_issues) ? series.active_issues.length : 0;
  // Descritores de variantes quase sempre trazem "[...Variant...]" ou repetem o número base.
  const seenNumbers = new Set();
  for (const d of descriptors) {
    const num = String(d || '').split(/\s+\[/)[0].trim();
    if (num) seenNumbers.add(num);
  }
  return seenNumbers.size || descriptors.length;
}

const stripSeriesNoise = (s) => foldText(s).replace(/^the\s+/, '').replace(/:\s*/g, ' ').replace(/\s+/g, ' ').trim();

function hasGoodExactMatch(list, wantedName, wantedYear) {
  const wantedNorm = stripSeriesNoise(wantedName);
  return list.some((s) => {
    if (!s?.name) return false;
    if (stripSeriesNoise(s.name) !== wantedNorm) return false;
    if (s.country !== 'us' && s.country !== 'br') return false;
    if (wantedYear) {
      const y = s.year_began || 0;
      return Math.abs(y - wantedYear) <= 1;
    }
    return true;
  });
}

function scoreGcdSeries(series, wantedName, wantedYear) {
  let score = 0;
  const normSeries = foldText(series.name);
  const normWanted = foldText(wantedName);
  const cleanSeries = stripSeriesNoise(series.name);
  const cleanWanted = stripSeriesNoise(wantedName);
  if (normSeries === normWanted) score += 110;
  else if (cleanSeries === cleanWanted) score += 95;
  else if (cleanSeries.startsWith(cleanWanted)) score += 45;
  if (wantedYear && series.year_began) {
    const diff = Math.abs(series.year_began - wantedYear);
    if (diff === 0) score += 85;
    else if (diff === 1) score += 55;
    else if (series.year_began <= wantedYear && (!series.year_ended || series.year_ended >= wantedYear)) score += 30;
  }
  if (series.country === 'us') score += 30;
  else if (series.country === 'br') score += 28;
  else if (series.language === 'en' || series.language === 'pt') score += 12;
  const pubId = extractGcdId(series.publisher, 'publisher');
  if (pubId && KNOWN_PUBLISHERS.has(pubId)) score += 20;
  const fmt = foldText(series.publishing_format || '');
  if (fmt.includes('ongoing') || fmt.includes('limited') || fmt.includes('collected') || fmt.includes('encadernado')) score += 10;
  return score;
}

export async function searchGcdSeries(rawQuery, { limit = 10, maxPages = 3, fetchImpl = globalThis.fetch } = {}) {
  const { name, year } = parseComicQuery(rawQuery);
  if (!name || name.length < 2) return [];
  const noColon = name.includes(':') ? name.replace(/:\s*/g, ' ').replace(/\s+/g, ' ').trim() : null;

  const byId = new Map();
  let reqLeft = Math.max(4, maxPages + 1);

  const collect = (rows) => {
    for (const s of rows || []) {
      const id = extractGcdId(s?.api_url, 'series');
      if (s?.name && id && !byId.has(id)) byId.set(id, s);
    }
  };

  const pullPages = async (firstUrl, pageCap) => {
    let url = firstUrl;
    let pages = 0;
    while (url && pages < pageCap && reqLeft > 0) {
      reqLeft--;
      const data = await gcdFetchJson(url, 7 * DAY, { fetchImpl });
      if (!data?.results?.length) break;
      collect(data.results);
      pages++;
      if (hasGoodExactMatch([...byId.values()], name, year)) break;
      url = data.next || null;
    }
  };

  if (year) {
    await pullPages(`${GCD_API}/series/name/${encodeURIComponent(name)}/year/${year}/?format=json`, 2);
    if (!hasGoodExactMatch([...byId.values()], name, year)) {
      if (noColon && byId.size === 0) {
        // Um único fallback sem dois-pontos e sem ano resolve títulos como "Ultimate Comics: Ultimates" e desvio de ano.
        await pullPages(`${GCD_API}/series/name/${encodeURIComponent(noColon)}/?format=json`, 2);
      } else {
        if (noColon) {
          await pullPages(`${GCD_API}/series/name/${encodeURIComponent(noColon)}/year/${year}/?format=json`, 1);
        }
        if (!hasGoodExactMatch([...byId.values()], name, year)) {
          await pullPages(`${GCD_API}/series/name/${encodeURIComponent(noColon || name)}/?format=json`, 2);
        }
      }
    }
  } else {
    await pullPages(`${GCD_API}/series/name/${encodeURIComponent(name)}/?format=json`, maxPages);
    if (!hasGoodExactMatch([...byId.values()], name, null) && noColon) {
      await pullPages(`${GCD_API}/series/name/${encodeURIComponent(noColon)}/?format=json`, 2);
    }
  }

  const all = [...byId.values()];
  if (!all.length) return [];

  const ranked = all
    .sort((a, b) => scoreGcdSeries(b, name, year) - scoreGcdSeries(a, name, year) || (b.year_began || 0) - (a.year_began || 0))
    .slice(0, limit);

  return ranked.map((s) => {
    const id = extractGcdId(s.api_url, 'series');
    const pubId = extractGcdId(s.publisher, 'publisher');
    const issuesCount = countNonVariantIssues(s);
    return {
      gcd_series_id: id,
      name: s.name,
      year_began: s.year_began || null,
      year_ended: s.year_ended || null,
      country: s.country || null,
      language: s.language || null,
      publisher: pubId ? (KNOWN_PUBLISHERS.get(pubId) || null) : null,
      publishing_format: s.publishing_format || null,
      comic_format: mapGcdFormat(s.publishing_format, issuesCount),
      issues_count: issuesCount,
      notes: s.notes ? String(s.notes).trim().slice(0, 400) : null,
    };
  });
}

export async function fetchGcdSeriesOverview(seriesId, { maxPages = 4, fetchImpl = globalThis.fetch } = {}) {
  const id = Number(seriesId);
  if (!Number.isInteger(id) || id <= 0) return null;

  const [meta, firstPage] = await Promise.all([
    gcdFetchJson(`${GCD_API}/series/${id}/?format=json`, 7 * DAY, { fetchImpl }),
    gcdFetchJson(`${GCD_API}/series/${id}/overview/?format=json`, 7 * DAY, { fetchImpl }),
  ]);
  if (!meta && !firstPage) return null;

  const publisher = meta?.publisher ? await resolveGcdPublisher(meta.publisher, { fetchImpl }).catch(() => null) : null;
  const rawIssues = Array.isArray(firstPage?.results) ? [...firstPage.results] : [];
  let nextUrl = firstPage?.next || null;
  let page = 1;
  while (nextUrl && page < maxPages) {
    const more = await gcdFetchJson(nextUrl, 7 * DAY, { fetchImpl }).catch(() => null);
    if (!more?.results?.length) break;
    rawIssues.push(...more.results);
    nextUrl = more.next || null;
    page++;
  }

  const issues = rawIssues.map((item) => {
    const story = item.longest_story || null;
    const writer = cleanCreditList(story?.script);
    const pencils = cleanCreditList(story?.pencils);
    const inks = cleanCreditList(story?.inks);
    const artist = [...new Set([...pencils, ...inks])];
    const colorist = cleanCreditList(story?.colors);
    const yearMatch = String(item.key_date || item.publication_date || '').match(/\b(19\d{2}|20\d{2})\b/);
    return {
      gcd_issue_id: item.issue_id || null,
      number: String(item.number || item.descriptor || '').trim() || '1',
      descriptor: item.descriptor || null,
      title: story?.title ? String(story.title).trim() : null,
      publication_date: item.publication_date || null,
      year: yearMatch ? Number(yearMatch[1]) : (meta?.year_began || null),
      pages: parsePages(story?.page_count),
      credits: { writer, artist, colorist },
      characters: cleanCharacters(story?.characters),
      synopsis: story?.synopsis ? String(story.synopsis).trim().slice(0, 800) : null,
    };
  });

  const allWriters = [...new Set(issues.flatMap((i) => i.credits.writer))].slice(0, 4);
  const allArtists = [...new Set(issues.flatMap((i) => i.credits.artist))].slice(0, 4);
  const allCharacters = [...new Set(issues.flatMap((i) => i.characters))].slice(0, 14);
  const totalCount = firstPage?.count ?? issues.length;

  return {
    gcd_series_id: id,
    name: meta?.name || `Série #${id}`,
    year_began: meta?.year_began || null,
    year_ended: meta?.year_ended || null,
    country: meta?.country || null,
    language: meta?.language || null,
    publisher,
    publishing_format: meta?.publishing_format || null,
    comic_format: mapGcdFormat(meta?.publishing_format, totalCount),
    total_issues: totalCount,
    truncated: totalCount > issues.length,
    credits: { writer: allWriters, artist: allArtists },
    characters: allCharacters,
    issues,
  };
}

export async function searchComicsCatalog(rawQuery, { fetchImpl = globalThis.fetch, includeGcd = true } = {}) {
  const query = String(rawQuery || '').trim();
  if (!query) return { collected: [], series: [], gcd_warning: null };

  const [apple, ol, gcd] = await Promise.allSettled([
    searchAppleComics(query),
    searchComicsOpenLibrary(query),
    includeGcd ? searchGcdSeries(query, { fetchImpl }) : Promise.resolve([]),
  ]);

  const appleDocs = apple.status === 'fulfilled' ? apple.value : [];
  const olDocs = (ol.status === 'fulfilled' ? ol.value : []).map((d) => ({
    ...d,
    media_type: 'comic',
    comic_format: d.pages && d.pages > 400 ? 'omnibus' : 'tpb',
  }));
  const series = gcd.status === 'fulfilled' ? gcd.value : [];
  const gcdWarning = gcd.status === 'rejected' && gcd.reason?.status === 503 ? gcd.reason.message : null;

  const collected = [...appleDocs];
  for (const doc of olDocs) {
    if (collected.some((c) => sameTitle(c.title, doc.title) && authorsMatch(c.authors, doc.authors))) continue;
    collected.push(doc);
  }
  return { collected: collected.slice(0, 16), series, gcd_warning: gcdWarning };
}
