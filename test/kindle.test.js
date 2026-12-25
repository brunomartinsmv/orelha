import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'orelha-kindle-'));
process.env.ORELHA_DATA_DIR = dir;
process.env.ORELHA_NO_ENRICH = '1';

const { db } = await import('../server/db.js');
const lib = await import('../server/library.js');
const { importData } = await import('../server/importers.js');
const { isKindleClippings, parseClippings } = await import('../server/kindle.js');

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => db.exec('DELETE FROM books; DELETE FROM dismissed_quotes;'));

const file = (...clippings) => `\uFEFF${clippings.map((c) => `${c.join('\r\n')}\r\n==========\r\n`).join('\uFEFF')}`;
const TORTO = 'Torto Arado (Portuguese Edition) (Vieira Junior, Itamar)';
const pt = [TORTO, '- Seu destaque na página 23 | posição 345-347 | Adicionado: sábado, 3 de abril de 2021 10:12:33', '', 'Sobre a terra há de viver sempre o mais forte.'];
const en = ['The Dispossessed (Le Guin, Ursula K.)', '- Your Highlight on Location 1406-1407 | Added on Saturday, April 3, 2021 10:12:33 AM', '', 'You cannot buy the revolution.'];

test('lê destaques em português e inglês e separa página de posição', () => {
  const { highlights, ignored } = parseClippings(file(
    pt,
    [TORTO, '- Sua nota na posição 347 | Adicionado: sábado, 3 de abril de 2021 10:13:00', '', 'reler'],
    [TORTO, '- Seu marcador na posição 400 | Adicionado: sábado, 3 de abril de 2021 10:14:00', '', ''],
    en,
    ['Antigo (Autor)', '- Highlight Loc. 1345-47 | Added on Monday, May 2, 2011, 08:00 PM', '', 'Linha um\r\nlinha dois'],
    [TORTO, '- Seu destaque na posição 500-501 | Adicionado: domingo', '', '<Você atingiu o limite de recortes para este item>'],
  ));
  assert.equal(ignored, 3);
  assert.deepEqual(highlights.map((h) => [h.title, h.authors, h.page, h.location, h.text]), [
    ['Torto Arado', ['Itamar Vieira Junior'], 23, { start: 345, end: 347 }, 'Sobre a terra há de viver sempre o mais forte.'],
    ['The Dispossessed', ['Ursula K. Le Guin'], null, { start: 1406, end: 1407 }, 'You cannot buy the revolution.'],
    ['Antigo', ['Autor'], null, { start: 1345, end: 1347 }, 'Linha um\r\nlinha dois'.replace('\r', '')],
  ]);
});

test('ignora a edição no título e lê a posição em português europeu', () => {
  const heading = (edition) => `Grande Sertão: Veredas (${edition}) (Rosa, João Guimarães)`;
  const clip = (edition) => [heading(edition), '- O seu destaque na página 9 | localização 345-347 | Adicionado: domingo', '', 'Nonada.'];
  for (const edition of ['Nova edição', '51ª edição', 'Edição especial', '2nd Edition, Revised', 'Portuguese Edition']) {
    const [h] = parseClippings(file(clip(edition))).highlights;
    assert.deepEqual([h.title, h.location], ['Grande Sertão: Veredas', { start: 345, end: 347 }]);
  }
  const kept = parseClippings(file(['Contos (Volume 2) (Autor)', pt[1], '', 'Texto.'])).highlights[0];
  assert.equal(kept.title, 'Contos (Volume 2)');
  lib.createManualBook({ title: 'Grande Sertão: Veredas', authors: 'João Guimarães Rosa', status: 'read' });
  assert.equal(importData(file(clip('Nova edição'))).books_added, 0);
});

test('CSV com uma linha de sinais de igual não é tomado por arquivo do Kindle', () => {
  assert.equal(isKindleClippings('Title,My Review\n- item,"texto\n==========\nfim"'), false);
  assert.equal(isKindleClippings(file(pt)), true);
});

test('associa ao livro da estante, cria o que falta e não duplica nem após edição ou exclusão', () => {
  const book = lib.createManualBook({ title: 'Torto arado', authors: 'Itamar Vieira Junior', status: 'read' });
  const first = importData(file(pt, en));
  assert.deepEqual([first.format, first.quotes_added, first.books_added], ['Kindle', 2, 1]);
  const quote = lib.allQuotes().find((q) => q.book_id === book.id);
  assert.equal(quote.page, 23);
  const other = lib.allQuotes().find((q) => q.book_id !== book.id);
  assert.deepEqual(other.book.authors, ['Ursula K. Le Guin']);

  lib.updateQuote(quote.id, { text: 'Texto corrigido' });
  lib.deleteQuote(other.id);
  lib.updateBook(book.id, { title: 'Outro título' });
  const again = importData(file(pt, en));
  assert.deepEqual([again.quotes_added, again.books_added, again.quotes_known], [0, 0, 2]);
  assert.deepEqual(lib.allQuotes().map((q) => q.text), ['Texto corrigido']);
});

test('destaque estendido substitui o curto, mas não um trecho editado', () => {
  const long = [TORTO, '- Seu destaque na página 23 | posição 345-349 | Adicionado: domingo', '', `${pt[3]} E ponto.`];
  assert.equal(importData(file(pt, long)).quotes_added, 1);
  assert.equal(lib.allQuotes()[0].text, long[3]);

  db.exec('DELETE FROM books');
  importData(file(pt));
  assert.equal(importData(file(pt, long)).quotes_updated, 1);
  assert.deepEqual(lib.allQuotes().map((q) => q.text), [long[3]]);

  db.exec('DELETE FROM books');
  importData(file(pt));
  lib.updateQuote(lib.allQuotes()[0].id, { text: 'Meu recorte' });
  importData(file(pt, long));
  assert.deepEqual(lib.allQuotes().map((q) => q.text), ['Meu recorte']);
});

test('não escolhe entre dois livros iguais nem aceita arquivo sem destaques', () => {
  for (let i = 0; i < 2; i++) lib.createManualBook({ title: 'Torto Arado', authors: 'Itamar Vieira Junior', status: 'want' });
  const result = importData(file(pt));
  assert.deepEqual([result.ambiguous, result.quotes_added, result.books_added], [['Torto Arado'], 0, 0]);
  assert.throws(() => importData(file([TORTO, '- Seu marcador na posição 1 | Adicionado: hoje', '', ''])), { status: 400 });
});

test('mesmo título de outro autor vira outro livro, e trecho já digitado não se repete', () => {
  const homonym = lib.createManualBook({ title: 'Torto Arado', authors: 'Outra Pessoa', status: 'read' });
  importData(file(pt));
  assert.notEqual(lib.allQuotes()[0].book_id, homonym.id);

  db.exec('DELETE FROM books');
  const book = lib.createManualBook({ title: 'Torto Arado', authors: 'Itamar Vieira Junior', status: 'read' });
  lib.addQuote(book.id, { text: pt[3] });
  assert.equal(importData(file(pt)).quotes_added, 0);
  assert.equal(lib.allQuotes().length, 1);
});

test('backup JSON leva a origem dos trechos e os apagados', () => {
  importData(file(pt, en));
  const kept = lib.allQuotes().find((q) => q.page === 23);
  lib.deleteQuote(lib.allQuotes().find((q) => q.id !== kept.id).id);
  const backup = JSON.stringify(lib.exportAll());
  lib.updateQuote(kept.id, { text: 'Editado depois do backup' });
  importData(backup);
  assert.deepEqual(lib.allQuotes().map((q) => q.text), ['Editado depois do backup']);

  db.exec('DELETE FROM books; DELETE FROM dismissed_quotes;');
  importData(backup);
  assert.equal(importData(file(pt, en)).quotes_added, 0);
});

test('vincula destaque a livro manual sem estante e preserva página ao estender destaque sem página', () => {
  const manual = lib.createManualBook({ title: 'Torto Arado', authors: 'Itamar Vieira Junior' });
  const res = importData(file(pt));
  assert.equal(res.books_added, 0);
  assert.equal(res.quotes_added, 1);
  assert.equal(lib.allQuotes()[0].book_id, manual.id);
  assert.equal(lib.allQuotes()[0].page, 23);

  const extendedNoPage = [TORTO, '- Seu destaque na posição 345-349 | Adicionado: domingo', '', `${pt[3]} E ponto final.`];
  const updated = importData(file(pt, extendedNoPage));
  assert.equal(updated.quotes_updated, 1);
  const quote = lib.allQuotes()[0];
  assert.equal(quote.text, extendedNoPage[3]);
  assert.equal(quote.page, 23);
});
