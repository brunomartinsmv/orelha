// Leituras concluídas no Komga -> guias, estante e Diário de quadrinhos. Só lê do Komga, nunca escreve lá.
import { randomUUID } from 'node:crypto';
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { exactComicAlias } from '../comics-catalog.js';
import { COVERS_DIR, db, getSetting, setSetting, transaction } from '../db.js';
import { foldText } from '../text.js';
import { USER_AGENT } from '../version.js';
import { comicIssueId, issueCoverFile } from './comics.js';
import { createLog } from './diary.js';
import { comicModeEnabled, komgaCredentials, settingsEvents } from './settings.js';
import { HttpError, ensureShelf, getBookRow, normalizeOwnedFormats, parseJsonSafe, parseOwnedFormats, today } from './shared.js';

const PAGE_SIZE = 500;
const MAX_PAGES = 100;
const MAX_PENDING = 50;
const STATUS_KEY = 'komga_sync_status';

// ---- Cliente ----

async function komgaFetch({ url, apiKey }, path, { fetchImpl, body } = {}) {
  let res;
  try {
    res = await fetchImpl(`${url}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        'X-API-Key': apiKey,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'error', // o fetch repassaria X-API-Key ao destino do redirecionamento
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new HttpError(502, 'Não consegui falar com o Komga. Confira o endereço e se ele está ligado.');
  }
  if (res.status === 401 || res.status === 403) throw new HttpError(502, 'O Komga recusou a chave de API.');
  if (!res.ok) throw new HttpError(502, `O Komga respondeu com erro ${res.status}.`);
  return res;
}

async function fetchReadBooks(credentials, fetchImpl) {
  const books = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await komgaFetch(credentials, `/api/v1/books/list?page=${page}&size=${PAGE_SIZE}&sort=createdDate,asc`, {
      fetchImpl,
      body: { condition: { readStatus: { operator: 'is', value: 'READ' } } },
    });
    const data = await res.json().catch(() => null);
    if (!Array.isArray(data?.content)) throw new HttpError(502, 'Resposta inesperada. O endereço é mesmo o do Komga?');
    books.push(...data.content);
    if (data.last !== false) break;
  }
  return books.filter((b) => b?.id && b.readProgress?.completed && b.media?.mediaProfile !== 'EPUB');
}

// ---- Identificação da edição ----

const cleanNumber = (raw) => {
  const n = String(raw ?? '').trim().replace(/^#\s*/, '').replace(/^0+(?=\d)/, '');
  return n ? n.slice(0, 24) : null;
};

// Sem ComicInfo.xml (todo PDF), o número que o Komga devolve é a posição do arquivo na pasta: numa série
// com #01, #02 e #06, a #06 vem como 3. Por isso o nome do arquivo vale mais, salvo número travado à mão.
function issueNumberOf(book) {
  const { number, numberLock } = book.metadata || {};
  const name = String(book.name || '');
  if (numberLock) return cleanNumber(number);
  const hash = name.match(/#\s*(\d+(?:\.\d+)?)/);
  if (hash) return cleanNumber(hash[1]);
  if (number && String(number) !== String(book.number)) return cleanNumber(number);
  const trailing = name.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').match(/(?:^|[\s._-])(\d{1,4}(?:\.\d+)?)\s*$/);
  if (trailing && !/^(?:19|20)\d{2}$/.test(trailing[1])) return cleanNumber(trailing[1]);
  return book.oneshot ? '1' : null;
}

function parseSeries(rawTitle) {
  const plain = String(rawTitle || '')
    .replace(/[0-9#*]\uFE0F?\u20E3/gu, ' ')
    .replace(/[\p{Extended_Pictographic}\p{So}\uFE0F\u200D]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const year = plain.match(/\((\d{4})\)\s*$/);
  return {
    name: (year ? plain.slice(0, year.index) : plain).trim().slice(0, 160),
    year: year ? Number(year[1]) : null,
  };
}

const seriesKey = (name) => foldText(name)
  .replace(/^ultimate comics (?=.)/, 'ultimate ')
  .replace(/(^| )anual(?= |$)/, '$1annual');

const ANNUAL_RE = /(?:^|[\s-])(?:annual|anual)(?=[\s#(]|$)/i;

// "Novos Vingadores Anual #01" costuma ficar na pasta da série mensal, mas não é a #1 dela.
function seriesOf(book) {
  const { name, year } = parseSeries(book.seriesTitle);
  const inTitle = ANNUAL_RE.test(name);
  const annual = inTitle || ANNUAL_RE.test(String(book.name || ''));
  const base = name.replace(ANNUAL_RE, '').trim();
  const suffix = annual ? ' annual' : '';
  const alias = exactComicAlias(base);
  return {
    series: annual && !inTitle ? `${name} Anual` : name,
    year: annual && !inTitle ? null : year, // o ano da pasta é o da série mensal
    keys: new Set([seriesKey(base) + suffix, ...(alias ? [seriesKey(alias) + suffix] : [])]),
  };
}

// Especiais que o Komga e as listas .cbl numeram dentro da série e os guias tratam como título próprio.
const SPECIAL_ISSUES = new Map([
  ['s h i e l d|2011|0', { key: 's h i e l d infinity', number: '1' }],
  ['secret wars|2015|0', { key: 'free comic book day 2015 secret wars', number: '0' }],
]);

function readingOf(book) {
  const { series, year, keys } = seriesOf(book);
  const number = issueNumberOf(book);
  const readDate = new Date(book.readProgress.readDate);
  return {
    book,
    series,
    year,
    number,
    keys,
    special: [...keys].map((k) => SPECIAL_ISSUES.get(`${k}|${year}|${number}`)).find(Boolean) || null,
    readOn: Number.isNaN(readDate.getTime()) ? today() : readDate.toLocaleDateString('en-CA'),
  };
}

const yearFits = (a, b) => !a || !b || a === b;

function findGuideItems(reading, guideItems) {
  const { keys, year, number, special } = reading;
  const sameSeries = guideItems.filter((i) => keys.has(i.key) && yearFits(i.series_year, year));
  const items = sameSeries.filter((i) => i.number === number);
  if (items.length) {
    // Sem ano na pasta, "Fantastic Four" pode ser a de 1961 ou a de 1998: melhor perguntar do que marcar a errada.
    const years = new Set(sameSeries.map((i) => i.series_year).filter(Boolean));
    return { items, ambiguous: !year && years.size > 1 };
  }
  return {
    items: special ? guideItems.filter((i) => i.key === special.key && i.number === special.number && yearFits(i.series_year, year)) : [],
    ambiguous: false,
  };
}

function komgaOwnedFormat(book) {
  const profile = String(book.media?.mediaProfile || '').toUpperCase();
  if (profile === 'PDF') return 'pdf';
  if (profile === 'DIVINA') return 'cbz';
  return null;
}

function mergeOwnedFormat(bookId, fmt) {
  if (!fmt) return false;
  ensureShelf(bookId);
  const row = db.prepare('SELECT owned_formats FROM shelf WHERE book_id = ?').get(bookId);
  const current = parseOwnedFormats(row?.owned_formats);
  if (current.includes(fmt)) return false;
  const next = normalizeOwnedFormats([...current, fmt]);
  db.prepare(`UPDATE shelf SET owned_formats = ?, demo = 0, updated_at = datetime('now') WHERE book_id = ?`)
    .run(JSON.stringify(next), bookId);
  return true;
}

function findIssueBook(reading, items) {
  for (const item of items) {
    const linked = item.book_id ? getBookRow(item.book_id) : null;
    if (linked?.comic_format === 'issue') return linked; // um encadernado ligado ao item não foi lido por inteiro
  }
  const candidates = [
    { keys: reading.keys, year: reading.year, number: reading.number },
    ...(reading.special ? [{ keys: new Set([reading.special.key]), year: reading.year, number: reading.special.number }] : []),
    ...items.map((item) => ({ keys: new Set([item.key]), year: item.series_year, number: item.number })),
  ];
  const match = db.prepare(`SELECT id, series_name, series_year, issue_number FROM books
      WHERE media_type = 'comic' AND comic_format = 'issue' AND series_name IS NOT NULL`).all()
    .find((b) => {
      const bKey = seriesKey(b.series_name);
      const bNum = cleanNumber(b.issue_number);
      return candidates.some((c) => c.keys.has(bKey) && yearFits(b.series_year, c.year) && bNum === c.number);
    });
  if (match) return getBookRow(match.id);
  for (const item of items) {
    const byItem = getBookRow(comicIssueId(item.series_name, item.series_year, item.issue_number));
    if (byItem) return byItem;
  }
  // Pelo id, acha também a que o leitor converteu em encadernado.
  return getBookRow(comicIssueId(reading.series, reading.year, reading.number)) || null;
}

// ---- Gravação ----

function createIssueBook({ book, series, year, number }, primaryItem = null) {
  const targetSeries = primaryItem?.series_name || series;
  const targetYear = primaryItem?.series_year ?? year;
  const targetNumber = primaryItem?.issue_number || number;
  const id = comicIssueId(targetSeries, targetYear, targetNumber);
  const existing = getBookRow(id);
  if (existing) return existing;
  const authors = book.metadata?.authors || [];
  const named = (...roles) => [...new Set(authors.filter((a) => roles.includes(a.role)).map((a) => a.name))].slice(0, 12);
  const credits = { writer: named('writer'), artist: named('penciller', 'inker'), colorist: named('colorist') };
  const metaTitle = book.metadata?.title && book.metadata.title !== book.name ? book.metadata.title : null;
  const storyTitle = metaTitle || primaryItem?.title || null;
  const issueTitle = storyTitle ? `: ${storyTitle}` : '';
  db.prepare(`INSERT INTO books (
      id, title, title_is_pt, authors, year, pages, description, subjects,
      media_type, comic_format, publisher, series_name, series_year,
      issue_number, issues_count, collects, credits_json, source
    ) VALUES (?, ?, 0, ?, ?, ?, ?, ?, 'comic', 'issue', ?, ?, ?, ?, 1, ?, ?, 'komga')`)
    .run(
      id,
      `${targetSeries}${targetYear ? ` (${targetYear})` : ''} #${targetNumber}${issueTitle}`.slice(0, 300),
      JSON.stringify([...new Set([...credits.writer, ...credits.artist])].slice(0, 6)),
      Number(book.metadata?.releaseDate?.slice(0, 4)) || targetYear,
      book.media?.pagesCount || null,
      book.metadata?.summary || null,
      JSON.stringify(['Quadrinhos']),
      primaryItem?.guide_publisher || null,
      targetSeries,
      targetYear,
      targetNumber,
      primaryItem?.collected_in || null,
      JSON.stringify(Object.fromEntries(Object.entries(credits).filter(([, names]) => names.length))),
    );
  return getBookRow(id);
}

// `komga_reads` guarda o que cada leitura já alterou. Desmarcar ou apagar no Orelha é definitivo:
// a leitura continua concluída no Komga e não pode voltar na próxima rodada.
function applyReadings(books) {
  const applied = new Map();
  for (const { komga_book_id: id, target } of db.prepare('SELECT komga_book_id, target FROM komga_reads').all()) {
    if (!applied.has(id)) applied.set(id, new Set());
    applied.get(id).add(target);
  }
  const remember = db.prepare('INSERT OR IGNORE INTO komga_reads (komga_book_id, target) VALUES (?, ?)');
  const markItem = db.prepare('UPDATE reading_guide_items SET read_at = ? WHERE id = ? AND read_at IS NULL');
  const linkItem = db.prepare('UPDATE reading_guide_items SET book_id = ? WHERE id = ? AND book_id IS NULL');
  const guideItems = db.prepare(`SELECT i.id, i.series_name, i.series_year, i.issue_number, i.title, i.collected_in,
      i.book_id, i.read_at, i.rating, g.publisher AS guide_publisher
    FROM reading_guide_items i JOIN reading_guides g ON g.id = i.guide_id`).all()
    .map((i) => ({ ...i, key: seriesKey(i.series_name), number: cleanNumber(i.issue_number) }));

  const pending = [];
  const created = [];
  let added = 0;

  for (const book of books) {
    const reading = readingOf(book);
    const done = applied.get(book.id) || new Set();
    const label = `${book.seriesTitle}: ${book.name}`;
    if (!reading.number || !reading.series) {
      if (!done.size) pending.push({ label, reason: 'number' });
      continue;
    }
    const { items, ambiguous } = findGuideItems(reading, guideItems);
    if (ambiguous) {
      if (!done.size) pending.push({ label, reason: 'year' });
      continue;
    }
    const fresh = items.filter((i) => !done.has(`item:${i.id}`));
    let issue = findIssueBook(reading, items);
    const onlyNonIssueLinked = items.length > 0 && !issue && items.every((i) => !!i.book_id);
    const hasRecordedBook = [...done].some((t) => t.startsWith('book:'));
    const hasReadItem = items.some((i) => !!i.read_at);
    const needsShelfBackfill = !onlyNonIssueLinked && !hasRecordedBook && hasReadItem && (!issue || items.some((i) => !i.book_id));
    const needsMetaBackfill = !!issue && !done.has(`meta:${issue.id}`) && (items.length === 0 || hasReadItem || fresh.length > 0);
    if (!fresh.length && !needsShelfBackfill && !needsMetaBackfill && (items.length || done.size)) continue;

    // Reabrir a última página muda a data no Komga; a que o Orelha já tem fica.
    const readOn = items.find((i) => i.read_at)?.read_at || issue?.last_finished || reading.readOn;
    let changed = false;
    for (const item of fresh) {
      if (markItem.run(readOn, item.id).changes) {
        item.read_at = readOn;
        changed = true;
      }
      remember.run(book.id, `item:${item.id}`);
    }

    if (!issue && !onlyNonIssueLinked && !hasRecordedBook) {
      issue = createIssueBook(reading, items[0] || null);
      created.push({ id: issue.id, komgaId: book.id });
      changed = true;
    }
    if (issue) {
      // Mesmo vínculo da ficha da edição: Diário e Números contam a leitura uma vez só.
      for (const item of items) {
        if (!item.book_id && (item.read_at || fresh.includes(item))) {
          linkItem.run(issue.id, item.id);
          item.book_id = issue.id;
        }
      }
      const target = `book:${issue.id}`;
      const hasLog = !!db.prepare('SELECT 1 FROM logs WHERE book_id = ? LIMIT 1').get(issue.id);
      const restarted = issue.started_on && issue.started_on > readOn;
      if (!done.has(target) && !hasLog && !restarted && issue.status !== 'dropped') {
        const itemRating = items.find((i) => i.rating != null)?.rating ?? null;
        createLog(issue.id, { finished_on: readOn, format: 'ebook', ...(itemRating != null ? { rating: itemRating } : {}) });
        changed = true;
      }
      remember.run(book.id, target);

      const metaTarget = `meta:${issue.id}`;
      if (!done.has(metaTarget)) {
        const pages = book.media?.pagesCount || null;
        if (pages && issue.pages == null) {
          db.prepare('UPDATE books SET pages = ? WHERE id = ? AND pages IS NULL').run(pages, issue.id);
          changed = true;
        }
        if (mergeOwnedFormat(issue.id, komgaOwnedFormat(book))) {
          changed = true;
        }
        if (!issue.cover_file && !issue.cover_id && !issue.cover_isbn && !created.some((c) => c.id === issue.id)) {
          created.push({ id: issue.id, komgaId: book.id });
        }
        remember.run(book.id, metaTarget);
      }
    }
    if (changed) added++;
  }
  return { added, created, pending };
}

async function saveCovers(credentials, created, fetchImpl) {
  for (const { id, komgaId } of created) {
    try {
      const res = await komgaFetch(credentials, `/api/v1/books/${encodeURIComponent(komgaId)}/thumbnail`, { fetchImpl });
      const buf = Buffer.from(await res.arrayBuffer());
      const file = issueCoverFile(`komga:${komgaId}`, buf);
      if (!file) continue;
      const target = join(COVERS_DIR, file);
      const tmp = `${target}.${randomUUID()}.tmp`;
      writeFileSync(tmp, buf);
      renameSync(tmp, target);
      db.prepare('UPDATE books SET cover_file = ? WHERE id = ? AND cover_file IS NULL').run(file, id);
    } catch { /* a leitura já foi gravada; a capa pode ser enviada à mão */ }
  }
}

// ---- Sincronização ----

export function komgaStatus() {
  const credentials = komgaCredentials();
  return {
    configured: !!credentials,
    url: credentials?.url ?? null,
    last_sync: credentials ? parseJsonSafe(getSetting(STATUS_KEY), null) : null,
  };
}

let running = null;

export function syncKomga({ fetchImpl = globalThis.fetch } = {}) {
  running ??= runSync(fetchImpl).finally(() => { running = null; });
  return running;
}

async function runSync(fetchImpl) {
  if (!comicModeEnabled()) throw new HttpError(409, 'Ative o modo quadrinhos para sincronizar com o Komga.');
  const credentials = komgaCredentials();
  if (!credentials) throw new HttpError(409, 'Informe o endereço e a chave de API do Komga.');
  const at = new Date().toISOString();
  try {
    const books = await fetchReadBooks(credentials, fetchImpl);
    const { added, created, pending } = transaction(() => applyReadings(books));
    await saveCovers(credentials, created, fetchImpl);
    const result = { at, ok: true, read: books.length, added, pending_count: pending.length, pending: pending.slice(0, MAX_PENDING) };
    setSetting(STATUS_KEY, JSON.stringify(result));
    return result;
  } catch (err) {
    const error = err instanceof HttpError ? err.message : 'A sincronização falhou aqui no servidor.';
    setSetting(STATUS_KEY, JSON.stringify({ at, ok: false, error }));
    throw err;
  }
}

// ---- Sincronização por aviso ----

const SETTLE_MS = 10_000; // cada página virada gera um aviso
const SAFETY_SYNC_MS = 60 * 60_000;
const IDLE_MS = 60_000; // o Komga manda um sinal de vida a cada 15 s
const RETRY_MS = 15_000;
const MAX_RETRY_MS = 5 * 60_000;

async function openEvents({ url, apiKey }, { fetchImpl, signal }) {
  const res = await fetchImpl(`${url}/sse/v1/events`, {
    headers: { 'User-Agent': USER_AGENT, 'X-API-Key': apiKey, Accept: 'text/event-stream' },
    redirect: 'error',
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`eventos: ${res.status}`);
  return res.body;
}

async function readEvents(body, { onChunk, onProgress }) {
  const decoder = new TextDecoder();
  let rest = '';
  for await (const chunk of body) {
    onChunk();
    const lines = (rest + decoder.decode(chunk, { stream: true })).split(/\r?\n/);
    rest = lines.pop();
    if (lines.some((line) => /^event:\s*ReadProgressChanged$/.test(line))) onProgress();
  }
}

// O Komga não guarda avisos perdidos: cada conexão começa com uma conferência completa, repetida de hora em hora.
export function startKomgaSync({ fetchImpl = globalThis.fetch, settleMs = SETTLE_MS, idleMs = IDLE_MS, retryMs = RETRY_MS } = {}) {
  let stopped = false;
  let connection = null;
  let settle = null;
  let wake = () => {};
  let lastError = null;

  const active = () => (!stopped && comicModeEnabled() ? komgaCredentials() : null);
  const sync = async () => {
    if (!active()) return;
    try {
      await running?.catch(() => {}); // a rodada em curso pode ter lido o Komga antes do aviso
      await syncKomga({ fetchImpl });
      lastError = null;
    } catch (err) {
      // O Komga pode ficar horas desligado: registra só quando o motivo muda.
      if (err.message !== lastError) console.warn(`Komga: ${err.message}`);
      lastError = err.message;
    }
  };
  const syncSoon = () => {
    clearTimeout(settle);
    settle = setTimeout(sync, settleMs);
    settle.unref();
  };
  const pause = (ms) => new Promise((resolve) => {
    wake = resolve;
    if (ms !== null) setTimeout(resolve, ms).unref();
  });

  async function listen(credentials) {
    const own = new AbortController();
    connection = own;
    let idle = null;
    let connected = false;
    const alive = () => {
      clearTimeout(idle);
      idle = setTimeout(() => own.abort(), idleMs);
      idle.unref();
    };
    alive();
    try {
      // O Komga só responde à conexão quando tem o que mandar, o que leva segundos: a conferência não espera.
      const reading = openEvents(credentials, { fetchImpl, signal: own.signal })
        .then((body) => {
          connected = true;
          return readEvents(body, { onChunk: alive, onProgress: syncSoon });
        })
        .catch(() => {});
      await sync();
      await reading;
      return connected;
    } finally {
      clearTimeout(idle);
    }
  }

  async function run() {
    let delay = retryMs;
    while (!stopped) {
      const credentials = active();
      if (!credentials) {
        await pause(null);
        continue;
      }
      const connected = await listen(credentials);
      if (connection.changed) {
        delay = retryMs;
        continue;
      }
      if (connected) delay = retryMs;
      await pause(delay);
      delay = Math.min(delay * 2, MAX_RETRY_MS);
    }
  }

  const reconnect = () => {
    if (connection) {
      connection.changed = true;
      connection.abort();
    }
    wake();
  };
  settingsEvents.on('komga', reconnect);
  const safety = setInterval(sync, SAFETY_SYNC_MS);
  safety.unref();
  run().catch((err) => console.error('Komga:', err));

  return () => {
    stopped = true;
    settingsEvents.off('komga', reconnect);
    clearInterval(safety);
    clearTimeout(settle);
    reconnect();
  };
}
