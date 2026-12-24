// Decide o que recomendar a partir do diário. Sem rede nem banco: library.js entrega os dados.
//
// Os assuntos da Open Library são sujos (Grande Sertão: Veredas é "Exhibitions"), então só contam os
// que caem nesta lista de gêneros. A ordem vai do mais específico ao mais amplo: é o gênero que define o livro.
// Os gêneros marcados como amplos vivem mal etiquetados (O Príncipe aparece como fantasia), então só valem
// para uma seleção quando duas etiquetas do livro concordam.
import { foldText } from './text.js';

export const GENRES = [
  ['magic-realism', 'Realismo mágico', 'magic realism', /magic(al)? realism|realismo m[aá]gico/i],
  ['dystopia', 'Distopias', 'dystopias', /dystopi|distopi|totalitarian|thoughtcrime/i],
  ['brazilian', 'Literatura brasileira', 'Brazilian fiction', /brazilian (fiction|literature|poetry|drama|short stories)|literatura brasileira|fic[cç][aã]o brasileira|^brasil(eira)?$/i],
  ['latin-american', 'Literatura latino-americana', 'Latin American fiction', /latin ?american (fiction|literature)|literatura latino/i],
  ['portuguese', 'Ficção em português', 'Portuguese fiction', /portuguese (fiction|literature)|literatura portuguesa|fic[cç][aã]o em portugu[eê]s/i],
  ['russian', 'Literatura russa', 'Russian literature', /russian (fiction|literature)|literatura russa/i],
  ['horror', 'Terror', 'horror', /^horror|horror (fiction|stories|tales|novels)|^terror$|fic[cç][aã]o de terror|contos de terror|literatura de terror|hist[oó]rias de terror/i, true],
  ['scifi', 'Ficção científica', 'science fiction', /science.?fiction|fic[cç][aã]o cient|ciencia.?ficci/i, true],
  ['fantasy', 'Fantasia', 'fantasy fiction', /^fantasy|fantasy fiction|^fantasia/i, true],
  ['mystery', 'Mistério', 'detective and mystery stories', /detective|\bmystery\b(?!\s+plays)|^mist[eé]rio/i, true],
  ['historical', 'Ficção histórica', 'historical fiction', /historical fiction|fic[cç][aã]o hist/i],
  ['psychological', 'Ficção psicológica', 'psychological fiction', /psychological fiction|fic[cç][aã]o psicol[oó]gica/i],
  ['poetry', 'Poesia', 'poetry', /^poetry|^poesia/i],
  ['short-stories', 'Contos', 'short stories', /short stories|^contos/i],
  ['graphic', 'Quadrinhos', 'graphic novels', /graphic novel|comic books|quadrinhos/i],
  ['romance', 'Romance', 'love stories', /love stories|romance fiction|^romance$/i],
  ['philosophy', 'Filosofia', 'philosophy', /^philosophy|^filosofia/i],
  ['biography', 'Biografias', 'biography', /^biography|autobiography|^biografia/i],
  ['history', 'História', 'world history', /^history$|world history|^hist[oó]ria$/i],
  ['science', 'Divulgação científica', 'popular science', /popular science|^science$|divulga[cç][aã]o cient[ií]fica/i],
  ['young-adult', 'Jovem adulto', 'young adult fiction', /young adult|juvenile fiction|^jovem adulto$/i],
].map(([id, label, query, pattern, broad = false]) => ({ id, label, query, pattern, broad }));

const GENRE_BY_ID = new Map(GENRES.map((g) => [g.id, g]));
export const genre = (id) => GENRE_BY_ID.get(id);

export const genresOf = (subjects = []) =>
  GENRES.filter((g) => subjects.some((s) => g.pattern.test(s))).map((g) => g.id);

// Etiquetas operacionais da Open Library que não devem aparecer em "Outros assuntos".
const TECHNICAL_SUBJECT = /^(?:nyt:|accessible books?$|protected daisy$|in library$|lending library$|overdrive$|internet archive(?:\s+wishlist)?$|open_syllabus(?:_project)?$|open library staff picks$|large type books?$|reading level[-:\s])/i;

export const isTechnicalSubject = (subject) => TECHNICAL_SUBJECT.test(String(subject ?? '').trim());

export const otherSubjectsOf = (subjects = []) =>
  subjects.filter((s) => !isTechnicalSubject(s) && !GENRES.some((g) => g.pattern.test(s)));

// O livro é mesmo desse gênero, e não só tem uma etiqueta perdida?
export function belongsTo(subjects = [], id) {
  const g = genre(id);
  if (!g) return false;
  return subjects.filter((s) => g.pattern.test(s)).length >= (g.broad ? 2 : 1);
}

const norm = (text = '') => foldText(text);
const withoutArticle = (title) => title.replace(/^(the|a|an|o|os|as|um|uma) /, '');
const wordCount = (text) => (text ? text.split(' ').length : 0);

// Quanto cada livro diz sobre o seu gosto: quem manda é a nota. 5 estrelas puxa para cima,
// 1 estrela e abandono para baixo; "quero ler" só dá um empurrãozinho.
function signal(book) {
  if (book.status === 'dropped') return -1;
  if (book.rating) return (book.rating - 6) / 4;
  return book.status === 'want' ? 0.3 : 0;
}

export function tasteProfile(books) {
  const totals = new Map();
  for (const book of books) {
    for (const id of genresOf(book.subjects)) totals.set(id, (totals.get(id) || 0) + signal(book));
  }
  const max = Math.max(1, ...[...totals.values()].map(Math.abs));
  return new Map([...totals].map(([id, value]) => [id, value / max]));
}

const isLoved = (book) => book.status !== 'dropped' && (book.rating || 0) >= 8;

// Livros que puxam uma seleção: os mais amados, com gêneros diferentes entre si. Muda a cada dia.
export function pickSeeds(books, { day = 0, count = 3 } = {}) {
  const ranked = books
    .map((book) => ({ ...book, genres: genresOf(book.subjects) }))
    .filter((book) => isLoved(book) && book.genres.length)
    .sort((a, b) => (b.rating || 0) - (a.rating || 0) || a.title.localeCompare(b.title));
  if (!ranked.length) return [];
  // Garante diversidade de gêneros antes do corte em 9: um gênero dominante não bloqueia os demais.
  const distinctGenres = new Set(ranked.map((b) => b.genres[0])).size;
  const maxPerGenre = Math.max(1, Math.ceil(9 / Math.min(count, distinctGenres)));
  const pool = [];
  const perGenre = new Map();
  for (const book of ranked) {
    const g = book.genres[0];
    const usedCount = perGenre.get(g) || 0;
    if (usedCount >= maxPerGenre) continue;
    perGenre.set(g, usedCount + 1);
    pool.push(book);
    if (pool.length === 9) break;
  }
  if (pool.length < 9) {
    const inPool = new Set(pool);
    for (const book of ranked) {
      if (inPool.has(book)) continue;
      pool.push(book);
      if (pool.length === 9) break;
    }
  }
  const rotated = pool.map((_, i) => pool[(i + day) % pool.length]);
  const used = new Set();
  const seeds = [];
  for (const book of rotated) {
    if (used.has(book.genres[0])) continue;
    used.add(book.genres[0]);
    seeds.push(book);
    if (seeds.length === count) break;
  }
  return seeds;
}

export function lovedAuthors(books, { day = 0, count = 5 } = {}) {
  const scores = new Map();
  for (const book of books) {
    const author = book.authors?.[0];
    if (author && isLoved(book)) scores.set(author, (scores.get(author) || 0) + signal(book));
  }
  const ranked = [...scores].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([author]) => author);
  return ranked.slice(0, count * 2).map((_, i, all) => all[(i + day) % all.length]).slice(0, count);
}

// O que nunca deve aparecer: guias, resumos, caixas e afins.
const NOT_A_BOOK = /study guide|sparknotes|cliffs ?notes|game secrets|companion to|^exploring |^meditations on |box(ed)? set|cole[cç][aã]o|collection|omnibus|trilog|summary of|resumo d|the complete |obras completas/i;
const FOR_KIDS = /juvenile|young adult|children|infantil|infanto/i;
const LOOKS_ENGLISH = /\b(the|of|and|with)\b/i;
// Catalogação de livraria: "AVENTURA (A) DE MIGUEL LITTÍN -(EURO 9.88)".
// Exige ao menos uma maiúscula latina para não rejeitar títulos em cirílico/CJK/árabe.
const DIRTY_TITLE = { test: (title) => /\beuro\b|\((a|o|as|os)\)/i.test(title) || /^(?=.*[A-ZÀ-Ú])[^a-zà-ú]{14,}$/.test(title) };

export function shelfIndex(books) {
  const titles = new Set();
  const stems = new Set();
  for (const book of books) {
    for (const title of [book.title, book.original_title]) {
      const n = norm(title);
      if (!n) continue;
      titles.add(n);
      const stem = withoutArticle(n);
      if (stem) stems.add(stem);
    }
  }
  return {
    ids: new Set(books.flatMap((b) => [b.id, b.ol_key]).filter(Boolean)),
    titles,
    stems,
    authors: new Set(books.flatMap((b) => b.authors || []).map(norm).filter(Boolean)),
  };
}

// Já lido com outra capa, volume da mesma série ou livro sobre um livro que você já tem.
function isOnShelfOrDerived(doc, shelf) {
  if (shelf.ids.has(doc.ol_key)) return true;
  const names = [doc.title, doc.original_title].map(norm).filter(Boolean);
  const sameAuthor = (doc.authors || []).some((a) => {
    const n = norm(a);
    return !!n && shelf.authors.has(n);
  });
  return names.some((name) => {
    const noArt = withoutArticle(name);
    if (shelf.titles.has(name) || (noArt && shelf.stems.has(noArt))) return true;
    for (const stem of shelf.stems) {
      const multiWord = wordCount(stem) >= 2 && stem.length >= 10;
      if (sameAuthor && stem.length >= 6 && noArt.startsWith(`${stem} `)) return true;
      if (!sameAuthor && multiWord && (noArt.startsWith(`${stem} `) || ` ${name} `.includes(` ${stem} `))) return true;
    }
    return false;
  }) || (sameAuthor && (doc.signals?.subjects || []).some((s) => {
    const k = withoutArticle(norm(s));
    return !!k && shelf.stems.has(k);
  }));
}

export function isWorthShowing(doc, shelf, taste = new Map()) {
  if (!doc.cover_id || NOT_A_BOOK.test(doc.title) || isOnShelfOrDerived(doc, shelf)) return false;
  const { avg = 0, count = 0, subjects = [] } = doc.signals || {};
  if (count >= 5 && avg < 3.6) return false;
  const readsForKids = (taste.get('young-adult') || 0) > 0;
  return readsForKids || !subjects.some((s) => FOR_KIDS.test(s));
}

function score(doc, taste, seedGenres = []) {
  const { avg = 0, count = 0, log = 0, subjects = [] } = doc.signals || {};
  const genres = genresOf(subjects);
  const seedMatch = genres.filter((id) => seedGenres.includes(id)).length;
  const tasteMatch = genres.reduce((sum, id) => sum + (taste.get(id) || 0), 0);
  const quality = count >= 10 ? (avg - 3.8) * 2 : 0;
  return seedMatch * 2 + tasteMatch + quality + Math.log10(log + 1) * 0.5 + (doc.title_is_pt ? 1 : 0);
}

// Melhores primeiro, no máximo `perAuthor` por autor, sem repetir o que outra seleção já mostrou.
export function rankRail(docs, {
  shelf, taste, seedGenres = [], seen = new Set(), perAuthor = 1, limit = 14,
  ptOnly = true, minLog = 0, requireSeedGenre = false, minSeedMatch = 0, excludeKnownAuthors = false, onlyKnownAuthors = false,
}) {
  const authorCount = new Map();
  const titles = new Set();
  const out = [];
  const ranked = docs
    .filter((doc) => isWorthShowing(doc, shelf, taste))
    .filter((doc) => !ptOnly || (doc.title_is_pt && !LOOKS_ENGLISH.test(doc.title)))
    .filter((doc) => (doc.signals?.log || 0) >= minLog)
    .filter((doc) => !requireSeedGenre || seedGenres.some((id) => belongsTo(doc.signals?.subjects, id)))
    .filter((doc) => seedGenres.filter((id) => belongsTo(doc.signals?.subjects, id)).length >= minSeedMatch)
    .map((doc) => ({ doc, value: score(doc, taste, seedGenres) }))
    .sort((a, b) => b.value - a.value);
  for (const { doc } of ranked) {
    const author = norm(doc.authors?.[0]);
    const title = norm(doc.title);
    if (seen.has(doc.ol_key) || (title && titles.has(title))) continue;
    if (excludeKnownAuthors && author && shelf.authors.has(author)) continue;
    if (onlyKnownAuthors && (!author || !shelf.authors.has(author))) continue;
    if (author && ((authorCount.get(author) || 0) >= perAuthor || title === author)) continue;
    if (author) authorCount.set(author, (authorCount.get(author) || 0) + 1);
    if (title) titles.add(title);
    seen.add(doc.ol_key);
    out.push(doc);
    if (out.length === limit) break;
  }
  return out;
}

// "Mais de Fulano": o que o autor tem em português, do mais lido ao menos lido, sem o próprio livro.
// Aqui o que você já leu continua: é a obra da pessoa, não uma sugestão.
export const sameAuthor = (a, b) => {
  const na = norm(a);
  const nb = norm(b);
  return !!na && na === nb;
};

export function authorRail(docs, { author, book, ptOnly = true, limit = 14 }) {
  // "Ano da Morte de Ricardo Reis, O" e "O ano da morte de Ricardo Reis" são o mesmo livro.
  const key = (title) => withoutArticle(norm(String(title || '').replace(/,\s*(o|a|os|as|the)$/i, '')));
  const seen = new Set([author, book?.title, book?.original_title].map(key).filter(Boolean));
  const out = [];
  for (const doc of docs) {
    const keys = [doc.title, doc.original_title].map(key).filter(Boolean);
    if (!doc.cover_id || NOT_A_BOOK.test(doc.title) || DIRTY_TITLE.test(doc.title) || keys.some((k) => seen.has(k))) continue;
    if (ptOnly && (!doc.title_is_pt || LOOKS_ENGLISH.test(doc.title))) continue;
    keys.forEach((k) => seen.add(k));
    out.push(doc);
    if (out.length === limit) break;
  }
  return out;
}
