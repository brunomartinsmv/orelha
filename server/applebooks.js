// Catálogo brasileiro da Apple Books (API de busca do iTunes, sem chave): acha livros nacionais que a
// Open Library não tem. Não informa páginas nem ISBN.
import { fetchJson } from './fetch-json.js';
import { authorsMatch, foldText, isbn10To13, sameTitle } from './text.js';

const API = 'https://itunes.apple.com';
const DAY = 24 * 3600_000;
const OPTIONS = { timeoutMs: 4000, retries: 0 };
const ID_RE = /^ap_(\d{1,15})$/;
const ARTWORK_RE = /^https:\/\/is\d+-ssl\.mzstatic\.com\/image\/thumb\/.+\/\d+x\d+bb\.jpg$/;

export const appleIdOf = (bookId) => String(bookId || '').match(ID_RE)?.[1] || null;

// O limite é de cerca de 20 chamadas por minuto. Ao estourar, a Apple responde 403 ou 429.
const COOL_DOWN_MS = 60_000;
let blockedUntil = 0;

async function request(path, params, ttl, pace) {
  const checkPause = () => {
    if (Date.now() < blockedUntil) throw new Error('Apple Books em pausa por limite de uso.');
  };
  const beforeFetch = async () => {
    checkPause();
    await pace?.();
    checkPause(); // outra busca pode ter estourado o limite durante a espera
  };
  try {
    const data = await fetchJson(`${API}/${path}?${new URLSearchParams({ ...params, country: 'br' })}`, ttl, { ...OPTIONS, beforeFetch });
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

const search = (term, pace) => request('search', { term, media: 'ebook', limit: '15' }, DAY, pace);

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

const lookup = (params, pace) => request('lookup', params, 7 * DAY, pace);
const lookupIsbn = async (isbn, pace) => {
  const isbn13 = isbn.length === 10 ? isbn10To13(isbn) : isbn;
  return isbn13 ? (await lookup({ isbn: isbn13 }, pace))[0] || null : null;
};

export async function findByIsbn(isbn) {
  const r = await lookupIsbn(isbn);
  return r ? normalize(r) : null;
}

// Endereço da capa, do identificador mais certo para o menos certo. `pace` roda antes de cada ida à rede.
export async function findArtwork({ appleId, isbn, title, authors = [] }, size, pace) {
  let found = null;
  if (appleId) [found] = await lookup({ id: appleId }, pace);
  if (!found && isbn) found = await lookupIsbn(isbn, pace);
  if (!found && title && authors.length) {
    found = (await search(`${title} ${authors[0]}`, pace)).find((r) => {
      const doc = normalize(r);
      return sameTitle(doc.title, title) && authorsMatch(doc.authors, authors);
    });
  }
  const url = found?.artworkUrl100;
  return url && ARTWORK_RE.test(url) ? url.replace(/\d+x\d+bb\.jpg$/, size === 'L' ? '1000x1000bb.jpg' : '400x400bb.jpg') : null;
}
