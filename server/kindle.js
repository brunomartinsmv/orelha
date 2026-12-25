// Importação dos destaques do Kindle (`My Clippings.txt`), em português ou inglês.
import { createHash, randomUUID } from 'node:crypto';
import { db, transaction } from './db.js';
import { HttpError, clampText } from './library/shared.js';
import { authorsMatch, foldText, sameTitle, titleKey } from './text.js';

const SEPARATOR = /^={6,}[ \t]*$/m;
const DETAILS = /^\s*-\s.*\|/;
const CLIPPING_LIMIT = /^<.*(limit|limite).*>$/is;

export function isKindleClippings(text) {
  if (!SEPARATOR.test(text)) return false;
  const [, details = ''] = text.replace(/\uFEFF/g, '').trimStart().split(/\r?\n/);
  return DETAILS.test(details);
}

// O autor vem no último par de parênteses: "Título (Edição) (Sobrenome, Nome;Outro, Nome)".
function splitTitleLine(line) {
  if (!line.endsWith(')')) return { title: line, authors: [] };
  let depth = 0;
  let open = -1;
  for (let i = line.length - 1; i >= 0; i--) {
    if (line[i] === ')') depth++;
    else if (line[i] === '(' && --depth === 0) { open = i; break; }
  }
  if (open <= 0) return { title: line, authors: [] };
  const authors = line.slice(open + 1, -1).split(';').map((name) => {
    const parts = name.split(',').map((p) => p.trim()).filter(Boolean);
    return parts.length === 2 ? `${parts[1]} ${parts[0]}` : name.trim();
  }).filter(Boolean);
  const title = line.slice(0, open).trim().normalize('NFC').replace(/\s*\([^()]*\b(?:edition|edição)\b[^()]*\)$/i, '');
  return { title: title || line, authors };
}

function parseRange(details, label) {
  const m = details.match(new RegExp(`(?:${label})\\s*(\\d+)(?:\\s*[-–]\\s*(\\d+))?`, 'i'));
  if (!m) return null;
  const start = Number(m[1]);
  // O formato antigo abrevia o fim: "Loc. 345-47" é 345 a 347.
  const end = m[2] ? Number(m[2].length < m[1].length ? m[1].slice(0, -m[2].length) + m[2] : m[2]) : start;
  return { start, end: Math.max(start, end) };
}

function kindOf(details) {
  const words = foldText(details.split('|')[0]);
  if (/\b(nota|note)\b/.test(words)) return 'note';
  if (/\b(marcador|bookmark)\b/.test(words)) return 'bookmark';
  if (/\b(destaque|highlight)\b/.test(words)) return 'highlight';
  return null;
}

export function parseClippings(text) {
  const highlights = [];
  let ignored = 0;
  for (const block of text.replace(/\uFEFF/g, '').split(new RegExp(SEPARATOR, 'gm'))) {
    if (!block.trim()) continue;
    const [heading, details = '', ...body] = block.trim().split(/\r?\n/);
    const quote = clampText(body.join('\n'), 5000);
    if (kindOf(details) !== 'highlight' || !quote || CLIPPING_LIMIT.test(quote)) { ignored++; continue; }
    const page = parseRange(details, 'página|page');
    const location = parseRange(details, 'posição|localização|location|loc\\.');
    highlights.push({
      heading: heading.trim(),
      ...splitTitleLine(heading.trim()),
      page: page?.start ?? null,
      location,
      text: quote,
      key: `kindle:${createHash('sha256')
        .update([titleKey(heading), location?.start ?? '', page?.start ?? '', quote].join('\u0000'))
        .digest('hex').slice(0, 40)}`,
    });
  }
  return { highlights, ignored };
}

// Quando o leitor estende um destaque, o Kindle grava outro e deixa o anterior no arquivo. Fica o mais longo.
export function mergeExtended(highlights) {
  const kept = [];
  for (const h of highlights) {
    const i = kept.findIndex((k) => k.location && h.location
      && k.location.start <= h.location.end && h.location.start <= k.location.end
      && (k.text.includes(h.text) || h.text.includes(k.text)));
    if (i < 0) { kept.push({ ...h, older: [] }); continue; }
    const prev = kept[i];
    const { older, ...prevHighlight } = prev;
    kept[i] = h.text.length >= prev.text.length
      ? { ...h, older: h.key === prev.key ? older : [...older, prevHighlight] }
      : { ...prev, older: [...older, h] };
  }
  return kept;
}

const isOwned = `(b.source IN ('manual', 'import')
  OR EXISTS (SELECT 1 FROM shelf s WHERE s.book_id = b.id) OR EXISTS (SELECT 1 FROM logs l WHERE l.book_id = b.id)
  OR EXISTS (SELECT 1 FROM quotes q WHERE q.book_id = b.id) OR EXISTS (SELECT 1 FROM list_items li WHERE li.book_id = b.id)
  OR EXISTS (SELECT 1 FROM collection_items ci WHERE ci.book_id = b.id)
  OR EXISTS (SELECT 1 FROM favorites f WHERE f.book_id = b.id)
  OR EXISTS (SELECT 1 FROM loans ln WHERE ln.book_id = b.id)
  OR EXISTS (SELECT 1 FROM progress p WHERE p.book_id = b.id)
  OR EXISTS (SELECT 1 FROM drops d WHERE d.book_id = b.id))`;

// Só associa quando há uma opção; em caso de dúvida devolve `ambiguous` e o leitor decide.
function findBook(books, { title, authors }) {
  const candidates = books.filter((b) => {
    if (!authors.length) return titleKey(b.title) === titleKey(title);
    return b.authors.length && authorsMatch(b.authors, authors)
      && (sameTitle(b.title, title) || (b.original_title && sameTitle(b.original_title, title)));
  });
  const pick = (list) => {
    if (list.length < 2) return list;
    const exact = list.filter((b) => titleKey(b.title) === titleKey(title));
    return exact.length ? exact : list;
  };
  const owned = pick(candidates.filter((b) => b.owned));
  if (owned.length) return owned.length === 1 ? { id: owned[0].id } : { ambiguous: true };
  const cached = pick(candidates.filter((b) => b.ol_key));
  return cached.length === 1 ? { id: cached[0].id } : {};
}

export function importKindle(text) {
  const { highlights, ignored } = parseClippings(text);
  if (!highlights.length) throw new HttpError(400, 'Não encontrei destaques em português ou inglês neste arquivo do Kindle.');
  const result = {
    format: 'Kindle', books_added: 0, logs_added: 0, quotes_added: 0, quotes_updated: 0, quotes_known: 0, skipped: ignored, ambiguous: [],
  };
  const byHeading = Map.groupBy(highlights, (h) => titleKey(h.heading));

  transaction(() => {
    const books = db.prepare(`SELECT b.id, b.title, b.original_title, b.authors, b.ol_key, ${isOwned} AS owned FROM books b`).all()
      .map((b) => ({ ...b, authors: JSON.parse(b.authors || '[]') }));
    const byKey = db.prepare('SELECT * FROM quotes WHERE source_key = ?');
    const dismissed = db.prepare('SELECT 1 FROM dismissed_quotes WHERE source_key = ?');
    const sameText = db.prepare('SELECT id FROM quotes WHERE book_id = ? AND text = ? AND source_key IS NULL LIMIT 1');

    for (const group of byHeading.values()) {
      const merged = mergeExtended(group);
      // Uma importação anterior já ligou estes destaques a um livro, mesmo que o título dele tenha sido editado.
      let bookId = group.map((h) => byKey.get(h.key)?.book_id).find(Boolean) || null;
      if (!bookId) {
        const found = findBook(books, group[0]);
        if (found.ambiguous) { result.ambiguous.push(group[0].title); continue; }
        bookId = found.id || null;
      }
      for (const h of merged) {
        if (byKey.get(h.key) || dismissed.get(h.key)) { result.quotes_known++; continue; }
        const shorter = h.older.map((o) => ({ ...o, row: byKey.get(o.key) })).find((o) => o.row);
        if (shorter) {
          // O trecho curto já está no caderno: troca pelo estendido, a menos que o leitor o tenha editado.
          if (shorter.row.text === shorter.text) {
            db.prepare('UPDATE quotes SET text = ?, page = COALESCE(?, page), source_key = ? WHERE id = ?').run(h.text, h.page, h.key, shorter.row.id);
            result.quotes_updated++;
          } else result.quotes_known++;
          continue;
        }
        if (!bookId) {
          bookId = `b_${randomUUID().slice(0, 12)}`;
          db.prepare(`INSERT INTO books (id, title, title_is_pt, authors, source) VALUES (?, ?, 1, ?, 'import')`)
            .run(bookId, h.title.slice(0, 300), JSON.stringify(h.authors));
          books.push({ id: bookId, title: h.title, original_title: null, authors: h.authors, ol_key: null, owned: 1 });
          result.books_added++;
        }
        const typed = sameText.get(bookId, h.text);
        if (typed) {
          db.prepare('UPDATE quotes SET source_key = ? WHERE id = ?').run(h.key, typed.id);
          result.quotes_known++;
          continue;
        }
        db.prepare('INSERT INTO quotes (book_id, text, page, source_key) VALUES (?, ?, ?, ?)').run(bookId, h.text, h.page, h.key);
        result.quotes_added++;
      }
    }
  });
  return result;
}
