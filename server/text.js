// Utilitários compartilhados de normalização Unicode-safe, ISBN e validação de chaves externas.

export const OL_WORK_RE = /^OL\d+W$/;
export const OL_EDITION_RE = /^OL\d+M$/;
export const OL_SERIES_RE = /^OL\d+L$/;

export const isValidOlWorkKey = (v) => typeof v === 'string' && OL_WORK_RE.test(v);

export function safeOlWorkKey(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return OL_WORK_RE.test(s) ? s : null;
}

// Remove diacríticos apenas sobre letras latinas, preservando alfabetos não-latinos
// (cirílico, CJK, árabe, grego etc.) em vez de reduzi-los a string vazia.
export const foldText = (s) => String(s || '')
  .normalize('NFD')
  .replace(/(\p{Script=Latin})[\u0300-\u036f]+/gu, '$1')
  .normalize('NFC')
  .toLowerCase()
  .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
  .trim();

// Chave de identidade para títulos/autores: unifica NFC/NFD preservando acentos e marcas
// que distinguem palavras (ex.: Vovó vs Vovô, パン vs バン).
export const titleKey = (s) => String(s || '')
  .normalize('NFC')
  .toLowerCase()
  .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
  .trim();

// Versão compacta sem espaços (substitui regex ASCII-only em openlibrary.js e quotations.js).
export const compactKey = (s) => foldText(s).replace(/\s+/g, '');

export function titlePrefixKey(title, { preserveAccents = false } = {}) {
  const keyFn = preserveAccents ? titleKey : foldText;
  return keyFn(String(title || '').split(/[:(]/)[0]) || keyFn(title);
}

// Evita fundir volumes distintos como "Coleção: Volume I" e "Coleção: Volume II",
// mas casa "Duna" com "Duna: Livro 1" quando apenas um dos dois tem subtítulo.
export function sameTitle(a, b, { preserveAccents = false } = {}) {
  const keyFn = preserveAccents ? titleKey : foldText;
  const na = keyFn(a);
  const nb = keyFn(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const pa = keyFn(String(a).split(/[:(]/)[0]);
  const pb = keyFn(String(b).split(/[:(]/)[0]);
  if (!pa || pa !== pb) return false;
  return na === pa || nb === pb;
}

// Goodreads exporta ISBN como ="9781234567890".
export function cleanIsbn(v) {
  const s = String(v || '').replace(/[^\dXx]/g, '').toUpperCase();
  return /^(97[89]\d{10}|\d{9}[\dX])$/.test(s) ? s : null;
}

function hasValidIsbn10Check(isbn10) {
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += Number(isbn10[i]) * (10 - i);
  const check = (11 - (sum % 11)) % 11;
  const expected = check === 10 ? 'X' : String(check);
  return isbn10[9] === expected;
}

export function isbn10To13(isbn10) {
  if (typeof isbn10 !== 'string' || !/^\d{9}[\dX]$/.test(isbn10)) return null;
  if (!hasValidIsbn10Check(isbn10)) return null;
  const body = `978${isbn10.slice(0, 9)}`;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += Number(body[i]) * (i % 2 === 0 ? 1 : 3);
  }
  const check = (10 - (sum % 10)) % 10;
  return `${body}${check}`;
}

// Chave canônica para deduplicar a mesma edição quando uma fonte tem ISBN-10 válido e outra ISBN-13.
export function isbnCanonicalKey(v) {
  const cleaned = cleanIsbn(v);
  if (!cleaned) return null;
  return cleaned.length === 10 ? (isbn10To13(cleaned) || cleaned) : cleaned;
}

const AUTHOR_SUFFIXES = new Set(['jr', 'sr', 'junior', 'filho', 'neto', 'sobrinho', 'ii', 'iii', 'iv']);

export function normalizeAuthorParts(raw) {
  let text = String(raw || '').trim();
  if (!text) return null;
  // Trata nomes invertidos da Open Library ("Márquez, Gabriel García") sem inverter sufixos ("King, Jr.").
  const commaParts = text.split(',').map((p) => p.trim()).filter(Boolean);
  if (commaParts.length === 2) {
    const secondTokens = foldText(commaParts[1]).split(' ').filter(Boolean);
    const secondIsSuffix = secondTokens.length > 0 && secondTokens.every((t) => AUTHOR_SUFFIXES.has(t));
    text = secondIsSuffix ? commaParts[0] : `${commaParts[1]} ${commaParts[0]}`;
  }
  const tokens = foldText(text).split(' ').filter(Boolean);
  while (tokens.length > 1 && AUTHOR_SUFFIXES.has(tokens.at(-1))) tokens.pop();
  if (!tokens.length) return null;
  return {
    full: tokens.join(' '),
    tokens,
    first: tokens.length > 1 ? tokens[0] : '',
    surname: tokens.at(-1),
  };
}

export function authorsMatch(candidateAuthors, expectedAuthors) {
  const expected = (expectedAuthors || []).map(normalizeAuthorParts).filter(Boolean);
  if (!expected.length) return true;
  const candidates = (candidateAuthors || []).map(normalizeAuthorParts).filter(Boolean);
  if (!candidates.length) return false;
  const isSubset = (small, big) => small.every((t) => t.length <= 2 || big.includes(t));
  for (const c of candidates) {
    for (const e of expected) {
      if (c.full === e.full) return true;
      if (c.surname.length >= 3 && c.surname === e.surname) {
        if (!c.first || !e.first) return true;
        if (c.first[0] === e.first[0]) return true;
        if (isSubset(c.tokens, e.tokens) || isSubset(e.tokens, c.tokens)) return true;
      }
    }
  }
  return false;
}
