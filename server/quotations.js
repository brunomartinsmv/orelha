import { db } from './db.js';
import { compactKey } from './text.js';
import { USER_AGENT } from './version.js';

const API = 'https://pt.wikiquote.org/w/api.php';
const DAY = 86_400_000;
const CHUNK_SIZE = 15;
const DEFAULT_WAIT_MS = 1000;
const key = (title) => `wikiquote:page:v1:${title}`;
const normalize = (text) => compactKey(text);
const pending = new Map();
let retryAfter = 0;

function plain(text) {
  return text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<ref\b[^>]*>[\s\S]*?<\/ref>|<ref\b[^>]*\/>/gi, '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/?(?:i|em|b|strong|small|span|poem|blockquote)\b[^>]*>/gi, '')
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]+)\]\]/g, '$1')
    .replace(/\[https?:\/\/\S+\s+([^\]]+)\]/g, '$1')
    .replace(/'{2,5}/g, '')
    .replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ')
    .replace(/&mdash;/g, '—').replace(/&ndash;/g, '–').replace(/&laquo;/g, '«').replace(/&raquo;/g, '»')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const n = parseInt(h, 16);
      return n <= 0x10ffff ? String.fromCodePoint(n) : '';
    })
    .replace(/&#(\d+);/g, (_, n) => Number(n) <= 0x10ffff ? String.fromCodePoint(Number(n)) : '')
    .replace(/\s+/g, ' ').trim();
}

function bookTitles(book) {
  return [...new Set([book.title, book.original_title].filter(Boolean))];
}

// Só aceita a página da obra com autor identificado, ou trechos vinculados à obra na página do autor.
export function extractQuotes(page, book) {
  if (!page?.text) return [];
  const pageKey = normalize(page.title);
  if (!pageKey) return [];
  const titles = bookTitles(book).map(normalize).filter(Boolean);
  const authors = (book.authors || []).map(normalize).filter(Boolean);
  const lead = normalize(plain(page.text.split(/^==/m)[0]));
  const workPage = titles.includes(pageKey) && authors.some((a) => lead.includes(a));
  const authorPage = authors.includes(pageKey);
  if (!workPage && !authorPage) return [];

  const matchesTitle = (text) => {
    const k = normalize(plain(text).replace(/\s*\(\d{4}\)\s*$/, ''));
    return !!k && titles.includes(k);
  };
  const headings = [];
  const out = [];
  let current = null;
  function flush() {
    if (!current || current.blocked) return;
    const linkedSource = [...current.source.matchAll(/\[\[(?:s:)?([^\]|#]+)(?:[^\]]*)\]\]/g)]
      .some((m) => matchesTitle(m[1].split('/')[0]));
    const sourceNamesBook = bookTitles(book).some((title) => {
      const cleanTitle = plain(title);
      if (!cleanTitle) return false;
      const escaped = cleanTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?=\\s*(?:$|["”»,.;:(]))`, 'iu').test(plain(current.source));
    });
    if (!workPage && !current.inWork && !linkedSource && !sourceNamesBook) return;
    let text = plain(current.text);
    if (/^["“«]/.test(text)) {
      const quoted = text.match(/^["“«]([\s\S]+?)["”»](?:[.,;]?\s+[-–—][\s\S]*|[.,;]?)?$/);
      if (!quoted) return;
      text = quoted[1].trim();
    }
    if (text.length < 12 || text.length > 320 || /[{}<>]|https?:\/\//.test(text)) return;
    out.push({ text, source: { name: 'Wikiquote', url: `https://pt.wikiquote.org/wiki/${encodeURIComponent(page.title.replaceAll(' ', '_'))}` } });
  }
  for (const line of page.text.split('\n')) {
    const heading = line.match(/^(={2,6})\s*(.*?)\s*\1\s*$/);
    if (heading) {
      flush(); current = null;
      const level = heading[1].length;
      while (headings.length && headings.at(-1).level >= level) headings.pop();
      const label = plain(heading[2]);
      const labelKey = normalize(label);
      headings.push({ level, inWork: matchesTitle(label), blocked: /atribuid|semfont|apocrif|duvid|^sobre|naoverific|disputad|incorret|vertambem|vejatambem|ligac|referenc|bibliograf|^notas$/.test(labelKey) });
    } else if (/^\*[^*]/.test(line)) {
      flush();
      current = { text: line.replace(/^\*\s*/, ''), source: '', inWork: headings.some((h) => h.inWork), blocked: headings.some((h) => h.blocked) };
    } else if (current && /^(?:\*\*|:)/.test(line)) {
      current.source += ` ${line}`;
    } else if (current && line.trim() && !/^\[\[|^\{\{|^----/.test(line)) {
      current.text += ` ${line}`;
    }
  }
  flush();
  return [...new Map(out.map((q) => [q.text, q])).values()];
}

function saveCache(title, page, expiresAt) {
  db.prepare(`INSERT INTO api_cache (key, value, expires_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`)
    .run(key(title), JSON.stringify(page), expiresAt);
}

async function fetchChunk(chunk, { now, fetchImpl }) {
  const url = new URL(API);
  url.search = new URLSearchParams({
    action: 'query',
    titles: chunk.join('|'),
    prop: 'revisions',
    rvprop: 'content',
    rvslots: 'main',
    redirects: '1',
    format: 'json',
    formatversion: '2',
  });
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(4500),
  });
  if (!res.ok) throw new Error(`Wikiquote: HTTP ${res.status}`);
  const data = await res.json();
  if (!data.query?.pages) throw new Error('Wikiquote: resposta sem páginas');
  const truncated = Boolean(data.continue) && !data.batchcomplete;
  const aliases = new Map([...(data.query.normalized || []), ...(data.query.redirects || [])].map((r) => [r.from, r.to]));
  const fetched = new Map();
  for (const title of chunk) {
    let canonical = title;
    const seen = new Set();
    while (aliases.has(canonical) && !seen.has(canonical)) { seen.add(canonical); canonical = aliases.get(canonical); }
    const p = data.query.pages.find((entry) => entry.title === canonical);
    const content = p?.revisions?.[0]?.slots?.main?.content;
    if (content) {
      const page = { title: p.title, text: content };
      fetched.set(title, page);
      saveCache(title, page, now + 30 * DAY);
    } else if (p?.missing || p?.invalid || !truncated) {
      // Só grava cache negativo quando a página não existe ou a resposta não foi truncada por `continue`.
      fetched.set(title, null);
      saveCache(title, null, now + 7 * DAY);
    }
  }
  return fetched;
}

async function loadPages(titles, { now, fetchImpl, waitMs = DEFAULT_WAIT_MS }) {
  const pages = new Map();
  const missing = [];
  for (const title of titles) {
    // MediaWiki proíbe "|" em títulos e o usa como separador de lote.
    if (!title || title.includes('|')) {
      pages.set(title, null);
      continue;
    }
    const row = db.prepare('SELECT value, expires_at FROM api_cache WHERE key = ?').get(key(title));
    if (row) pages.set(title, JSON.parse(row.value));
    if (!row || row.expires_at <= now) missing.push(title);
  }
  if (!missing.length || process.env.ORELHA_NO_QUOTES || now < retryAfter) return pages;

  const batchKey = JSON.stringify(missing);
  if (!pending.has(batchKey)) {
    const task = (async () => {
      try {
        const fetched = new Map();
        for (let i = 0; i < missing.length; i += CHUNK_SIZE) {
          const chunk = missing.slice(i, i + CHUNK_SIZE);
          const part = await fetchChunk(chunk, { now, fetchImpl });
          for (const [t, p] of part) fetched.set(t, p);
        }
        return fetched;
      } catch (err) {
        retryAfter = now + 60_000;
        console.warn('Não foi possível atualizar citações do Wikiquote:', err.message);
        return null;
      } finally {
        pending.delete(batchKey);
      }
    })();
    pending.set(batchKey, task);
  }

  const task = pending.get(batchKey);
  let timer;
  try {
    const result = waitMs > 0
      ? await Promise.race([
          task,
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(undefined), waitMs);
            timer.unref?.();
          }),
        ])
      : undefined;
    if (result) {
      for (const [title, page] of result) pages.set(title, page);
    }
  } finally {
    clearTimeout(timer);
  }
  return pages;
}

export async function dailyQuote(books, { now = Date.now(), fetchImpl = fetch, waitMs = DEFAULT_WAIT_MS } = {}) {
  if (!books.length) return null;
  const day = Math.floor(now / DAY);
  const reading = books.filter((b) => b.status === 'reading');
  const read = books.filter((b) => b.status !== 'reading');
  const rotate = (items) => items.length ? [...items.slice(day % items.length), ...items.slice(0, day % items.length)] : [];
  const candidates = [...rotate(reading).slice(0, 8), ...rotate(read).slice(0, 8)];
  const titles = [...new Set(candidates.flatMap((b) => [...bookTitles(b), ...(b.authors || []).slice(0, 1)]))];
  const pages = await loadPages(titles, { now, fetchImpl, waitMs });
  const pool = (items) => items.flatMap((book) => {
    const sources = new Map([...bookTitles(book), ...(book.authors || []).slice(0, 1)].map((t) => {
      const p = pages.get(t); return [p?.title, p];
    }));
    const quotes = [...sources.values()].flatMap((p) => extractQuotes(p, book));
    return [...new Map(quotes.map((q) => [q.text, { ...q, book }])).values()];
  });
  const active = pool(candidates.filter((b) => b.status === 'reading'));
  const quotes = active.length ? active : pool(candidates.filter((b) => b.status !== 'reading'));
  return quotes.length ? quotes[day % quotes.length] : null;
}
