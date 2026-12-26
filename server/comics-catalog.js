// Catálogo de quadrinhos: Grand Comics Database (API pública CC-BY-SA, sem chave),
// Apple Books (encadernados BR/US), Open Library, wikis MediaWiki (CC-BY-SA) e,
// opcionalmente, Comic Vine ou Metron para capas exatas de cada edição avulsa.
import { db } from './db.js';
import { searchAppleComics } from './applebooks.js';
import { decodeXmlEntities } from './comic-guides.js';
import { fetchJson } from './fetch-json.js';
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

// Títulos muito buscados em português mapeados para o nome original nos catálogos de HQs.
const PT_COMIC_ALIASES = new Map([
  ['guerras secretas', 'Secret Wars'],
  ['guerra civil', 'Civil War'],
  ['doutor destino', 'Doctor Doom'],
  ['livros do destino', 'Books of Doom'],
  ['quarteto fantastico', 'Fantastic Four'],
  ['fundacao futuro', 'FF'],
  ['reinado sombrio quarteto fantastico', 'Dark Reign: Fantastic Four'],
  ['vingadores', 'Avengers'],
  ['os vingadores', 'Avengers'],
  ['novos vingadores', 'New Avengers'],
  ['poderosos vingadores', 'Mighty Avengers'],
  ['mundo dos vingadores', 'Avengers World'],
  ['guerreiros secretos', 'Secret Warriors'],
  ['homem aranha', 'Spider-Man'],
  ['homem-aranha', 'Spider-Man'],
  ['homem de ferro', 'Iron Man'],
  ['capitao america', 'Captain America'],
  ['doutor estranho', 'Doctor Strange'],
  ['demolidor', 'Daredevil'],
  ['justiceiro', 'Punisher'],
  ['surfista prateado', 'Silver Surfer'],
  ['guardioes da galaxia', 'Guardians of the Galaxy'],
  ['dinastia x', 'House of X'],
  ['potencias de x', 'Powers of X'],
  ['fabulosos x-men', 'Uncanny X-Men'],
  ['os fabulosos x-men', 'Uncanny X-Men'],
  ['fabulosos x men', 'Uncanny X-Men'],
  ['surpreendentes x-men', 'Astonishing X-Men'],
  ['novos x-men', 'New X-Men'],
  ['liga da justica', 'Justice League'],
  ['mulher maravilha', 'Wonder Woman'],
  ['mulher-maravilha', 'Wonder Woman'],
  ['lanterna verde', 'Green Lantern'],
  ['esquadrao suicida', 'Suicide Squad'],
  ['cavaleiro das trevas', 'Dark Knight'],
  ['infinito', 'Infinity'],
  ['o tempo se esgota', 'Time Runs Out'],
  ['deus ama o homem mata', 'X-Men: God Loves, Man Kills'],
  ['triunfo e tormento', 'Doctor Strange & Doctor Doom: Triumph and Torment'],
]);

const PT_ALIASES_BY_KEY = new Map([...PT_COMIC_ALIASES].map(([pt, en]) => [foldText(pt), en]));

export const exactComicAlias = (name) => PT_ALIASES_BY_KEY.get(foldText(name)) ?? null;

export function resolveComicSearchNames(rawName) {
  const clean = String(rawName || '').trim();
  if (!clean) return [];
  const norm = foldText(clean).replace(/[,-]+/g, ' ').replace(/\s+/g, ' ').trim();
  const out = [clean];
  const exact = PT_COMIC_ALIASES.get(norm);
  if (exact) {
    if (foldText(exact) !== foldText(clean)) out.push(exact);
    return out;
  }
  const sorted = [...PT_COMIC_ALIASES.entries()].sort((a, b) => b[0].length - a[0].length);
  for (const [pt, en] of sorted) {
    const escaped = pt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(^|\\s)${escaped}(\\s|$)`).test(norm) && !out.some((x) => foldText(x) === foldText(en))) {
      out.push(en);
      break;
    }
  }
  return out;
}

export function parseComicQuery(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return { name: '', year: null, issue: null };
  const maxYear = new Date().getFullYear() + 1;
  let rest = clean;
  let year = null;
  let issue = null;

  const issueMatch = rest.match(/#\s*(\d+(?:\.\d+)?)\b/);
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

// ---- Consulta detalhada de edição avulsa (Metron / Comic Vine / MediaWiki / Apple Books) ----

function stripWikiMarkup(raw) {
  if (!raw) return null;
  let s = String(raw);
  s = s.replace(/<ref\b[^>]*>[\s\S]*?<\/ref>/gi, ' ').replace(/<ref\b[^>]*\/>/gi, ' ');
  s = s.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ');
  // Remove templates simples {{...}} sem aninhamento profundo.
  for (let i = 0; i < 3; i++) s = s.replace(/\{\{[^{}]*\}\}/g, '');
  s = s.replace(/\[\[[^\]|]+\|([^\]]+)\]\]/g, '$1').replace(/\[\[([^\]]+)\]\]/g, '$1');
  s = s.replace(/'{2,}/g, '');
  s = decodeXmlEntities(s).replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return s || null;
}

function stripHtmlText(raw) {
  if (!raw) return null;
  const s = decodeXmlEntities(String(raw).replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n').replace(/<[^>]+>/g, ' '))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return s || null;
}

function parseInfoboxFields(wikitext) {
  const map = new Map();
  if (!wikitext) return map;
  const lines = String(wikitext).split(/\r?\n/);
  let currentKey = null;
  for (const line of lines) {
    const m = line.match(/^\|\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/);
    if (m) {
      currentKey = m[1].toLowerCase();
      map.set(currentKey, m[2].trim());
    } else if (currentKey && !line.startsWith('|') && !line.startsWith('}}') && line.trim()) {
      const prev = map.get(currentKey) || '';
      if (prev.length < 1500) map.set(currentKey, `${prev}\n${line.trim()}`.trim());
    }
  }
  return map;
}

function collectInfoboxList(fields, prefixes) {
  const out = [];
  const seen = new Set();
  for (const [k, v] of fields) {
    if (!prefixes.some((p) => k.startsWith(p))) continue;
    const clean = stripWikiMarkup(v);
    if (!clean || clean === '?' || clean.toLowerCase() === 'none') continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length === 8) break;
  }
  return out;
}

function wikiBaseNames(seriesName, seriesYear) {
  const names = resolveComicSearchNames(seriesName);
  const out = [];
  const add = (n) => {
    const clean = String(n || '').trim();
    if (clean && !out.some((x) => foldText(x) === foldText(clean))) out.push(clean);
  };
  for (const n of names) {
    add(n);
    if (n.includes(':')) add(n.replace(/:\s*/g, ' ').replace(/\s+/g, ' '));
    if (/^uncanny\s+/i.test(n) && (!seriesYear || seriesYear <= 1981)) {
      add(n.replace(/^uncanny\s+/i, ''));
    }
  }
  // Coloca os aliases em inglês primeiro (wikis são em inglês).
  return out.length > 1 ? [...out.slice(1), out[0]] : out;
}

async function fetchWikiIssues(host, seriesName, issueNumber, { seriesYear = null, fetchImpl = globalThis.fetch } = {}) {
  const num = String(issueNumber || '1').trim().replace(/^#/, '');
  const bases = wikiBaseNames(seriesName, seriesYear).slice(0, 3);
  if (!bases.length) return [];

  const titles = [];
  for (const b of bases) {
    for (let v = 1; v <= 8; v++) titles.push(`${b} Vol ${v} ${num}`);
    if (num === '1') titles.push(b);
  }
  const uniqueTitles = [...new Set(titles)].slice(0, 32);
  const qs = new URLSearchParams({
    action: 'query',
    titles: uniqueTitles.join('|'),
    redirects: '1',
    prop: 'revisions',
    rvprop: 'content',
    rvslots: 'main',
    rvsection: '0',
    format: 'json',
  });
  const url = `https://${host}/api.php?${qs}`;
  const data = await fetchJson(url, 30 * DAY, {
    fetchImpl,
    timeoutMs: 8_000,
    retries: 0,
    returnNullOnError: true,
  });
  const pages = Object.values(data?.query?.pages || {}).filter((p) => p && !p.missing && p.revisions?.[0]);
  const publisher = host.includes('marvel') ? 'Marvel' : host.includes('dc') ? 'DC' : null;
  const results = [];

  for (const page of pages) {
    const raw = page.revisions[0]?.slots?.main?.['*'] || '';
    if (!raw || !/Comic Template|Infobox Comic|StoryTitle1|Writers?1_1|Image1\s*=/i.test(raw)) continue;
    const fields = parseInfoboxFields(raw);
    const year = Number(fields.get('year') || 0) || null;
    const month = Number(fields.get('month') || 0) || null;
    const releaseDate = stripWikiMarkup(fields.get('releasedate'))
      || (year && month ? `${year}-${String(month).padStart(2, '0')}` : (year ? String(year) : null));
    const title = stripWikiMarkup(fields.get('storytitle1'));
    const writer = collectInfoboxList(fields, ['writers1_', 'writer1_']);
    const pencils = collectInfoboxList(fields, ['pencilers1_', 'penciler1_', 'artists1_']);
    const inks = collectInfoboxList(fields, ['inkers1_', 'inker1_']);
    const artist = [...new Set([...pencils, ...inks])].slice(0, 8);
    const colorist = collectInfoboxList(fields, ['colorists1_', 'colorist1_']);
    const coverArtist = collectInfoboxList(fields, ['image1_artist', 'coverartist']);
    const synopsis = stripWikiMarkup(fields.get('solicit1') || fields.get('synopsis1') || fields.get('quote1'));
    const volMatch = page.title.match(/^(.+?)\s+Vol\s+(\d+)\s+(.+)$/i);
    const pageSeries = volMatch ? volMatch[1].trim() : page.title;
    const pageNum = volMatch ? volMatch[3].trim() : num;
    const externalUrl = `https://${host}/wiki/${encodeURIComponent(page.title.replace(/ /g, '_'))}`;

    let score = 0;
    if (seriesYear && year) {
      const diff = Math.abs(year - seriesYear);
      if (diff === 0) score += 100;
      else if (year === seriesYear + 1) score += 85; // cover date costuma ser 1-2 meses à frente
      else if (diff <= 2) score += 60;
      else if (year >= seriesYear && year <= seriesYear + 15) score += 35;
      else score -= Math.min(40, diff);
    } else if (year) {
      score += Math.min(20, Math.max(0, Math.floor((year - 1960) / 3)));
    }
    if (title) score += 10;
    if (writer.length) score += 10;

    results.push({
      score,
      series_name: pageSeries,
      series_year: year,
      issue_number: pageNum,
      title,
      publisher,
      release_date: releaseDate,
      pages: null,
      credits: { writer, artist, colorist, cover_artist: coverArtist },
      characters: [],
      synopsis: synopsis ? synopsis.slice(0, 900) : null,
      cover_url: null,
      cover_kind: null,
      source: host.includes('marvel') ? 'marvel-wiki' : 'dc-wiki',
      external_url: externalUrl,
    });
  }

  return results.sort((a, b) => b.score - a.score || (b.series_year || 0) - (a.series_year || 0));
}

async function fetchMetronIssue(seriesName, issueNumber, { seriesYear = null, metronAuth, fetchImpl = globalThis.fetch } = {}) {
  if (!metronAuth?.username || !metronAuth?.password) return null;
  const auth = Buffer.from(`${metronAuth.username}:${metronAuth.password}`).toString('base64');
  const names = wikiBaseNames(seriesName, seriesYear).slice(0, 2);
  const num = String(issueNumber || '1').trim().replace(/^#/, '');

  for (const name of names) {
    const qs = new URLSearchParams({ series_name: name, number: num });
    if (seriesYear) qs.set('series_year_began', String(seriesYear));
    const listUrl = `https://metron.cloud/api/issue/?${qs}`;
    let data = await fetchJson(listUrl, 30 * DAY, {
      cacheKey: `metron:issue:${foldText(name)}:${seriesYear || ''}:${num}`,
      headers: { Authorization: `Basic ${auth}` },
      fetchImpl,
      timeoutMs: 10_000,
      retries: 0,
      returnNullOnError: true,
    });
    if (!data?.results?.length && seriesYear) {
      const qsNoYear = new URLSearchParams({ series_name: name, number: num });
      data = await fetchJson(`https://metron.cloud/api/issue/?${qsNoYear}`, 30 * DAY, {
        cacheKey: `metron:issue:${foldText(name)}::${num}`,
        headers: { Authorization: `Basic ${auth}` },
        fetchImpl,
        timeoutMs: 10_000,
        retries: 0,
        returnNullOnError: true,
      });
    }
    const items = Array.isArray(data?.results) ? data.results : [];
    if (!items.length) continue;
    const picked = [...items].sort((a, b) => {
      const da = seriesYear && a.series?.year_began ? Math.abs(a.series.year_began - seriesYear) : 50;
      const dbYear = seriesYear && b.series?.year_began ? Math.abs(b.series.year_began - seriesYear) : 50;
      return da - dbYear;
    })[0];
    if (!picked?.id) continue;

    const detail = await fetchJson(`https://metron.cloud/api/issue/${picked.id}/`, 30 * DAY, {
      cacheKey: `metron:detail:${picked.id}`,
      headers: { Authorization: `Basic ${auth}` },
      fetchImpl,
      timeoutMs: 10_000,
      retries: 0,
      returnNullOnError: true,
    });
    const d = detail || picked;
    const credits = { writer: [], artist: [], colorist: [], cover_artist: [] };
    for (const c of d.credits || []) {
      const cname = c?.creator ? String(c.creator).trim() : null;
      if (!cname) continue;
      const roles = (c.role || []).map((r) => foldText(r?.name || r));
      if (roles.some((r) => r.includes('writer') || r.includes('script'))) credits.writer.push(cname);
      if (roles.some((r) => r.includes('pencil') || r.includes('ink') || r.includes('artist'))) credits.artist.push(cname);
      if (roles.some((r) => r.includes('color'))) credits.colorist.push(cname);
      if (roles.some((r) => r.includes('cover'))) credits.cover_artist.push(cname);
    }
    return {
      series_name: d.series?.name || name,
      series_year: d.series?.year_began || seriesYear || null,
      issue_number: String(d.number || num),
      title: Array.isArray(d.name) ? (d.name[0] || null) : (d.name || null),
      publisher: d.publisher?.name || null,
      release_date: d.store_date || d.cover_date || null,
      pages: parsePages(d.page),
      credits: {
        writer: [...new Set(credits.writer)].slice(0, 6),
        artist: [...new Set(credits.artist)].slice(0, 6),
        colorist: [...new Set(credits.colorist)].slice(0, 6),
        cover_artist: [...new Set(credits.cover_artist)].slice(0, 4),
      },
      characters: (d.characters || []).map((c) => c?.name).filter(Boolean).slice(0, 14),
      synopsis: d.desc ? String(d.desc).trim().slice(0, 900) : null,
      cover_url: d.image || null,
      cover_kind: d.image ? 'issue' : null,
      source: 'metron',
      external_url: d.resource_url || `https://metron.cloud/issue/${picked.id}/`,
    };
  }
  return null;
}

async function fetchComicVineIssue(seriesName, issueNumber, { seriesYear = null, comicVineKey, fetchImpl = globalThis.fetch } = {}) {
  if (!comicVineKey) return null;
  const names = wikiBaseNames(seriesName, seriesYear).slice(0, 2);
  const num = String(issueNumber || '1').trim().replace(/^#/, '');

  for (const name of names) {
    const volQs = new URLSearchParams({
      api_key: comicVineKey,
      format: 'json',
      filter: `name:${name}`,
      field_list: 'id,name,start_year,publisher,count_of_issues',
      limit: '20',
    });
    const volData = await fetchJson(`https://comicvine.gamespot.com/api/volumes/?${volQs}`, 30 * DAY, {
      cacheKey: `comicvine:vol:${foldText(name)}`,
      fetchImpl,
      timeoutMs: 10_000,
      retries: 0,
      returnNullOnError: true,
    });
    const vols = Array.isArray(volData?.results) ? volData.results : [];
    if (!vols.length) continue;
    const rankedVols = [...vols].sort((a, b) => {
      const exactA = stripSeriesNoise(a.name) === stripSeriesNoise(name) ? 100 : 0;
      const exactB = stripSeriesNoise(b.name) === stripSeriesNoise(name) ? 100 : 0;
      const ya = Number(a.start_year) || 0;
      const yb = Number(b.start_year) || 0;
      const diffA = seriesYear && ya ? Math.abs(ya - seriesYear) : 20;
      const diffB = seriesYear && yb ? Math.abs(yb - seriesYear) : 20;
      const yearScoreA = diffA === 0 ? 80 : diffA === 1 ? 55 : Math.max(0, 20 - diffA);
      const yearScoreB = diffB === 0 ? 80 : diffB === 1 ? 55 : Math.max(0, 20 - diffB);
      return (exactB + yearScoreB) - (exactA + yearScoreA);
    });
    const vol = rankedVols[0];
    if (!vol?.id) continue;

    const issQs = new URLSearchParams({
      api_key: comicVineKey,
      format: 'json',
      filter: `volume:${vol.id},issue_number:${num}`,
      field_list: 'id,name,issue_number,cover_date,store_date,description,image,site_detail_url',
      limit: '5',
    });
    const issData = await fetchJson(`https://comicvine.gamespot.com/api/issues/?${issQs}`, 30 * DAY, {
      cacheKey: `comicvine:issue:${vol.id}:${num}`,
      fetchImpl,
      timeoutMs: 10_000,
      retries: 0,
      returnNullOnError: true,
    });
    const iss = issData?.results?.[0];
    if (!iss) continue;
    const coverUrl = iss.image?.super_url || iss.image?.medium_url || iss.image?.small_url || null;
    return {
      series_name: vol.name || name,
      series_year: Number(vol.start_year) || seriesYear || null,
      issue_number: String(iss.issue_number || num),
      title: iss.name ? String(iss.name).trim() : null,
      publisher: vol.publisher?.name || null,
      release_date: iss.store_date || iss.cover_date || null,
      pages: null,
      credits: { writer: [], artist: [], colorist: [], cover_artist: [] },
      characters: [],
      synopsis: stripHtmlText(iss.description)?.slice(0, 900) || null,
      cover_url: coverUrl,
      cover_kind: coverUrl ? 'issue' : null,
      source: 'comicvine',
      external_url: iss.site_detail_url || null,
    };
  }
  return null;
}

function appleHiResCover(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  return rawUrl.replace(/\/\d+x\d+bb\.(jpg|png|webp)$/i, '/600x600bb.$1');
}

function significantTokens(text) {
  const stop = new Set(['the', 'of', 'and', 'vol', 'book', 'comic', 'comics', 'marvel', 'dc', 'part', 'os', 'as', 'da', 'de', 'do', 'em']);
  return foldText(text)
    .replace(/\(\d{4}\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !stop.has(t));
}

function titleMatchesTokens(candidateTitle, wantedTitle) {
  const wanted = significantTokens(wantedTitle);
  if (!wanted.length) return false;
  const hay = foldText(candidateTitle).replace(/[^a-z0-9]+/g, ' ');
  const hits = wanted.filter((t) => hay.includes(t)).length;
  return hits >= Math.min(wanted.length, Math.max(1, Math.ceil(wanted.length * 0.7)));
}

async function searchAppleCoverForIssue(seriesName, issueNumber, collectedIn, { fetchImpl = globalThis.fetch } = {}) {
  const num = String(issueNumber || '1').trim().replace(/^#/, '');
  const escapedNum = num.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const issueTokenRe = new RegExp(`#${escapedNum}(?![0-9.])`);
  const names = wikiBaseNames(seriesName, null);
  const primary = names[0] || seriesName;

  // 1) Tenta edição avulsa exata na Apple Books US (cobre DC, Image e várias editoras).
  const singleUrl = `https://itunes.apple.com/search?${new URLSearchParams({
    term: `"${primary} #${num}"`,
    country: 'us',
    media: 'ebook',
    limit: '6',
  })}`;
  const singleData = await fetchJson(singleUrl, 30 * DAY, { fetchImpl, timeoutMs: 7_000, retries: 0, returnNullOnError: true });
  for (const item of singleData?.results || []) {
    if (!item?.trackName || !item?.artworkUrl100) continue;
    if (issueTokenRe.test(item.trackName) && titleMatchesTokens(item.trackName, primary)) {
      return { cover_url: appleHiResCover(item.artworkUrl100), cover_kind: 'issue', apple_title: item.trackName };
    }
  }

  // 2) Fallback honesto: capa do encadernado (`collected_in`) ou da série na Apple Books.
  const fallbackQueries = [...new Set([collectedIn, primary].filter(Boolean))];
  for (const fallbackQuery of fallbackQueries) {
    const cleanQuery = String(fallbackQuery).replace(/\s*\(\d{4}\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
    const tpbUrl = `https://itunes.apple.com/search?${new URLSearchParams({
      term: cleanQuery,
      country: 'us',
      media: 'ebook',
      limit: '6',
    })}`;
    const tpbData = await fetchJson(tpbUrl, 30 * DAY, { fetchImpl, timeoutMs: 7_000, retries: 0, returnNullOnError: true });
    for (const item of tpbData?.results || []) {
      if (!item?.trackName || !item?.artworkUrl100) continue;
      const genres = (item.genres || []).map((g) => foldText(g));
      const isComic = genres.some((g) => g.includes('comic') || g.includes('graphic novel') || g.includes('superhero') || g.includes('manga'));
      if (isComic && titleMatchesTokens(item.trackName, cleanQuery)) {
        return { cover_url: appleHiResCover(item.artworkUrl100), cover_kind: 'collected', apple_title: item.trackName };
      }
    }
  }
  return null;
}

export async function fetchComicIssueDetails({
  seriesName,
  seriesYear = null,
  issueNumber = '1',
  collectedIn = null,
  publisher = null,
  gcdSeriesId = null,
  gcdIssueId = null,
}, { fetchImpl = globalThis.fetch, comicVineKey = null, metronAuth = null } = {}) {
  const series = String(seriesName || '').trim();
  const num = String(issueNumber || '1').trim().replace(/^#/, '') || '1';
  if (!series) return null;

  const base = {
    series_name: series,
    series_year: seriesYear ? Number(seriesYear) : null,
    issue_number: num,
    title: null,
    publisher: publisher || null,
    release_date: null,
    pages: null,
    credits: { writer: [], artist: [], colorist: [], cover_artist: [] },
    characters: [],
    synopsis: null,
    cover_url: null,
    cover_kind: null,
    source: null,
    external_url: null,
  };

  const merge = (extra) => {
    if (!extra) return;
    if (!base.title && extra.title) base.title = extra.title;
    if (!base.publisher && extra.publisher) base.publisher = extra.publisher;
    if (!base.release_date && extra.release_date) base.release_date = extra.release_date;
    if (!base.pages && extra.pages) base.pages = extra.pages;
    if (!base.synopsis && extra.synopsis) base.synopsis = extra.synopsis;
    if (!base.external_url && extra.external_url) base.external_url = extra.external_url;
    if (!base.source && extra.source) base.source = extra.source;
    if (!base.cover_url && extra.cover_url) {
      base.cover_url = extra.cover_url;
      base.cover_kind = extra.cover_kind || 'issue';
    }
    if (!base.series_year && extra.series_year) base.series_year = extra.series_year;
    if (extra.credits) {
      for (const role of ['writer', 'artist', 'colorist', 'cover_artist']) {
        if (!base.credits[role].length && extra.credits[role]?.length) base.credits[role] = extra.credits[role];
      }
    }
    if (!base.characters.length && extra.characters?.length) base.characters = extra.characters;
  };

  // 1) Fontes com capa exata de edição avulsa (quando configuradas em Ajustes).
  if (metronAuth) {
    merge(await fetchMetronIssue(series, num, { seriesYear, metronAuth, fetchImpl }).catch(() => null));
  }
  if (comicVineKey && (!base.cover_url || !base.synopsis)) {
    merge(await fetchComicVineIssue(series, num, { seriesYear, comicVineKey, fetchImpl }).catch(() => null));
  }

  // 2) Metadados abertos (Marvel/DC MediaWiki CC-BY-SA) quando ainda faltam detalhes.
  if (!base.title || !base.credits.writer.length || !base.external_url) {
    const pubNorm = foldText(publisher || base.publisher || '');
    const hosts = pubNorm.includes('marvel')
      ? ['marvel.fandom.com']
      : (pubNorm.includes('dc') || pubNorm.includes('vertigo'))
        ? ['dc.fandom.com']
        : ['marvel.fandom.com', 'dc.fandom.com'];
    const wikiBatches = await Promise.all(
      hosts.map((h) => fetchWikiIssues(h, series, num, { seriesYear, fetchImpl }).catch(() => [])),
    );
    const bestWiki = wikiBatches.flat().sort((a, b) => b.score - a.score)[0] || null;
    merge(bestWiki);
  }

  // 3) Se já veio ID do GCD e ainda faltam créditos/sinopse, aproveita overview (sem gastar cota à toa se já temos dados).
  if (gcdSeriesId && (!base.title || !base.credits.writer.length)) {
    const ov = await fetchGcdSeriesOverview(gcdSeriesId, { maxPages: 2, fetchImpl }).catch(() => null);
    const hit = ov?.issues?.find((i) => (gcdIssueId && i.gcd_issue_id === Number(gcdIssueId)) || i.number === num);
    if (hit) {
      merge({
        title: hit.title,
        publisher: ov.publisher,
        release_date: hit.publication_date,
        pages: hit.pages,
        credits: { ...hit.credits, cover_artist: [] },
        characters: hit.characters,
        synopsis: hit.synopsis,
        source: 'gcd',
      });
    }
  }

  // 4) Capa sem chave via Apple Books (edição exata quando existe, ou encadernado da série).
  if (!base.cover_url) {
    const appleCover = await searchAppleCoverForIssue(series, num, collectedIn, { fetchImpl }).catch(() => null);
    if (appleCover?.cover_url) {
      base.cover_url = appleCover.cover_url;
      base.cover_kind = appleCover.cover_kind;
    }
  }

  return base;
}

export async function searchRemoteComicIssues(parsed, { fetchImpl = globalThis.fetch, comicVineKey = null, metronAuth = null } = {}) {
  if (!parsed?.name || !parsed?.issue) return [];
  const names = wikiBaseNames(parsed.name, parsed.year);
  const primary = names[0] || parsed.name;
  const num = parsed.issue;

  const tasks = [
    fetchWikiIssues('marvel.fandom.com', primary, num, { seriesYear: parsed.year, fetchImpl }).catch(() => []),
    fetchWikiIssues('dc.fandom.com', primary, num, { seriesYear: parsed.year, fetchImpl }).catch(() => []),
    searchAppleCoverForIssue(primary, num, null, { fetchImpl }).catch(() => null),
  ];
  if (metronAuth) tasks.push(fetchMetronIssue(primary, num, { seriesYear: parsed.year, metronAuth, fetchImpl }).catch(() => null));
  if (comicVineKey) tasks.push(fetchComicVineIssue(primary, num, { seriesYear: parsed.year, comicVineKey, fetchImpl }).catch(() => null));

  const [marvelHits, dcHits, appleHit, extra1, extra2] = await Promise.all(tasks);
  const combined = [];
  const seen = new Set();
  const push = (item) => {
    if (!item?.series_name) return;
    const key = `${foldText(item.series_name)}|${item.series_year || ''}|${item.issue_number}`;
    if (seen.has(key)) return;
    seen.add(key);
    combined.push(item);
  };

  for (const extra of [extra1, extra2]) {
    if (extra) push(extra);
  }
  for (const hit of [...marvelHits, ...dcHits].sort((a, b) => b.score - a.score).slice(0, 6)) {
    const withCover = (!hit.cover_url && appleHit?.cover_url)
      ? { ...hit, cover_url: appleHit.cover_url, cover_kind: appleHit.cover_kind }
      : hit;
    push(withCover);
  }
  if (!combined.length && appleHit?.cover_kind === 'issue') {
    push({
      series_name: primary,
      series_year: parsed.year,
      issue_number: num,
      title: appleHit.apple_title || null,
      publisher: null,
      release_date: null,
      pages: null,
      credits: { writer: [], artist: [], colorist: [], cover_artist: [] },
      characters: [],
      synopsis: null,
      cover_url: appleHit.cover_url,
      cover_kind: 'issue',
      source: 'apple',
      external_url: null,
    });
  }
  return combined.slice(0, 6);
}

export async function searchComicsCatalog(rawQuery, { fetchImpl = globalThis.fetch, includeGcd = true, comicVineKey = null, metronAuth = null } = {}) {
  const query = String(rawQuery || '').trim();
  if (!query) return { issues: [], collected: [], series: [], gcd_warning: null };

  const parsed = parseComicQuery(query);
  const aliases = resolveComicSearchNames(parsed.name || query);
  const baseTerm = parsed.name || query;
  const englishAlias = aliases.find((a) => foldText(a) !== foldText(baseTerm)) || null;
  const gcdQuery = englishAlias
    ? `${englishAlias}${parsed.year ? ` ${parsed.year}` : ''}`
    : (parsed.issue ? `${baseTerm}${parsed.year ? ` ${parsed.year}` : ''}` : query);

  const [apple, appleAlias, ol, gcd, remoteIssues] = await Promise.allSettled([
    searchAppleComics(baseTerm),
    englishAlias ? searchAppleComics(englishAlias) : Promise.resolve([]),
    searchComicsOpenLibrary(englishAlias || baseTerm),
    includeGcd ? searchGcdSeries(gcdQuery, { fetchImpl }) : Promise.resolve([]),
    parsed.issue ? searchRemoteComicIssues(parsed, { fetchImpl, comicVineKey, metronAuth }) : Promise.resolve([]),
  ]);

  const appleDocs = [
    ...(apple.status === 'fulfilled' ? apple.value : []),
    ...(appleAlias.status === 'fulfilled' ? appleAlias.value : []),
  ];
  const olDocs = (ol.status === 'fulfilled' ? ol.value : []).map((d) => ({
    ...d,
    media_type: 'comic',
    comic_format: d.pages && d.pages > 400 ? 'omnibus' : 'tpb',
  }));
  const series = gcd.status === 'fulfilled' ? gcd.value : [];
  const issues = remoteIssues.status === 'fulfilled' ? remoteIssues.value : [];
  const gcdWarning = gcd.status === 'rejected' && gcd.reason?.status === 503 ? gcd.reason.message : null;

  const collected = [];
  for (const doc of [...appleDocs, ...olDocs]) {
    if (collected.some((c) => sameTitle(c.title, doc.title) && authorsMatch(c.authors, doc.authors))) continue;
    collected.push(doc);
  }
  return { issues, collected: collected.slice(0, 16), series, gcd_warning: gcdWarning };
}
