// Catálogo brasileiro da Apple Books (API de busca do iTunes, sem chave): acha livros nacionais que a
// Open Library não tem. Não informa páginas nem ISBN.
import { fetchJson } from './fetch-json.js';
import { authorsMatch, foldText, isbn10To13, sameTitle } from './text.js';

const API = 'https://itunes.apple.com';
const DAY = 24 * 3600_000;
const OPTIONS = { timeoutMs: 4000, retries: 0 };
const ID_RE = /^ap_(?:(us)_)?(\d{1,15})$/;
const ARTWORK_RE = /^https:\/\/is\d+-ssl\.mzstatic\.com\/image\/thumb\/.+\/\d+x\d+bb\.jpg$/;

export const appleIdOf = (bookId) => String(bookId || '').match(ID_RE)?.[2] || null;
export const appleCountryOf = (bookId) => (String(bookId || '').match(ID_RE)?.[1] === 'us' ? 'us' : 'br');

// O limite é de cerca de 20 chamadas por minuto. Ao estourar, a Apple responde 403 ou 429.
const COOL_DOWN_MS = 60_000;
let blockedUntil = 0;

async function request(path, params, ttl, pace, country = 'br') {
  const checkPause = () => {
    if (Date.now() < blockedUntil) throw new Error('Apple Books em pausa por limite de uso.');
  };
  const beforeFetch = async () => {
    checkPause();
    await pace?.();
    checkPause(); // outra busca pode ter estourado o limite durante a espera
  };
  try {
    const data = await fetchJson(`${API}/${path}?${new URLSearchParams({ ...params, country })}`, ttl, { ...OPTIONS, beforeFetch });
    return (data?.results || []).filter((r) => r.kind === 'ebook' && r.trackId && r.trackName);
  } catch (err) {
    if (err.httpStatus === 403 || err.httpStatus === 429) blockedUntil = Date.now() + COOL_DOWN_MS;
    throw err;
  }
}

// A loja acrescenta propaganda ao título: "O avesso da pele – Vencedor Jabuti 2021".
const cleanTitle = (title) => title.replace(/\s+[–—-]\s+(vencedora?|finalista|edição|nova edição)\b.*$/i, '').trim() || title;

// A loja brasileira também vende em outras línguas e não informa qual. Palavras curtas da sinopse decidem.
const PORTUGUESE = /\b(nao|um|uma|em|com|sao|seu|sua|dos|das|do|da|ao|na|mais|pela|pelo)\b/g;
const FOREIGN = /\b(the|and|of|with|el|los|las|una|del|y|le|les|et|une|der|die|und|il|di|che)\b/g;
const isPortuguese = (r) => {
  const text = foldText(String(r.description || '').replace(/<[^>]+>/g, ' ')); // sem isso, <em> conta como "em"
  return (text.match(PORTUGUESE) || []).length > (text.match(FOREIGN) || []).length;
};

function normalize(r) {
  return {
    ol_key: null,
    apple_id: String(r.trackId),
    title: cleanTitle(r.trackName),
    title_is_pt: 1,
    original_title: null,
    subtitle: null,
    authors: String(r.artistName || '').split(/\s*[&,]\s*/).filter(Boolean).slice(0, 4),
    year: Number(String(r.releaseDate || '').slice(0, 4)) || null,
    pages: null,
    isbn: null,
    cover_id: null,
    subjects: [],
    source: 'applebooks',
  };
}

const search = (term, pace, country = 'br') => request('search', { term, media: 'ebook', limit: '15' }, DAY, pace, country);

export async function searchAppleBooks(query) {
  const words = foldText(query).split(' ').filter((w) => w.length > 2);
  if (!words.length) return [];
  const docs = [];
  for (const r of (await search(query)).filter(isPortuguese)) {
    const doc = normalize(r);
    const text = ` ${foldText(`${doc.title} ${doc.authors.join(' ')}`)} `;
    // A Apple completa a lista com livros sem relação com a busca.
    if (!words.every((w) => text.includes(` ${w}`))) continue;
    if (docs.some((d) => sameTitle(d.title, doc.title) && authorsMatch(d.authors, doc.authors))) continue;
    docs.push(doc);
  }
  return docs;
}

const COMIC_GENRE_RE = /comic|graphic novel|quadrinh|mang[aá]/i;
const decodeHtmlEntities = (s) => String(s || '').replace(/&(#\d+|#x[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);/gi, (raw, ent) => {
  const low = ent.toLowerCase();
  if (low === 'amp') return '&';
  if (low === 'lt') return '<';
  if (low === 'gt') return '>';
  if (low === 'quot') return '"';
  if (low === 'apos') return "'";
  if (low === 'nbsp') return ' ';
  const cp = low.startsWith('#x') ? parseInt(low.slice(2), 16) : Number(low.slice(1));
  if (cp === 0xa0) return ' ';
  return Number.isInteger(cp) && cp >= 0 && cp <= 0x10FFFF && !(cp >= 0xD800 && cp <= 0xDFFF)
    ? String.fromCodePoint(cp)
    : raw;
});
const stripHtml = (s) => decodeHtmlEntities(String(s || '')
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/<\/p>/gi, '\n\n')
  .replace(/<[^>]+>/g, ''))
  .replace(/\u00a0/g, ' ')
  .replace(/[ \t]{2,}/g, ' ')
  .replace(/\n{3,}/g, '\n\n')
  .trim();

export function extractCollects(desc) {
  const text = stripHtml(desc);
  if (!text) return null;
  const m = text.match(/(?:COLLECTS|Collects|Re[úu]ne|Cont[ée]m)\s*:?\s*([^\n]{4,240})/i);
  if (!m) return null;
  // Encerra no fim de frase, preservando siglas (S.H.I.E.L.D.) e abreviações (Vol., Dr., No.).
  const line = m[1]
    .split(/(?<!\b(?:[A-Za-z]|Vol|No|Dr|Mr|Ms|St))\.(?:\s+(?=[A-ZÁÀÂÃÉÊÍÓÔÕÚÇ])|$)/)[0]
    .trim()
    .replace(/\s+/g, ' ');
  return line.length >= 4 ? line : null;
}

export function inferComicFormat(title, collects, genres = []) {
  const hay = `${title || ''} ${genres.join(' ')}`;
  if (/\bomnibus\b|\bintegral\b|\bcomplete collection\b|\bedi[çc][ãa]o definitiva\b/i.test(hay)) return 'omnibus';
  if (/\bmang[aá]\b/i.test(hay)) return 'manga';
  if (/\bhardcover\b|\bcapa dura\b/i.test(hay)) return 'hardcover';
  if (collects || /\bvol\.?\s*\d+|\bvolume\s*\d+|\btpb\b|\bbook\s*\d+|\bencadernado\b/i.test(title || '')) return 'tpb';
  if (/#\d+/.test(title || '')) return 'issue';
  return 'graphic_novel';
}

function inferPublisher(desc, title) {
  const text = `${title || ''} ${stripHtml(desc).slice(0, 600)}`;
  if (/\bMarvel\b/i.test(text)) return 'Marvel';
  if (/\bDC Comics\b|\bDC Universe\b|\bBatman\b|\bSuperman\b|\bGotham\b/i.test(text)) return 'DC';
  if (/\bImage Comics\b/i.test(text)) return 'Image';
  if (/\bDark Horse\b/i.test(text)) return 'Dark Horse';
  if (/\bVertigo\b/i.test(text)) return 'Vertigo';
  if (/\bPanini\b/i.test(text)) return 'Panini';
  if (/\bPipoca\s*&\s*Nanquim\b/i.test(text)) return 'Pipoca & Nanquim';
  return null;
}

function normalizeComic(r, country) {
  const description = stripHtml(r.description) || null;
  const collects = extractCollects(description);
  const title = cleanTitle(r.trackName);
  const authors = String(r.artistName || '').split(/\s*[&,]\s*/).filter(Boolean).slice(0, 4);
  return {
    ol_key: null,
    apple_id: String(r.trackId),
    apple_country: country,
    media_type: 'comic',
    comic_format: inferComicFormat(title, collects, r.genres || []),
    publisher: inferPublisher(description, title),
    title,
    title_is_pt: country === 'br' && isPortuguese(r) ? 1 : 0,
    original_title: null,
    subtitle: null,
    authors,
    year: Number(String(r.releaseDate || '').slice(0, 4)) || null,
    pages: null,
    isbn: null,
    cover_id: null,
    collects,
    description: description ? description.slice(0, 2000) : null,
    subjects: ['Quadrinhos'],
    source: 'applebooks',
  };
}

const OTHER_LANG = /\b(der|die|das|und|mit|ein|eine|gegen|il|lo|la|gli|della|degli|macchina|umano|umana|le|les|des|une|dans|avec|el|los|las|del|una|con|pero)\b/g;
const PT_OR_EN = /\b(the|and|of|with|from|that|this|into|their|collects|issue|issues|nao|uma|com|sao|seu|sua|dos|das|mais|pela|pelo|edicao|edicoes|reune)\b/g;

function isPtOrEnComic(r) {
  const text = foldText(`${r.trackName || ''} ${stripHtml(r.description).slice(0, 500)}`);
  const keep = (text.match(PT_OR_EN) || []).length;
  const other = (text.match(OTHER_LANG) || []).length;
  if (!keep && other >= 2) return false;
  return keep >= other;
}

export async function searchAppleComics(query) {
  const compactQuery = String(query || '').replace(/\b(?:[A-Za-z]\.){2,}/g, (m) => m.replace(/\./g, ''));
  const words = foldText(compactQuery).split(' ').filter((w) => w.length >= 2);
  if (!words.length) return [];
  const [br, us] = await Promise.allSettled([
    search(query, null, 'br'),
    search(query, null, 'us'),
  ]);
  const raw = [
    ...(us.status === 'fulfilled' ? us.value.map((r) => [r, 'us']) : []),
    ...(br.status === 'fulfilled' ? br.value.map((r) => [r, 'br']) : []),
  ];
  const docs = [];
  for (const [r, country] of raw) {
    const genres = Array.isArray(r.genres) ? r.genres : [];
    if (!genres.some((g) => COMIC_GENRE_RE.test(g))) continue;
    if (!isPtOrEnComic(r)) continue;
    const doc = normalizeComic(r, country);
    const titleNoDots = doc.title.replace(/\b(?:[A-Za-z]\.){2,}/g, (m) => m.replace(/\./g, ''));
    const hay = ` ${foldText(`${doc.title} ${titleNoDots} ${doc.authors.join(' ')} ${doc.collects || ''}`)} `;
    if (!words.some((w) => hay.includes(` ${w} `))) continue;
    if (docs.some((d) => sameTitle(d.title, doc.title) && authorsMatch(d.authors, doc.authors))) continue;
    docs.push(doc);
    if (docs.length === 12) break;
  }
  return docs;
}

const lookup = (params, pace, country = 'br') => request('lookup', params, 7 * DAY, pace, country);
const lookupIsbn = async (isbn, pace) => {
  const isbn13 = isbn.length === 10 ? isbn10To13(isbn) : isbn;
  return isbn13 ? (await lookup({ isbn: isbn13 }, pace))[0] || null : null;
};

export async function findByIsbn(isbn) {
  const r = await lookupIsbn(isbn);
  return r ? normalize(r) : null;
}

// Endereço da capa, do identificador mais certo para o menos certo. `pace` roda antes de cada ida à rede.
export async function findArtwork({ appleId, country = 'br', isbn, title, authors = [] }, size, pace) {
  let found = null;
  if (appleId) [found] = await lookup({ id: appleId }, pace, country);
  if (!found && isbn) found = await lookupIsbn(isbn, pace);
  if (!found && title && authors.length) {
    found = (await search(`${title} ${authors[0]}`, pace, country)).find((r) => {
      const doc = normalize(r);
      return sameTitle(doc.title, title) && authorsMatch(doc.authors, authors);
    });
  }
  const url = found?.artworkUrl100;
  return url && ARTWORK_RE.test(url) ? url.replace(/\d+x\d+bb\.jpg$/, size === 'L' ? '1000x1000bb.jpg' : '400x400bb.jpg') : null;
}
