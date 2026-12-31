// Domínio de quadrinhos: busca, importação do GCD, estante de HQs, guias de leitura e estatísticas.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { COVERS_DIR, db, transaction } from '../db.js';
import * as catalog from '../comics-catalog.js';
import { COMIC_GLOSSARY, PRESET_GUIDES, parseCblReadingList, parseReadingOrderText } from '../comic-guides.js';
import * as rec from '../recommend.js';
import { authorsMatch, foldText, sameTitle } from '../text.js';
import { USER_AGENT } from '../version.js';
import {
  BOOK_LOGS_CTE,
  HttpError,
  asCharacters,
  asDate,
  asInt,
  clampText,
  getBookRow,
  getBookRowsMap,
  maxBookYear,
  maybePruneExpiredApiCache,
  normalizeOwnedFormats,
  parseJsonSafe,
  presentBook,
  requireBook,
  today,
} from './shared.js';
import { presentDocs } from './books.js';
import { createLog } from './diary.js';
import { comicModeEnabled, comicVineApiKey, metronCredentials } from './settings.js';

const ALLOWED_ISSUE_COVER_HOST = /^(?:is\d+-ssl\.mzstatic\.com|covers\.openlibrary\.org|static\.metron\.cloud|comicvine\.gamespot\.com|upload\.wikimedia\.org)$/i;
const MAX_ISSUE_COVER_BYTES = 8 * 1024 * 1024;

function sniffCoverExt(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

export function issueCoverFile(source, buf) {
  const ext = sniffCoverExt(buf);
  return ext ? `ci-${createHash('sha256').update(source).digest('hex').slice(0, 16)}.${ext}` : null;
}

export function comicIssueId(seriesName, seriesYear, issueNumber) {
  const hash = createHash('sha256')
    .update(`${foldText(seriesName)}|${seriesYear || ''}|${issueNumber.toLowerCase()}`)
    .digest('hex')
    .slice(0, 12);
  return `ci_${hash}`;
}

async function cacheIssueCover(rawUrl, { fetchImpl = globalThis.fetch } = {}) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  let parsed;
  try { parsed = new URL(rawUrl); } catch { return null; }
  if (parsed.protocol !== 'https:' || !ALLOWED_ISSUE_COVER_HOST.test(parsed.hostname)) return null;

  const hash = createHash('sha256').update(rawUrl).digest('hex').slice(0, 16);
  for (const ext of ['jpg', 'png', 'webp']) {
    const file = `ci-${hash}.${ext}`;
    if (existsSync(join(COVERS_DIR, file))) return file;
  }

  try {
    const res = await fetchImpl(rawUrl, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return null;
    if (res.url) {
      try {
        const finalUrl = new URL(res.url);
        if (finalUrl.protocol !== 'https:' || !ALLOWED_ISSUE_COVER_HOST.test(finalUrl.hostname)) return null;
      } catch { return null; }
    }
    const contentLength = Number(res.headers?.get?.('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_ISSUE_COVER_BYTES) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1000 || buf.length > MAX_ISSUE_COVER_BYTES) return null;
    const file = issueCoverFile(rawUrl, buf);
    if (!file) return null;
    const target = join(COVERS_DIR, file);
    const tmp = `${target}.${randomUUID()}.tmp`;
    writeFileSync(tmp, buf);
    renameSync(tmp, target);
    return file;
  } catch {
    return null;
  }
}

const COMIC_FORMAT_LABELS = {
  issue: 'Edição avulsa',
  tpb: 'Encadernado',
  hardcover: 'Capa dura',
  omnibus: 'Omnibus',
  graphic_novel: 'Graphic novel',
  manga: 'Mangá',
  series: 'Série',
};

// ---- Busca e importação de quadrinhos ----

export function searchLocalComics(q) {
  if (!q?.trim()) return [];
  const like = `%${q.trim()}%`;
  return db.prepare(`${BOOK_LOGS_CTE}
    SELECT b.*, s.status, s.liked, s.current_page, s.started_on, s.owned_formats,
      lr.my_rating, ls.last_finished,
      al.id AS active_loan_id, al.borrower AS active_loan_borrower,
      al.lent_on AS active_loan_lent_on, al.notes AS active_loan_notes
    FROM books b
    LEFT JOIN shelf s ON s.book_id = b.id
    LEFT JOIN log_stats ls ON ls.book_id = b.id
    LEFT JOIN latest_rating lr ON lr.book_id = b.id
    LEFT JOIN loans al ON al.book_id = b.id AND al.returned_on IS NULL
    WHERE b.media_type = 'comic'
      AND (b.title LIKE ? OR b.series_name LIKE ? OR b.authors LIKE ? OR b.characters LIKE ? OR b.publisher LIKE ?)
      AND (s.status IS NOT NULL OR s.owned_formats != '[]' OR ls.book_id IS NOT NULL OR b.source IN ('manual', 'gcd'))
    LIMIT 8`).all(like, like, like, like, like).map(presentBook);
}

export function searchGuideIssues(rawQuery) {
  const parsed = catalog.parseComicQuery(rawQuery);
  if (!parsed.issue || !parsed.name) return [];
  const needles = catalog.resolveComicSearchNames(parsed.name).map((n) => foldText(n));
  const scoreSeriesMatch = (seriesName, collectedIn, itemTitle) => {
    const sNorm = foldText(seriesName || '');
    for (const needle of needles) {
      if (sNorm === needle) return 100;
    }
    for (const needle of needles) {
      if (sNorm.startsWith(needle) || sNorm.includes(needle)) return 70;
    }
    const extra = [collectedIn, itemTitle].filter(Boolean).map((s) => foldText(s));
    for (const needle of needles) {
      if (extra.some((h) => h.includes(needle))) return 40;
    }
    return 0;
  };

  const out = [];
  const seen = new Set();

  // 1) Guias ativos do usuário.
  const rows = db.prepare(`SELECT i.*, g.title AS guide_title, g.publisher AS guide_publisher
    FROM reading_guide_items i JOIN reading_guides g ON g.id = i.guide_id
    WHERE lower(i.issue_number) = lower(?)
    ORDER BY i.guide_id, i.position`).all(parsed.issue);
  for (const r of rows) {
    const matchScore = scoreSeriesMatch(r.series_name, r.collected_in, r.title);
    if (!matchScore) continue;
    if (parsed.year && r.series_year && Math.abs(r.series_year - parsed.year) > 1) continue;
    const key = `${foldText(r.series_name)}|${r.series_year || ''}|${r.issue_number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const linked = r.book_id ? presentBook(getBookRow(r.book_id)) : null;
    out.push({
      _score: matchScore + 15,
      id: r.id,
      guide_id: r.guide_id,
      guide_title: r.guide_title,
      arc: r.arc ?? null,
      series_name: r.series_name,
      series_year: r.series_year ?? null,
      issue_number: r.issue_number,
      title: r.title ?? null,
      collected_in: r.collected_in ?? null,
      optional: !!r.optional,
      note: r.note ?? null,
      publisher: r.guide_publisher ?? null,
      read_at: r.read_at ?? null,
      rating: effectiveGuideItemRating(r, linked),
      book_id: r.book_id ?? null,
      cover: linked?.cover ?? null,
      cover_kind: linked?.cover ? 'issue' : null,
      gcd_series_id: r.gcd_series_id ?? null,
      gcd_issue_id: r.gcd_issue_id ?? null,
      source: 'guide',
    });
  }

  // 2) Guias prontos (mesmo antes de instalar).
  for (const preset of PRESET_GUIDES) {
    for (const it of preset.items) {
      if (String(it.issue_number).toLowerCase() !== String(parsed.issue).toLowerCase()) continue;
      const matchScore = scoreSeriesMatch(it.series_name, it.collected_in, it.title);
      if (!matchScore) continue;
      if (parsed.year && it.series_year && Math.abs(it.series_year - parsed.year) > 1) continue;
      const key = `${foldText(it.series_name)}|${it.series_year || ''}|${it.issue_number}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        _score: matchScore,
        preset_slug: preset.slug,
        preset_title: preset.title,
        arc: it.arc ?? null,
        series_name: it.series_name,
        series_year: it.series_year ?? null,
        issue_number: it.issue_number,
        title: it.title ?? null,
        collected_in: it.collected_in ?? null,
        optional: !!it.optional,
        note: it.note ?? null,
        publisher: preset.publisher ?? null,
        cover: null,
        cover_kind: null,
        source: 'preset',
      });
    }
  }
  return out
    .sort((a, b) => b._score - a._score || (b.series_year || 0) - (a.series_year || 0))
    .slice(0, 8)
    .map(({ _score, ...item }) => item);
}

export async function searchComics(q, { fetchImpl = globalThis.fetch, includeGcd = true } = {}) {
  if (!q?.trim()) return { issues: [], collected: [], series: [], gcd_warning: null };
  maybePruneExpiredApiCache();
  const parsed = catalog.parseComicQuery(q);
  const aliases = catalog.resolveComicSearchNames(parsed.name || q);
  const localMap = new Map();
  for (const term of [q, ...aliases]) {
    for (const b of searchLocalComics(term)) if (!localMap.has(b.id)) localMap.set(b.id, b);
  }
  const local = [...localMap.values()];
  const guideIssues = searchGuideIssues(q);

  const { issues: remoteIssues, collected: remoteCollected, series, gcd_warning } = await catalog.searchComicsCatalog(q, {
    fetchImpl,
    includeGcd,
    comicVineKey: comicVineApiKey(),
    metronAuth: metronCredentials(),
  });

  // Mescla edições remotas com as encontradas nos guias locais/presets, baixando capas válidas para o cache local.
  const issues = [...guideIssues];
  const findExisting = (item) => issues.find((x) => (
    foldText(x.series_name) === foldText(item.series_name)
    && String(x.issue_number).toLowerCase() === String(item.issue_number).toLowerCase()
    && (!x.series_year || !item.series_year || Math.abs(x.series_year - item.series_year) <= 1)
  ));

  for (const remote of remoteIssues || []) {
    const cachedFile = remote.cover_url ? await cacheIssueCover(remote.cover_url, { fetchImpl }) : null;
    const cover = cachedFile ? `/covers/file/${cachedFile}` : null;
    const existing = findExisting(remote);
    if (existing) {
      if (!existing.title && remote.title) existing.title = remote.title;
      if (!existing.publisher && remote.publisher) existing.publisher = remote.publisher;
      if (!existing.release_date && remote.release_date) existing.release_date = remote.release_date;
      if (!existing.cover && cover) {
        existing.cover = cover;
        existing.cover_kind = remote.cover_kind || 'issue';
      }
      if (!existing.external_url && remote.external_url) existing.external_url = remote.external_url;
    } else {
      issues.push({
        series_name: remote.series_name,
        series_year: remote.series_year ?? null,
        issue_number: remote.issue_number,
        title: remote.title ?? null,
        publisher: remote.publisher ?? null,
        release_date: remote.release_date ?? null,
        cover,
        cover_kind: cover ? (remote.cover_kind || 'issue') : null,
        source: remote.source ?? null,
        external_url: remote.external_url ?? null,
      });
    }
  }

  const isLocal = (doc) => local.some((b) => sameTitle(b.title, doc.title) && authorsMatch(b.authors, doc.authors));
  const presented = transaction(() => presentDocs(remoteCollected.filter((d) => !isLocal(d))));
  const seen = new Set(presented.map((b) => b.id));
  return {
    issues: issues.slice(0, 8),
    collected: [...local.filter((b) => !seen.has(b.id)), ...presented],
    series,
    ...(gcd_warning ? { gcd_warning } : {}),
  };
}

export async function getComicIssue(params, { fetchImpl = globalThis.fetch } = {}) {
  const itemId = params?.item_id ? asInt(params.item_id, { min: 1, message: 'ID de item inválido.' }) : null;
  let guideItem = null;
  if (itemId) {
    guideItem = db.prepare(`SELECT i.*, g.title AS guide_title, g.publisher AS guide_publisher
      FROM reading_guide_items i JOIN reading_guides g ON g.id = i.guide_id
      WHERE i.id = ?`).get(itemId) || null;
  }

  const seriesName = clampText(params?.series || guideItem?.series_name, 160);
  if (!seriesName) throw new HttpError(400, 'Informe o nome da série.');
  const seriesYear = params?.year ? asInt(params.year, { min: 1900, max: maxBookYear(), message: 'Ano inválido.' }) : (guideItem?.series_year ?? null);
  const issueNumber = clampText(params?.number || guideItem?.issue_number || '1', 24) || '1';
  const collectedIn = clampText(params?.collected_in || guideItem?.collected_in, 160);
  const publisher = clampText(params?.publisher || guideItem?.guide_publisher, 80);
  const gcdSeriesId = params?.gcd_series_id ? asInt(params.gcd_series_id, { min: 1 }) : (guideItem?.gcd_series_id ?? null);
  const gcdIssueId = params?.gcd_issue_id ? asInt(params.gcd_issue_id, { min: 1 }) : (guideItem?.gcd_issue_id ?? null);

  maybePruneExpiredApiCache();
  const linkedBook = guideItem?.book_id ? presentBook(getBookRow(guideItem.book_id)) : null;

  const cvKey = comicVineApiKey();
  const metronAuth = metronCredentials();
  const fetched = await catalog.fetchComicIssueDetails({
    seriesName,
    seriesYear,
    issueNumber,
    collectedIn,
    publisher,
    gcdSeriesId,
    gcdIssueId,
  }, { fetchImpl, comicVineKey: cvKey, metronAuth });

  let cover = linkedBook?.cover || null;
  let coverFile = linkedBook ? getBookRow(linkedBook.id)?.cover_file || null : null;
  let coverKind = cover ? 'issue' : null;
  if (!cover && fetched?.cover_url) {
    const cachedFile = await cacheIssueCover(fetched.cover_url, { fetchImpl });
    if (cachedFile) {
      coverFile = cachedFile;
      cover = `/covers/file/${cachedFile}`;
      coverKind = fetched.cover_kind || 'issue';
    }
  }

  return {
    series_name: seriesName,
    series_year: seriesYear ?? fetched?.series_year ?? null,
    issue_number: issueNumber,
    title: guideItem?.title || fetched?.title || null,
    publisher: publisher || fetched?.publisher || null,
    release_date: fetched?.release_date || null,
    pages: linkedBook?.pages || fetched?.pages || null,
    credits: fetched?.credits || { writer: [], artist: [], colorist: [], cover_artist: [] },
    characters: fetched?.characters || [],
    synopsis: fetched?.synopsis || null,
    collected_in: collectedIn || null,
    note: guideItem?.note || null,
    optional: guideItem ? !!guideItem.optional : false,
    arc: guideItem?.arc || null,
    guide_id: guideItem?.guide_id ?? null,
    guide_title: guideItem?.guide_title ?? null,
    guide_item_id: guideItem?.id ?? null,
    read_at: guideItem?.read_at ?? null,
    rating: guideItem ? effectiveGuideItemRating(guideItem, linkedBook) : null,
    book_id: guideItem?.book_id ?? null,
    book: linkedBook,
    cover,
    cover_file: coverFile,
    cover_kind: coverKind,
    source: fetched?.source || null,
    external_url: fetched?.external_url || null,
    has_single_issue_cover_source: !!(cvKey || metronAuth),
  };
}

export async function importComicIssue(body, { fetchImpl = globalThis.fetch } = {}) {
  const seriesName = clampText(body?.series_name, 160);
  if (!seriesName) throw new HttpError(400, 'Informe o nome da série.');
  const seriesYear = body?.series_year ? asInt(body.series_year, { min: 1900, max: maxBookYear(), message: 'Ano inválido.' }) : null;
  const issueNumber = clampText(body?.issue_number ?? '1', 24) || '1';
  const guideItemId = body?.guide_item_id ? asInt(body.guide_item_id, { min: 1, message: 'Item de guia inválido.' }) : null;

  const details = await getComicIssue({
    series: seriesName,
    year: seriesYear,
    number: issueNumber,
    collected_in: body?.collected_in,
    publisher: body?.publisher,
    item_id: guideItemId,
  }, { fetchImpl });

  const status = ['want', 'reading', 'read', 'dropped', null].includes(body?.status)
    ? body.status
    : (details.read_at ? 'read' : 'want');

  if (details.book_id) {
    const existingLinked = getBookRow(details.book_id);
    if (existingLinked) return presentBook(existingLinked);
  }

  const id = comicIssueId(seriesName, details.series_year, issueNumber);
  const existing = getBookRow(id);
  if (existing) {
    if (guideItemId) {
      db.prepare('UPDATE reading_guide_items SET book_id = ? WHERE id = ?').run(id, guideItemId);
    }
    return presentBook(existing);
  }

  const title = `${seriesName}${details.series_year ? ` (${details.series_year})` : ''} #${issueNumber}${details.title ? `: ${details.title}` : ''}`.slice(0, 300);
  const credits = details.credits || {};
  const authors = [...new Set([...(credits.writer || []), ...(credits.artist || [])])].slice(0, 6);
  const yearMatch = String(details.release_date || '').match(/\b(19\d{2}|20\d{2})\b/);
  const year = yearMatch ? Number(yearMatch[1]) : details.series_year;

  return transaction(() => {
    db.prepare(`INSERT INTO books (
        id, title, title_is_pt, authors, year, pages, cover_file, description, subjects,
        media_type, comic_format, publisher, series_name, series_year,
        issue_number, issues_count, collects, credits_json, characters, source
      ) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, 'comic', 'issue', ?, ?, ?, ?, 1, ?, ?, ?, 'manual')`)
      .run(
        id,
        title,
        JSON.stringify(authors),
        year,
        details.pages,
        details.cover_file || null,
        details.synopsis,
        JSON.stringify(['Quadrinhos']),
        details.publisher,
        seriesName,
        details.series_year,
        issueNumber,
        details.collected_in,
        JSON.stringify({
          ...(credits.writer?.length ? { writer: credits.writer } : {}),
          ...(credits.artist?.length ? { artist: credits.artist } : {}),
          ...(credits.colorist?.length ? { colorist: credits.colorist } : {}),
        }),
        JSON.stringify(details.characters || []),
      );
    if (status !== null) {
      db.prepare('INSERT INTO shelf (book_id, status, started_on) VALUES (?, ?, ?) ON CONFLICT(book_id) DO NOTHING')
        .run(id, status, status === 'reading' ? today() : null);
    }
    if (guideItemId) {
      db.prepare('UPDATE reading_guide_items SET book_id = ? WHERE id = ?').run(id, guideItemId);
    }
    if (details.read_at && status === 'read') {
      const hasLog = !!db.prepare('SELECT 1 FROM logs WHERE book_id = ? LIMIT 1').get(id);
      if (!hasLog) {
        createLog(id, { finished_on: details.read_at, rating: details.rating ?? null });
      }
    }
    return presentBook(getBookRow(id));
  });
}

export async function getGcdSeries(seriesId, { fetchImpl = globalThis.fetch } = {}) {
  const id = Number(seriesId);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'ID de série inválido.');
  maybePruneExpiredApiCache();
  const data = await catalog.fetchGcdSeriesOverview(id, { fetchImpl });
  if (!data) throw new HttpError(404, 'Não encontrei essa série no Grand Comics Database.');
  return data;
}

export async function importFromGcd(body, { fetchImpl = globalThis.fetch } = {}) {
  const seriesId = asInt(body?.gcd_series_id, { min: 1, message: 'Série do GCD inválida.' });
  if (!seriesId) throw new HttpError(400, 'Informe a série do GCD.');
  const mode = body?.mode === 'guide' ? 'guide' : 'book';
  const overview = await getGcdSeries(seriesId, { fetchImpl });

  if (mode === 'guide') {
    if (!overview.issues.length) throw new HttpError(400, 'Esta série não possui edições listadas para criar um guia.');
    const items = overview.issues.map((issue, idx) => ({
      position: idx,
      arc: overview.name,
      arc_order: 0,
      series_name: overview.name,
      series_year: overview.year_began,
      issue_number: issue.number,
      title: issue.title,
      collected_in: null,
      optional: false,
      note: issue.credits.writer.length ? `Roteiro: ${issue.credits.writer.join(', ')}` : null,
      gcd_series_id: overview.gcd_series_id,
      gcd_issue_id: issue.gcd_issue_id,
    }));
    return createReadingGuide({
      title: clampText(body.title, 140) || `${overview.name}${overview.year_began ? ` (${overview.year_began})` : ''}`,
      subtitle: [overview.publisher, overview.year_began ? `${overview.year_began}${overview.year_ended && overview.year_ended !== overview.year_began ? `–${overview.year_ended}` : ''}` : null].filter(Boolean).join(' · ') || null,
      description: clampText(body.description, 1000) || null,
      publisher: overview.publisher,
      creator: overview.credits.writer.slice(0, 3).join(', ') || null,
      characters: overview.characters,
      source: 'gcd',
      items,
    });
  }

  // Cria ou reaproveita uma HQ (série inteira ou edição específica) na tabela books.
  const issueId = body?.gcd_issue_id ? asInt(body.gcd_issue_id, { min: 1, message: 'Edição inválida.' }) : null;
  const singleIssue = issueId ? overview.issues.find((i) => i.gcd_issue_id === issueId) : null;
  if (issueId && !singleIssue) {
    throw new HttpError(404, 'Esta edição não foi encontrada entre as edições carregadas desta série no GCD.');
  }
  const id = singleIssue ? `gcd_i_${singleIssue.gcd_issue_id}` : `gcd_s_${overview.gcd_series_id}`;
  const existing = getBookRow(id);
  if (existing) return presentBook(existing);

  const title = singleIssue
    ? `${overview.name} #${singleIssue.number}${singleIssue.title ? `: ${singleIssue.title}` : ''}`.slice(0, 300)
    : `${overview.name}${overview.year_began ? ` (${overview.year_began})` : ''}`.slice(0, 300);
  const credits = singleIssue ? singleIssue.credits : overview.credits;
  const authors = [...new Set([...(credits.writer || []), ...(credits.artist || [])])].slice(0, 6);
  const pages = singleIssue
    ? singleIssue.pages
    : (overview.issues.reduce((sum, i) => sum + (i.pages || 0), 0) || null);
  const year = singleIssue?.year || overview.year_began || null;
  const characters = singleIssue ? singleIssue.characters : overview.characters;
  const description = singleIssue?.synopsis || null;
  const issueNumber = singleIssue
    ? singleIssue.number
    : (overview.total_issues > 1 ? `#1–${overview.total_issues}` : '1');
  const status = ['want', 'reading', 'read', 'dropped', null].includes(body?.status) ? body.status : 'want';

  return transaction(() => {
    db.prepare(`INSERT INTO books (
        id, title, title_is_pt, authors, year, pages, description, subjects,
        media_type, comic_format, publisher, series_name, series_year,
        issue_number, issues_count, credits_json, characters,
        gcd_series_id, gcd_issue_id, source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'comic', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'gcd')`)
      .run(
        id,
        title,
        overview.language === 'pt' ? 1 : 0,
        JSON.stringify(authors),
        year,
        pages,
        description,
        JSON.stringify(['Quadrinhos']),
        singleIssue ? 'issue' : overview.comic_format,
        overview.publisher,
        overview.name,
        overview.year_began,
        issueNumber,
        singleIssue ? 1 : overview.total_issues,
        JSON.stringify(credits),
        JSON.stringify(characters),
        overview.gcd_series_id,
        singleIssue?.gcd_issue_id ?? null,
      );
    if (status !== null) {
      db.prepare('INSERT INTO shelf (book_id, status, started_on) VALUES (?, ?, ?) ON CONFLICT(book_id) DO NOTHING')
        .run(id, status, status === 'reading' ? today() : null);
    }
    return presentBook(getBookRow(id));
  });
}

// ---- Estante de quadrinhos ----

function effectiveGuideItemRating(item, linkedBook = null) {
  if (item.rating !== null && item.rating !== undefined) return item.rating;
  if (linkedBook?.comic_format === 'issue' && linkedBook.rating != null) return linkedBook.rating;
  return null;
}

function guideAverageRating(sum, count) {
  if (!count) return { rating: null, exact: null };
  const exact = sum / count;
  // Arredonda para 1 casa decimal na escala de 5 estrelas (passo de 0,2 na escala 1–10).
  const rating = Math.round((exact / 2) * 10) / 5;
  return { rating, exact };
}

function pickArcCover(titleHint, itemRows, presentedBooks) {
  const coverOf = (it) => (it.book_id ? (presentedBooks.get(it.book_id)?.cover || null) : null);
  const cleanTitle = String(titleHint || '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/^(?:saga|guia|ordem de leitura|fase)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  const needles = cleanTitle
    ? catalog.resolveComicSearchNames(cleanTitle).map((n) => foldText(n)).filter((n) => n.length >= 3)
    : [];
  if (needles.length) {
    for (const it of itemRows) {
      const cover = coverOf(it);
      if (!cover) continue;
      const series = foldText(it.series_name || '');
      if (needles.some((n) => series === n || series.includes(n) || n.includes(series))) return cover;
    }
  }
  for (const it of itemRows) {
    const cover = coverOf(it);
    if (cover) return cover;
  }
  return null;
}

function pickGuideCover(guideRow, itemRows, presentedBooks) {
  const coverOf = (it) => (it.book_id ? (presentedBooks.get(it.book_id)?.cover || null) : null);
  const maxArcOrder = itemRows.reduce((max, it) => Math.max(max, it.arc_order ?? 0), 0);
  const byTitle = pickArcCover(guideRow.title, itemRows, presentedBooks);
  if (byTitle) return byTitle;
  for (const it of itemRows) {
    if ((it.arc_order ?? 0) !== maxArcOrder) continue;
    const cover = coverOf(it);
    if (cover) return cover;
  }
  for (const it of itemRows) {
    const cover = coverOf(it);
    if (cover) return cover;
  }
  return null;
}

function analyzeGuide(guideRow, itemRows, presentedBooks) {
  let total = 0;
  let read = 0;
  let coreTotal = 0;
  let coreRead = 0;
  let coreFinishedOn = null;
  let anyFinishedOn = null;
  let ratingSum = 0;
  let ratedCount = 0;
  let nextItem = null;
  let nextCoreItem = null;
  const arcMap = new Map();

  for (const item of itemRows) {
    total++;
    const isRead = !!item.read_at;
    const isOpt = !!item.optional;
    const linked = item.book_id ? presentedBooks.get(item.book_id) : null;
    const effRating = isRead ? effectiveGuideItemRating(item, linked) : null;

    if (isRead) {
      read++;
      if (!anyFinishedOn || item.read_at > anyFinishedOn) anyFinishedOn = item.read_at;
      if (effRating != null) {
        ratingSum += effRating;
        ratedCount++;
      }
    }
    if (!isOpt) {
      coreTotal++;
      if (isRead) {
        coreRead++;
        if (!coreFinishedOn || item.read_at > coreFinishedOn) coreFinishedOn = item.read_at;
      }
    }
    if (!isRead && !nextItem) nextItem = item;
    if (!isRead && !isOpt && !nextCoreItem) nextCoreItem = item;

    const rawArc = item.arc ? String(item.arc).trim() : '';
    const arcName = rawArc || 'Leitura principal';
    let arcEntry = arcMap.get(arcName);
    if (!arcEntry) {
      arcEntry = {
        name: arcName,
        named: !!rawArc,
        order: item.arc_order ?? 0,
        total: 0,
        read: 0,
        core_total: 0,
        core_read: 0,
        _coreFinishedOn: null,
        _anyFinishedOn: null,
        _ratingSum: 0,
        _ratedCount: 0,
        _items: [],
      };
      arcMap.set(arcName, arcEntry);
    }
    arcEntry.total++;
    arcEntry._items.push(item);
    if (isRead) {
      arcEntry.read++;
      if (!arcEntry._anyFinishedOn || item.read_at > arcEntry._anyFinishedOn) arcEntry._anyFinishedOn = item.read_at;
      if (effRating != null) {
        arcEntry._ratingSum += effRating;
        arcEntry._ratedCount++;
      }
    }
    if (!isOpt) {
      arcEntry.core_total++;
      if (isRead) {
        arcEntry.core_read++;
        if (!arcEntry._coreFinishedOn || item.read_at > arcEntry._coreFinishedOn) arcEntry._coreFinishedOn = item.read_at;
      }
    }
  }

  const completed = total > 0 && ((coreTotal > 0 && coreRead === coreTotal) || (coreTotal === 0 && read === total));
  const finishedOn = completed ? (coreTotal > 0 ? coreFinishedOn : anyFinishedOn) : null;
  const avg = guideAverageRating(ratingSum, ratedCount);

  const arcs = [...arcMap.values()]
    .sort((a, b) => a.order - b.order)
    .map((a) => {
      const arcCompleted = a.total > 0 && ((a.core_total > 0 && a.core_read === a.core_total) || (a.core_total === 0 && a.read === a.total));
      const arcFinishedOn = arcCompleted ? (a.core_total > 0 ? a._coreFinishedOn : a._anyFinishedOn) : null;
      const arcAvg = guideAverageRating(a._ratingSum, a._ratedCount);
      return {
        name: a.name,
        named: a.named,
        order: a.order,
        total: a.total,
        read: a.read,
        core_total: a.core_total,
        core_read: a.core_read,
        completed: arcCompleted,
        finished_on: arcFinishedOn,
        rating: arcAvg.rating,
        rating_exact: arcAvg.exact,
        rated_count: a._ratedCount,
        _items: a._items,
      };
    });

  return {
    total,
    read,
    coreTotal,
    coreRead,
    completed,
    finishedOn,
    rating: avg.rating,
    ratingExact: avg.exact,
    ratedCount,
    next: nextCoreItem || nextItem,
    arcs,
  };
}

function loadPresentedBooksMap(itemRows) {
  const linkedIds = itemRows.map((it) => it.book_id).filter(Boolean);
  const rawById = getBookRowsMap(linkedIds);
  const presented = new Map();
  for (const [id, row] of rawById) presented.set(id, presentBook(row));
  return presented;
}

export function completedGuideSummaries({ year = null } = {}) {
  const guides = db.prepare('SELECT * FROM reading_guides ORDER BY id DESC').all();
  if (!guides.length) return [];
  const allItems = db.prepare('SELECT * FROM reading_guide_items ORDER BY guide_id, position, id').all();
  const byGuide = new Map();
  for (const item of allItems) {
    let arr = byGuide.get(item.guide_id);
    if (!arr) { arr = []; byGuide.set(item.guide_id, arr); }
    arr.push(item);
  }
  const yearStr = year ? String(year) : null;
  const emptyBooks = new Map();
  const matched = [];
  for (const guide of guides) {
    const items = byGuide.get(guide.id) || [];
    const prelim = analyzeGuide(guide, items, emptyBooks);
    if (!prelim.completed) continue;
    if (yearStr && prelim.finishedOn?.slice(0, 4) !== yearStr) continue;
    matched.push({ guide, items });
  }
  if (!matched.length) return [];
  const presentedBooks = loadPresentedBooksMap(matched.flatMap((m) => m.items));

  const out = [];
  for (const { guide, items } of matched) {
    const info = analyzeGuide(guide, items, presentedBooks);
    const authors = guide.creator
      ? guide.creator.split(/[,;]/).map((s) => s.trim()).filter(Boolean)
      : (guide.publisher ? [guide.publisher] : []);
    out.push({
      id: `guide:${guide.id}`,
      guide_id: guide.id,
      title: guide.title,
      authors,
      cover: pickGuideCover(guide, items, presentedBooks),
      rating: info.rating,
      rating_exact: info.ratingExact,
      rated_count: info.ratedCount,
      finished_on: info.finishedOn,
      last_finished: info.finishedOn,
    });
  }
  return out;
}

// Cada arco concluído de um guia (ex.: S.H.I.E.L.D., Fantastic Four & FF, Secret Wars) entra nas estantes
// com a média das edições avaliadas daquele arco; o guia inteiro não entra como bloco único.
export function completedArcShelfEntries({
  year = null,
  q = null,
  publisher = null,
  format = null,
  character = null,
  includeInternal = false,
} = {}) {
  if (format && format !== 'all' && format !== 'arc') return [];
  const guides = db.prepare('SELECT * FROM reading_guides ORDER BY id DESC').all();
  if (!guides.length) return [];
  const allItems = db.prepare('SELECT * FROM reading_guide_items ORDER BY guide_id, position, id').all();
  const byGuide = new Map();
  for (const item of allItems) {
    let arr = byGuide.get(item.guide_id);
    if (!arr) { arr = []; byGuide.set(item.guide_id, arr); }
    arr.push(item);
  }
  const yearStr = year ? String(year) : null;
  const qNorm = q ? foldText(q.trim()) : '';
  const pubNorm = publisher ? publisher.trim().toLowerCase() : '';
  const charNorm = character ? character.trim().toLowerCase() : '';

  const emptyBooks = new Map();
  const matched = [];
  for (const guide of guides) {
    if (pubNorm && (guide.publisher || '').toLowerCase() !== pubNorm) continue;
    const items = byGuide.get(guide.id) || [];
    const prelim = analyzeGuide(guide, items, emptyBooks);
    const completedArcItems = prelim.arcs
      .filter((arc) => arc.completed && (!yearStr || arc.finished_on?.slice(0, 4) === yearStr))
      .flatMap((arc) => arc._items);
    if (!completedArcItems.length) continue;
    matched.push({ guide, items, completedArcItems });
  }
  if (!matched.length) return [];
  const presentedBooks = loadPresentedBooksMap(matched.flatMap((m) => m.completedArcItems));

  const out = [];
  for (const { guide, items } of matched) {
    const info = analyzeGuide(guide, items, presentedBooks);
    const guideCharacters = parseJsonSafe(guide.characters, []);
    const guideAuthors = guide.creator && guide.creator !== 'Vários autores'
      ? guide.creator.split(/[,;]/).map((s) => s.trim()).filter(Boolean)
      : (guide.publisher ? [guide.publisher] : []);

    info.arcs.forEach((arc, arcIndex) => {
      if (!arc.completed) return;
      if (yearStr && arc.finished_on?.slice(0, 4) !== yearStr) return;

      const title = arc.named ? arc.name : guide.title;
      const subtitle = arc.named ? guide.title : (guide.subtitle ?? null);

      let pages = 0;
      let minYear = null;
      const seenBookIds = new Set();
      const ownedSet = new Set();
      const charSet = new Set(guideCharacters);
      const authorSet = new Set();
      for (const it of arc._items) {
        if (it.series_year && (minYear === null || it.series_year < minYear)) minYear = it.series_year;
        if (!it.read_at || !it.book_id || seenBookIds.has(it.book_id)) continue;
        seenBookIds.add(it.book_id);
        const b = presentedBooks.get(it.book_id);
        if (!b) continue;
        if (b.pages > 0) pages += b.pages;
        for (const fmt of b.owned_formats || []) ownedSet.add(fmt);
        for (const ch of b.characters || []) charSet.add(ch);
        for (const a of b.authors || []) authorSet.add(a);
      }
      const characters = [...charSet];
      if (charNorm && !characters.some((c) => c.toLowerCase() === charNorm)) return;
      const authors = guideAuthors.length ? guideAuthors : [...authorSet].slice(0, 4);

      if (qNorm) {
        const haystack = foldText([title, subtitle, guide.publisher, ...authors, ...characters].filter(Boolean).join(' '));
        if (!haystack.includes(qNorm)) return;
      }

      const arcSlug = foldText(arc.name).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || String(arcIndex);
      const entry = {
        id: `guide:${guide.id}:arc:${arcIndex}:${arcSlug}`,
        guide_id: guide.id,
        guide_title: guide.title,
        arc_name: arc.name,
        ol_key: null,
        media_type: 'comic',
        comic_format: 'arc',
        title,
        original_title: null,
        subtitle,
        authors,
        publisher: guide.publisher ?? null,
        series_name: null,
        series_year: null,
        issue_number: null,
        issues_count: arc.read,
        total_issues: arc.core_total || arc.total,
        current_issue: null,
        collects: null,
        credits: null,
        characters,
        universe: null,
        gcd_series_id: null,
        gcd_issue_id: null,
        year: minYear ?? (arc.finished_on ? Number(arc.finished_on.slice(0, 4)) : null),
        pages: pages || null,
        isbn: null,
        color: null,
        cover: pickArcCover(title, arc._items, presentedBooks),
        source: 'guide',
        status: 'read',
        liked: false,
        current_page: null,
        started_on: null,
        owned_formats: ownedSet.size ? normalizeOwnedFormats([...ownedSet]) : [],
        active_loan: null,
        rating: arc.rating,
        rated_count: arc.rated_count,
        last_finished: arc.finished_on,
        genres: ['graphic'],
      };
      if (includeInternal) {
        entry.rating_exact = arc.rating_exact;
        entry._sort_at = arc.finished_on || guide.created_at || '';
      }
      out.push(entry);
    });
  }
  return out;
}

export function comicShelfList({ status, q, publisher, format, character } = {}) {
  // Edições avulsas (`issue`) ficam só no Diário e nos Guias; na estante entram encadernados/volumes e arcos concluídos.
  if (format === 'issue') return [];
  const arcOnly = format === 'arc';
  const where = [
    `b.media_type = 'comic'`,
    `COALESCE(b.comic_format, '') != 'issue'`,
    `(s.status IS NOT NULL OR s.owned_formats != '[]' OR ls.book_id IS NOT NULL OR al.id IS NOT NULL)`,
  ];
  const args = [];
  if (status === 'lent') {
    where.push('al.id IS NOT NULL');
  } else if (status === 'unassigned') {
    where.push(`s.status IS NULL AND (s.owned_formats != '[]' OR al.id IS NOT NULL)`);
  } else if (status && status !== 'all') {
    where.push('s.status = ?');
    args.push(status);
  }
  if (publisher) {
    where.push('lower(b.publisher) = lower(?)');
    args.push(publisher.trim());
  }
  if (format && format !== 'all' && format !== 'arc') {
    where.push('b.comic_format = ?');
    args.push(format);
  }
  if (q) {
    const like = `%${q.trim()}%`;
    where.push('(b.title LIKE ? OR b.authors LIKE ? OR b.series_name LIKE ? OR b.publisher LIKE ? OR b.characters LIKE ?)');
    args.push(like, like, like, like, like);
  }

  let rows = arcOnly
    ? []
    : db.prepare(`${BOOK_LOGS_CTE}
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
      ORDER BY _sort_at DESC`)
      .all(...args)
      .map((row) => ({ ...presentBook(row), genres: rec.genresOf(JSON.parse(row.subjects || '[]')), _sort_at: row._sort_at || '' }));

  if (character) {
    const needle = character.trim().toLowerCase();
    rows = rows.filter((b) => (b.characters || []).some((c) => c.toLowerCase() === needle));
  }

  const includeArcs = !status || status === 'all' || status === 'read';
  if (includeArcs && (!format || format === 'all' || format === 'arc')) {
    const completedArcs = completedArcShelfEntries({ q, publisher, format, character, includeInternal: true });
    rows = [...rows, ...completedArcs].sort((a, b) => (b._sort_at || '').localeCompare(a._sort_at || ''));
  }

  return rows.map(({ _sort_at, rating_exact, ...item }) => item);
}

// ---- Guias de leitura / Sagas ----

function summarizeGuide(guideRow, itemRows, { includeItems = false, presentedBooks = null } = {}) {
  const booksMap = presentedBooks || loadPresentedBooksMap(itemRows);
  const info = analyzeGuide(guideRow, itemRows, booksMap);

  const formatItem = (it) => {
    const linked = it.book_id ? booksMap.get(it.book_id) || null : null;
    return {
      id: it.id,
      position: it.position,
      arc: it.arc ?? null,
      arc_order: it.arc_order ?? 0,
      series_name: it.series_name,
      series_year: it.series_year ?? null,
      issue_number: it.issue_number,
      title: it.title ?? null,
      collected_in: it.collected_in ?? null,
      optional: !!it.optional,
      note: it.note ?? null,
      book_id: it.book_id ?? null,
      book: linked,
      read_at: it.read_at ?? null,
      rating: effectiveGuideItemRating(it, linked),
      gcd_series_id: it.gcd_series_id ?? null,
      gcd_issue_id: it.gcd_issue_id ?? null,
    };
  };

  const out = {
    id: guideRow.id,
    slug: guideRow.slug ?? null,
    title: guideRow.title,
    subtitle: guideRow.subtitle ?? null,
    description: guideRow.description ?? null,
    publisher: guideRow.publisher ?? null,
    creator: guideRow.creator ?? null,
    characters: parseJsonSafe(guideRow.characters, []),
    source: guideRow.source,
    created_at: guideRow.created_at,
    total: info.total,
    read: info.read,
    core_total: info.coreTotal,
    core_read: info.coreRead,
    optional_count: info.total - info.coreTotal,
    completed: info.completed,
    finished_on: info.finishedOn,
    rating: info.rating,
    rated_count: info.ratedCount,
    arcs: info.arcs.map(({ _items, rating_exact, named, ...a }) => a),
    next_item: info.next ? formatItem(info.next) : null,
  };

  if (includeItems) {
    out.items = itemRows.map((it) => formatItem(it));
  }
  return out;
}

export function listPresetGuides() {
  const installedRows = db.prepare('SELECT id, slug FROM reading_guides WHERE slug IS NOT NULL').all();
  const bySlug = new Map(installedRows.map((r) => [r.slug, r.id]));
  return {
    presets: PRESET_GUIDES.map((p) => {
      const arcs = [...new Set(p.items.map((i) => i.arc).filter(Boolean))];
      const coreTotal = p.items.filter((i) => !i.optional).length;
      return {
        slug: p.slug,
        title: p.title,
        subtitle: p.subtitle,
        description: p.description,
        publisher: p.publisher,
        creator: p.creator,
        characters: p.characters,
        total: p.items.length,
        core_total: coreTotal,
        optional_count: p.items.length - coreTotal,
        arcs,
        installed_guide_id: bySlug.get(p.slug) ?? null,
      };
    }),
    glossary: COMIC_GLOSSARY,
  };
}

export function getPresetGuide(slug) {
  const preset = PRESET_GUIDES.find((p) => p.slug === slug);
  if (!preset) throw new HttpError(404, 'Guia pronto não encontrado.');
  const installed = db.prepare('SELECT id FROM reading_guides WHERE slug = ?').get(slug);
  const arcMap = new Map();
  const items = preset.items.map((it, position) => {
    const arcName = it.arc || 'Leitura principal';
    let entry = arcMap.get(arcName);
    if (!entry) {
      entry = { name: arcName, order: it.arc_order ?? 0, total: 0, core_total: 0 };
      arcMap.set(arcName, entry);
    }
    entry.total++;
    if (!it.optional) entry.core_total++;
    return {
      position,
      arc: it.arc ?? null,
      arc_order: it.arc_order ?? 0,
      series_name: it.series_name,
      series_year: it.series_year ?? null,
      issue_number: it.issue_number,
      title: it.title ?? null,
      collected_in: it.collected_in ?? null,
      optional: !!it.optional,
      note: it.note ?? null,
    };
  });
  const coreTotal = items.filter((i) => !i.optional).length;
  return {
    slug: preset.slug,
    title: preset.title,
    subtitle: preset.subtitle,
    description: preset.description,
    publisher: preset.publisher,
    creator: preset.creator,
    characters: preset.characters || [],
    total: items.length,
    core_total: coreTotal,
    optional_count: items.length - coreTotal,
    arcs: [...arcMap.values()].sort((a, b) => a.order - b.order),
    items,
    installed_guide_id: installed?.id ?? null,
  };
}

export function listReadingGuides() {
  const guides = db.prepare('SELECT * FROM reading_guides ORDER BY id DESC').all();
  if (!guides.length) return [];
  const allItems = db.prepare('SELECT * FROM reading_guide_items ORDER BY guide_id, position, id').all();
  const presentedBooks = loadPresentedBooksMap(allItems);
  const byGuide = new Map();
  for (const item of allItems) {
    let arr = byGuide.get(item.guide_id);
    if (!arr) { arr = []; byGuide.set(item.guide_id, arr); }
    arr.push(item);
  }
  return guides.map((g) => summarizeGuide(g, byGuide.get(g.id) || [], { presentedBooks }));
}

export function getReadingGuide(id) {
  const guide = db.prepare('SELECT * FROM reading_guides WHERE id = ?').get(id);
  if (!guide) throw new HttpError(404, 'Guia de leitura não encontrado.');
  const items = db.prepare('SELECT * FROM reading_guide_items WHERE guide_id = ? ORDER BY position, id').all(id);
  return summarizeGuide(guide, items, { includeItems: true });
}

function normalizeGuideItems(rawItems) {
  const out = [];
  for (const raw of rawItems || []) {
    if (!raw || typeof raw !== 'object') continue;
    const series = clampText(raw.series_name, 160);
    const num = clampText(raw.issue_number ?? '1', 24) || '1';
    if (!series) continue;
    const seriesYear = asInt(raw.series_year, { min: 1900, max: maxBookYear(), message: 'Ano da série inválido.' });
    const arcOrder = asInt(raw.arc_order, { min: 0, message: 'Ordem do arco inválida.' }) ?? 0;
    const bookId = raw.book_id ? String(raw.book_id) : null;
    if (bookId) requireBook(bookId);
    let rating = null;
    if (raw.rating !== undefined && raw.rating !== null && raw.rating !== '') {
      const r = Number(raw.rating);
      if (!Number.isInteger(r) || r < 1 || r > 10) throw new HttpError(400, 'Nota inválida.');
      rating = r;
    }
    out.push({
      arc: clampText(raw.arc, 120),
      arc_order: arcOrder,
      series_name: series,
      series_year: seriesYear,
      issue_number: num,
      title: clampText(raw.title, 200),
      collected_in: clampText(raw.collected_in, 160),
      optional: raw.optional ? 1 : 0,
      note: clampText(raw.note, 240),
      book_id: bookId,
      read_at: raw.read_at ? asDate(raw.read_at) : null,
      rating,
      gcd_series_id: asInt(raw.gcd_series_id, { min: 1, message: 'ID GCD inválido.' }),
      gcd_issue_id: asInt(raw.gcd_issue_id, { min: 1, message: 'ID de edição GCD inválido.' }),
    });
    if (out.length >= 600) break;
  }
  return out;
}

export function installPresetGuide(slug) {
  const preset = PRESET_GUIDES.find((p) => p.slug === slug);
  if (!preset) throw new HttpError(404, 'Guia pronto não encontrado.');
  const existing = db.prepare('SELECT id FROM reading_guides WHERE slug = ?').get(slug);
  if (existing) return getReadingGuide(existing.id);

  return transaction(() => {
    const { lastInsertRowid } = db.prepare(`INSERT INTO reading_guides
        (slug, title, subtitle, description, publisher, creator, characters, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'preset')`)
      .run(
        preset.slug,
        preset.title,
        preset.subtitle,
        preset.description,
        preset.publisher,
        preset.creator,
        JSON.stringify(preset.characters || []),
      );
    const guideId = Number(lastInsertRowid);
    const stmt = db.prepare(`INSERT INTO reading_guide_items
      (guide_id, position, arc, arc_order, series_name, series_year, issue_number, title, collected_in, optional, note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    preset.items.forEach((it, idx) => {
      stmt.run(
        guideId,
        idx,
        it.arc ?? null,
        it.arc_order ?? 0,
        it.series_name,
        it.series_year ?? null,
        it.issue_number,
        it.title ?? null,
        it.collected_in ?? null,
        it.optional ? 1 : 0,
        it.note ?? null,
      );
    });
    return getReadingGuide(guideId);
  });
}

export function createReadingGuide(body) {
  let parsedTitle = null;
  let parsedItems = [];
  let truncated = false;
  let source = ['manual', 'preset', 'cbl', 'gcd'].includes(body?.source) ? body.source : 'manual';

  if (typeof body?.cbl_xml === 'string' && body.cbl_xml.trim()) {
    const cbl = parseCblReadingList(body.cbl_xml);
    if (!cbl.items.length) throw new HttpError(400, 'Nenhuma edição encontrada neste arquivo .cbl.');
    parsedTitle = cbl.title;
    parsedItems = cbl.items;
    truncated = !!cbl.truncated;
    source = 'cbl';
  } else if (typeof body?.raw_text === 'string' && body.raw_text.trim()) {
    const res = parseReadingOrderText(body.raw_text);
    if (!res.items.length) throw new HttpError(400, 'Não reconheci nenhuma edição no texto enviado.');
    parsedItems = res.items;
    truncated = !!res.truncated;
  } else if (Array.isArray(body?.items)) {
    parsedItems = body.items;
    truncated = body.items.length > 600;
  }

  const title = clampText(body?.title || parsedTitle, 140);
  if (!title) throw new HttpError(400, 'Dê um nome ao guia de leitura.');
  const subtitle = clampText(body?.subtitle, 160);
  const description = clampText(body?.description, 1000);
  const publisher = clampText(body?.publisher, 80);
  const creator = clampText(body?.creator, 140);
  const characters = asCharacters(body?.characters);
  const items = normalizeGuideItems(parsedItems);

  return transaction(() => {
    const { lastInsertRowid } = db.prepare(`INSERT INTO reading_guides
        (title, subtitle, description, publisher, creator, characters, source)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(title, subtitle, description, publisher, creator, JSON.stringify(characters), source);
    const guideId = Number(lastInsertRowid);
    const stmt = db.prepare(`INSERT INTO reading_guide_items
      (guide_id, position, arc, arc_order, series_name, series_year, issue_number, title, collected_in, optional, note, book_id, read_at, rating, gcd_series_id, gcd_issue_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    items.forEach((it, idx) => {
      stmt.run(
        guideId, idx, it.arc, it.arc_order, it.series_name, it.series_year, it.issue_number,
        it.title, it.collected_in, it.optional, it.note, it.book_id, it.read_at, it.rating,
        it.gcd_series_id, it.gcd_issue_id,
      );
    });
    const created = getReadingGuide(guideId);
    return truncated ? { ...created, truncated: true } : created;
  });
}

export function updateReadingGuide(id, body) {
  getReadingGuide(id);
  return transaction(() => {
    if (body.title !== undefined) {
      const title = clampText(body.title, 140);
      if (!title) throw new HttpError(400, 'Dê um nome ao guia de leitura.');
      db.prepare('UPDATE reading_guides SET title = ? WHERE id = ?').run(title, id);
    }
    if (body.subtitle !== undefined) db.prepare('UPDATE reading_guides SET subtitle = ? WHERE id = ?').run(clampText(body.subtitle, 160), id);
    if (body.description !== undefined) db.prepare('UPDATE reading_guides SET description = ? WHERE id = ?').run(clampText(body.description, 1000), id);
    if (body.publisher !== undefined) db.prepare('UPDATE reading_guides SET publisher = ? WHERE id = ?').run(clampText(body.publisher, 80), id);
    if (body.creator !== undefined) db.prepare('UPDATE reading_guides SET creator = ? WHERE id = ?').run(clampText(body.creator, 140), id);
    if (body.characters !== undefined) db.prepare('UPDATE reading_guides SET characters = ? WHERE id = ?').run(JSON.stringify(asCharacters(body.characters)), id);

    const toAppend = [];
    let truncated = false;
    if (typeof body.append_text === 'string' && body.append_text.trim()) {
      const parsed = parseReadingOrderText(body.append_text);
      toAppend.push(...parsed.items);
      if (parsed.truncated) truncated = true;
    }
    if (Array.isArray(body.append_items) && body.append_items.length) {
      toAppend.push(...body.append_items);
      if (body.append_items.length > 600) truncated = true;
    }
    if (toAppend.length) {
      const normalized = normalizeGuideItems(toAppend);
      const maxRow = db.prepare('SELECT COALESCE(MAX(position), -1) AS pos, COALESCE(MAX(arc_order), 0) AS ao FROM reading_guide_items WHERE guide_id = ?').get(id);
      let nextPos = maxRow.pos + 1;
      const baseArcOrder = maxRow.ao + (maxRow.pos >= 0 ? 1 : 0);
      const stmt = db.prepare(`INSERT INTO reading_guide_items
        (guide_id, position, arc, arc_order, series_name, series_year, issue_number, title, collected_in, optional, note, book_id, read_at, rating, gcd_series_id, gcd_issue_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const it of normalized) {
        stmt.run(
          id, nextPos++, it.arc, baseArcOrder + it.arc_order, it.series_name, it.series_year, it.issue_number,
          it.title, it.collected_in, it.optional, it.note, it.book_id, it.read_at, it.rating,
          it.gcd_series_id, it.gcd_issue_id,
        );
      }
    }
    if (Array.isArray(body.order)) {
      const stmt = db.prepare('UPDATE reading_guide_items SET position = ? WHERE guide_id = ? AND id = ?');
      body.order.forEach((itemId, idx) => stmt.run(idx, id, Number(itemId)));
    }
    const updated = getReadingGuide(id);
    return truncated ? { ...updated, truncated: true } : updated;
  });
}

export function deleteReadingGuide(id) {
  db.prepare('DELETE FROM reading_guides WHERE id = ?').run(id);
}

function syncLinkedIssueRead(bookId, prevReadAt, nextReadAt, rating = null) {
  if (!bookId || prevReadAt === nextReadAt) return;
  const book = getBookRow(bookId);
  if (!book || book.media_type !== 'comic' || book.comic_format !== 'issue') return;

  if (nextReadAt) {
    if (prevReadAt) {
      const otherPrev = db.prepare('SELECT 1 FROM reading_guide_items WHERE book_id = ? AND read_at = ? LIMIT 1').get(bookId, prevReadAt);
      if (!otherPrev) {
        const res = db.prepare('UPDATE logs SET finished_on = ? WHERE book_id = ? AND finished_on = ?').run(nextReadAt, bookId, prevReadAt);
        if (res.changes) return;
      }
    }
    const existing = db.prepare('SELECT 1 FROM logs WHERE book_id = ? AND finished_on = ? LIMIT 1').get(bookId, nextReadAt);
    if (!existing) {
      createLog(bookId, { finished_on: nextReadAt, rating: rating ?? null });
    }
    return;
  }

  if (prevReadAt) {
    const otherPrev = db.prepare('SELECT 1 FROM reading_guide_items WHERE book_id = ? AND read_at = ? LIMIT 1').get(bookId, prevReadAt);
    if (otherPrev) return;
    const res = db.prepare('DELETE FROM logs WHERE book_id = ? AND finished_on = ?').run(bookId, prevReadAt);
    if (res.changes) {
      const left = db.prepare('SELECT COUNT(*) AS n FROM logs WHERE book_id = ?').get(bookId).n;
      if (!left) db.prepare(`UPDATE shelf SET status = NULL WHERE book_id = ? AND status = 'read'`).run(bookId);
    }
  }
}

function syncLinkedIssueRating(bookId, rating) {
  if (!bookId) return;
  const book = getBookRow(bookId);
  if (!book || book.media_type !== 'comic' || book.comic_format !== 'issue') return;
  db.prepare('UPDATE reading_guide_items SET rating = ? WHERE book_id = ?').run(rating, bookId);
  if (rating === null) {
    // Limpar a nota pelo guia zera a nota efetiva da edição (inclusive releituras) para evitar divergência.
    db.prepare('UPDATE logs SET rating = NULL WHERE book_id = ? AND rating IS NOT NULL').run(bookId);
    return;
  }
  const latestLog = db.prepare(`SELECT id FROM logs WHERE book_id = ?
    ORDER BY COALESCE(finished_on, created_at) DESC, id DESC LIMIT 1`).get(bookId);
  if (latestLog) {
    db.prepare('UPDATE logs SET rating = ? WHERE id = ?').run(rating, latestLog.id);
  }
}

export function updateGuideItem(guideId, itemId, body) {
  const item = db.prepare('SELECT * FROM reading_guide_items WHERE id = ? AND guide_id = ?').get(itemId, guideId);
  if (!item) throw new HttpError(404, 'Edição não encontrada neste guia.');
  return transaction(() => {
    let nextReadAt = item.read_at ?? null;
    let nextBookId = item.book_id ?? null;
    let nextRating = item.rating ?? null;
    if (body.book_id !== undefined) {
      nextBookId = body.book_id ? String(body.book_id) : null;
      if (nextBookId) requireBook(nextBookId);
      db.prepare('UPDATE reading_guide_items SET book_id = ? WHERE id = ?').run(nextBookId, itemId);
    }
    if (body.rating !== undefined) {
      const rating = body.rating === null || body.rating === '' ? null : Number(body.rating);
      if (rating !== null && (!Number.isInteger(rating) || rating < 1 || rating > 10)) throw new HttpError(400, 'Nota inválida.');
      nextRating = rating;
      db.prepare('UPDATE reading_guide_items SET rating = ? WHERE id = ?').run(rating, itemId);
    }
    if (body.read !== undefined || body.read_at !== undefined) {
      nextReadAt = body.read_at !== undefined
        ? (body.read_at ? asDate(body.read_at) : null)
        : (body.read ? today() : null);
      db.prepare('UPDATE reading_guide_items SET read_at = ? WHERE id = ?').run(nextReadAt, itemId);
      syncLinkedIssueRead(nextBookId, item.read_at ?? null, nextReadAt, body.rating !== undefined ? null : nextRating);
    }
    if (body.rating !== undefined) {
      syncLinkedIssueRating(nextBookId, nextRating);
    }
    if (body.note !== undefined) {
      db.prepare('UPDATE reading_guide_items SET note = ? WHERE id = ?').run(clampText(body.note, 240), itemId);
    }
    if (body.optional !== undefined) {
      db.prepare('UPDATE reading_guide_items SET optional = ? WHERE id = ?').run(body.optional ? 1 : 0, itemId);
    }
    return getReadingGuide(guideId);
  });
}

export function batchUpdateGuideItems(guideId, body) {
  getReadingGuide(guideId);
  const markRead = body?.read !== false;
  const readAt = markRead ? (asDate(body?.read_at) || today()) : null;
  const includeOptional = !!body?.include_optional;

  return transaction(() => {
    const affected = [];
    if (Array.isArray(body?.item_ids) && body.item_ids.length) {
      const select = db.prepare('SELECT id, book_id, read_at, rating FROM reading_guide_items WHERE guide_id = ? AND id = ?');
      const sql = markRead
        ? 'UPDATE reading_guide_items SET read_at = ? WHERE guide_id = ? AND id = ? AND read_at IS NULL'
        : 'UPDATE reading_guide_items SET read_at = NULL WHERE guide_id = ? AND id = ?';
      const stmt = db.prepare(sql);
      for (const itemId of body.item_ids) {
        const before = select.get(guideId, Number(itemId));
        if (!before) continue;
        const res = markRead ? stmt.run(readAt, guideId, Number(itemId)) : stmt.run(guideId, Number(itemId));
        if (res.changes) affected.push(before);
      }
    } else if (typeof body?.arc === 'string') {
      const onlyUnread = markRead ? ' AND read_at IS NULL' : ' AND read_at IS NOT NULL';
      const optClause = includeOptional ? '' : ' AND optional = 0';
      const arcClause = body.arc === 'Leitura principal'
        ? `(arc IS NULL OR arc = 'Leitura principal')`
        : `arc = ?`;
      const args = body.arc === 'Leitura principal' ? [guideId] : [guideId, body.arc];
      affected.push(...db.prepare(`SELECT id, book_id, read_at, rating FROM reading_guide_items WHERE guide_id = ? AND ${arcClause}${optClause}${onlyUnread}`).all(...args));
      db.prepare(`UPDATE reading_guide_items SET read_at = ? WHERE guide_id = ? AND ${arcClause}${optClause}${onlyUnread}`).run(readAt, ...args);
    } else {
      throw new HttpError(400, 'Informe o arco ou as edições a atualizar.');
    }
    for (const item of affected) {
      syncLinkedIssueRead(item.book_id, item.read_at ?? null, readAt, item.rating ?? null);
    }
    return getReadingGuide(guideId);
  });
}

export function deleteGuideItem(guideId, itemId) {
  db.prepare('DELETE FROM reading_guide_items WHERE id = ? AND guide_id = ?').run(itemId, guideId);
  return getReadingGuide(guideId);
}

// ---- Resumo para Início e Números de Quadrinhos ----

export function homeComics() {
  if (!comicModeEnabled()) return null;
  const reading = db.prepare(`${BOOK_LOGS_CTE}
    SELECT b.*, s.status, s.liked, s.current_page, s.started_on, s.owned_formats,
      lr.my_rating, ls.last_finished,
      al.id AS active_loan_id, al.borrower AS active_loan_borrower,
      al.lent_on AS active_loan_lent_on, al.notes AS active_loan_notes
    FROM books b
    JOIN shelf s ON s.book_id = b.id
    LEFT JOIN log_stats ls ON ls.book_id = b.id
    LEFT JOIN latest_rating lr ON lr.book_id = b.id
    LEFT JOIN loans al ON al.book_id = b.id AND al.returned_on IS NULL
    WHERE b.media_type = 'comic' AND s.status = 'reading'
    ORDER BY s.started_on IS NULL, s.started_on DESC, b.title`).all().map(presentBook);

  const guides = listReadingGuides()
    .filter((g) => g.total > 0 && g.next_item)
    .sort((a, b) => (b.read > 0 ? 1 : 0) - (a.read > 0 ? 1 : 0) || b.id - a.id)
    .slice(0, 3);

  return { reading, guides };
}

export function comicCounts() {
  const row = db.prepare(`SELECT
    (SELECT COUNT(*) FROM (
      SELECT l.book_id FROM logs l JOIN books b ON b.id = l.book_id WHERE b.media_type = 'comic'
      UNION
      SELECT s.book_id FROM shelf s JOIN books b ON b.id = s.book_id WHERE b.media_type = 'comic' AND s.status = 'read'
    )) AS comics_read,
    (SELECT COUNT(*) FROM shelf s JOIN books b ON b.id = s.book_id WHERE b.media_type = 'comic' AND s.status = 'reading') AS comics_reading,
    (SELECT COUNT(*) FROM shelf s JOIN books b ON b.id = s.book_id WHERE b.media_type = 'comic' AND s.status = 'want') AS comics_want,
    (SELECT COUNT(*) FROM reading_guides) AS guides,
    (SELECT COUNT(*) FROM reading_guide_items WHERE read_at IS NOT NULL) AS guide_issues_read`).get();
  return row;
}

export function comicStats({ year } = {}) {
  const allTime = !year || year === 'all';
  const yearStr = allTime ? null : String(year);

  const logRows = db.prepare(`SELECT l.*, b.title, b.pages, b.authors, b.publisher, b.comic_format,
      b.issues_count, b.credits_json, b.characters
    FROM logs l JOIN books b ON b.id = l.book_id
    WHERE b.media_type = 'comic' AND l.finished_on IS NOT NULL
      ${allTime ? '' : 'AND substr(l.finished_on, 1, 4) = ?'}
    ORDER BY l.finished_on, l.id`).all(...(allTime ? [] : [yearStr]));

  const guideReadRows = db.prepare(`SELECT i.*, g.publisher AS guide_publisher, g.creator AS guide_creator, g.characters AS guide_characters
    FROM reading_guide_items i JOIN reading_guides g ON g.id = i.guide_id
    WHERE i.read_at IS NOT NULL
      ${allTime ? '' : 'AND substr(i.read_at, 1, 4) = ?'}
    ORDER BY i.read_at, i.id`).all(...(allTime ? [] : [yearStr]));

  const years = db.prepare(`SELECT DISTINCT y FROM (
      SELECT substr(l.finished_on, 1, 4) AS y FROM logs l JOIN books b ON b.id = l.book_id WHERE b.media_type = 'comic' AND l.finished_on IS NOT NULL
      UNION
      SELECT substr(read_at, 1, 4) AS y FROM reading_guide_items WHERE read_at IS NOT NULL
    ) ORDER BY y DESC`).all().map((r) => Number(r.y)).filter((y) => Number.isInteger(y) && y > 0);

  const months = Array.from({ length: 12 }, () => ({ issues: 0, comics: 0, pages: 0 }));
  const publishers = new Map();
  const formats = new Map();
  const characters = new Map();
  const creators = new Map();
  let pages = 0;
  let issuesFromComics = 0;
  let ratingSum = 0;
  let rated = 0;

  const bump = (map, key, label, amount = 1) => {
    if (!key) return;
    const norm = key.toLowerCase();
    const cur = map.get(norm) || { id: norm, label: label || key, count: 0 };
    cur.count += amount;
    map.set(norm, cur);
  };

  const linkedBookIdsInGuides = new Set(guideReadRows.map((i) => i.book_id).filter(Boolean));
  const guidePublisherBookIds = new Set(guideReadRows.filter((i) => i.book_id && i.guide_publisher).map((i) => i.book_id));
  const ratedLogBookIds = new Set();
  for (const r of logRows) {
    const p = r.pages || 0;
    // Evita contar dobrado quando as edições desse encadernado já foram marcadas no guia via book_id.
    const iss = linkedBookIdsInGuides.has(r.book_id) ? 0 : (r.issues_count || 1);
    pages += p;
    issuesFromComics += iss;
    if (r.rating) { ratingSum += r.rating; rated++; ratedLogBookIds.add(r.book_id); }
    const m = months[Number(r.finished_on.slice(5, 7)) - 1];
    if (m) { m.comics++; m.issues += iss; m.pages += p; }
    if (r.publisher && !guidePublisherBookIds.has(r.book_id)) bump(publishers, r.publisher, r.publisher, 1);
    const fmtId = r.comic_format || 'tpb';
    bump(formats, fmtId, COMIC_FORMAT_LABELS[fmtId] || fmtId, 1);
    for (const c of parseJsonSafe(r.characters, [])) bump(characters, c, c, 1);
    const credits = parseJsonSafe(r.credits_json, null);
    const names = credits
      ? [...new Set([...(credits.writer || []), ...(credits.artist || [])])]
      : parseJsonSafe(r.authors, []);
    for (const a of names.slice(0, 3)) bump(creators, a, a, 1);
  }

  for (const it of guideReadRows) {
    const m = months[Number(it.read_at.slice(5, 7)) - 1];
    if (m) m.issues++;
    if (it.rating && !(it.book_id && ratedLogBookIds.has(it.book_id))) { ratingSum += it.rating; rated++; }
    if (it.guide_publisher) bump(publishers, it.guide_publisher, it.guide_publisher, 1);
  }

  // Personagens de guias com pelo menos uma edição lida no período.
  const touchedGuideIds = new Set(guideReadRows.map((i) => i.guide_id));
  for (const gid of touchedGuideIds) {
    const sample = guideReadRows.find((i) => i.guide_id === gid);
    const countInGuide = guideReadRows.filter((i) => i.guide_id === gid).length;
    for (const c of parseJsonSafe(sample?.guide_characters, [])) bump(characters, c, c, countInGuide);
    if (sample?.guide_creator && sample.guide_creator !== 'Vários autores') {
      for (const a of sample.guide_creator.split(/[,;]/).map((s) => s.trim()).filter(Boolean)) {
        bump(creators, a, a, countInGuide);
      }
    }
  }

  const sortMap = (map, limit = 10) => [...map.values()]
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'pt-BR'))
    .slice(0, limit);

  return {
    year: allTime ? 'all' : Number(year),
    years,
    comics_finished: logRows.length,
    guide_issues_read: guideReadRows.length,
    shelf_issues_read: issuesFromComics,
    total_issues: guideReadRows.length + issuesFromComics,
    pages,
    average_rating: rated ? ratingSum / rated / 2 : null,
    months,
    publishers: sortMap(publishers, 8),
    formats: sortMap(formats, 8),
    characters: sortMap(characters, 10),
    creators: sortMap(creators, 8),
    guides: listReadingGuides(),
  };
}
