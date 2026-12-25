import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'orelha-catalogue-'));
process.env.ORELHA_DATA_DIR = dir;
process.env.ORELHA_NO_QUOTES = '1';
const { db } = await import('../server/db.js');
const { importHomeCatalogue } = await import('../scripts/import-home-catalogue.js');
const { home, profile, exportAll } = await import('../server/library.js');
after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

test('substitui demonstração, preserva dados pessoais e importa sem inventar histórico', async () => {
  db.exec(`INSERT INTO books (id, title, authors, cover_id) VALUES
    ('demo', 'Livro Físico', '["Uma Autora"]', 123),
    ('other-demo', 'Outro Exemplo', '["Outro Autor"]', NULL),
    ('personal', 'Meu Registro', '["Eu"]', NULL);
    INSERT INTO shelf (book_id, status, demo) VALUES ('demo','reading',1), ('other-demo','read',1), ('personal','read',0);
    INSERT INTO logs (book_id, rating, review, demo) VALUES ('demo',10,'Resenha fictícia',1), ('personal',8,'Minha resenha',0);
    INSERT INTO quotes (book_id, text, demo) VALUES ('demo','Exemplo',1), ('personal','Trecho pessoal',0);
    INSERT INTO favorites (slot,book_id,demo) VALUES (1,'demo',1), (2,'personal',0);`);
  const source = { books: [
    { row: 2, title: 'Livro Físico', authors: ['Uma Autora'], genre: 'Clássico', read: true, filed: true },
    { row: 3, title: 'Outro Livro', authors: ['Outra Autora'], genre: 'Fisica', read: false, filed: false },
  ] };
  const result = importHomeCatalogue(source);
  assert.equal(result.total, 2);
  assert.equal(result.books[0].book_id, 'demo');
  assert.equal(db.prepare("SELECT cover_id FROM books WHERE id = 'demo'").get().cover_id, 123);
  assert.equal(db.prepare("SELECT status FROM shelf WHERE book_id = 'demo'").get().status, 'read');
  assert.equal(db.prepare("SELECT owned_formats FROM shelf WHERE book_id = 'demo'").get().owned_formats, '["physical"]');
  assert.equal(db.prepare("SELECT owned_formats FROM shelf WHERE book_id = ?").get(result.books[1].book_id).owned_formats, '["physical"]');
  assert.deepEqual({ ...db.prepare("SELECT rating, review FROM logs WHERE book_id = 'personal'").get() }, { rating: 8, review: 'Minha resenha' });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM logs WHERE book_id = 'demo'").get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM quotes').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM favorites').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shelf').get().n, 3);
  const overview = await home();
  assert.equal(overview.has_books, true);
  assert.equal(overview.demo, false);
  assert.deepEqual(overview.reading, []);
  assert.deepEqual(overview.recent, []);
  assert.equal(profile().counts.books, 2);
  const exported = exportAll();
  assert.ok(exported.books.some((b) => b.title === 'Outro Livro' && b.subjects === '["Fisica"]'));
  assert.equal(exported.list_items.filter((i) => i.list_id === result.lists.atHome).length, 2);
  assert.equal(exported.list_items.filter((i) => i.list_id === result.lists.filed).length, 1);

  const before = exportAll();
  const again = importHomeCatalogue(source);
  assert.deepEqual(again, result);
  const afterImport = exportAll();
  delete before.exported_at; delete afterImport.exported_at;
  assert.deepEqual(afterImport, before);
});

test('catálogo inválido falha antes de alterar dados', () => {
  const before = exportAll();
  assert.throws(() => importHomeCatalogue({ books: [{ title: 'Incompleto' }] }), /inválido/);
  const afterImport = exportAll();
  delete before.exported_at; delete afterImport.exported_at;
  assert.deepEqual(afterImport, before);
});

test('preserva livros pessoais editados ou ligados a trechos, favoritos e listas e não colide coautores', () => {
  db.exec('DELETE FROM lists; DELETE FROM collections; DELETE FROM books;');
  db.exec(`
    INSERT INTO books (id, title, authors, subjects, source, user_edited) VALUES
      ('edited-only', 'Editado Sem Estante', '["Autora Um"]', '["Poesia"]', 'manual', 1),
      ('quoted-book', 'Com Trecho Pessoal', '["Autora Dois"]', '["Ensaio"]', 'openlibrary', 0),
      ('fav-book', 'Favorito Pessoal', '["Autora Três"]', '["Romance"]', 'openlibrary', 0),
      ('listed-book', 'Em Lista Pessoal', '["Autora Quatro"]', '["Contos"]', 'openlibrary', 0),
      ('single-ol', 'Obra Compartilhada', '["Autora Base"]', '["Ficção"]', 'openlibrary', 0);
    INSERT INTO shelf (book_id, status, liked, demo) VALUES
      ('quoted-book', 'reading', 1, 1),
      ('fav-book', 'dropped', 0, 1);
    INSERT INTO quotes (book_id, text, demo) VALUES ('quoted-book', 'Sublinhado real', 0);
    INSERT INTO favorites (slot, book_id, demo) VALUES (1, 'fav-book', 0);
    INSERT INTO lists (id, title, description, demo) VALUES (77, 'Minha Lista', 'Pessoal', 0);
    INSERT INTO list_items (list_id, book_id, position) VALUES (77, 'listed-book', 0);
  `);

  const catalogue = {
    books: [
      { row: 2, title: 'Editado Sem Estante', authors: ['Autora Um'], genre: 'Planilha', read: false, filed: false },
      { row: 3, title: 'Com Trecho Pessoal', authors: ['Autora Dois'], genre: 'Planilha', read: true, filed: false },
      { row: 4, title: 'Favorito Pessoal', authors: ['Autora Três'], genre: 'Planilha', read: true, filed: false },
      { row: 5, title: 'Em Lista Pessoal', authors: ['Autora Quatro'], genre: 'Planilha', read: false, filed: false },
      { row: 6, title: 'Obra Compartilhada', authors: ['Autora Base', 'Coautora B'], genre: 'Ciência', read: true, filed: false },
      { row: 7, title: 'Obra Compartilhada', authors: ['Autora Base', 'Coautora C'], genre: 'História', read: false, filed: false },
    ],
  };

  const first = importHomeCatalogue(catalogue);
  assert.equal(first.total, 6);

  // Metadados e estado de estante pessoais não foram sobrescritos.
  assert.deepEqual(JSON.parse(db.prepare("SELECT subjects FROM books WHERE id = 'edited-only'").get().subjects), ['Poesia']);
  assert.deepEqual(JSON.parse(db.prepare("SELECT subjects FROM books WHERE id = 'quoted-book'").get().subjects), ['Ensaio']);
  assert.deepEqual(JSON.parse(db.prepare("SELECT subjects FROM books WHERE id = 'fav-book'").get().subjects), ['Romance']);
  assert.deepEqual(JSON.parse(db.prepare("SELECT subjects FROM books WHERE id = 'listed-book'").get().subjects), ['Contos']);

  const quotedShelf = db.prepare("SELECT status, liked, owned_formats, demo FROM shelf WHERE book_id = 'quoted-book'").get();
  assert.deepEqual({ ...quotedShelf }, { status: 'reading', liked: 1, owned_formats: '["physical"]', demo: 0 });
  const favShelf = db.prepare("SELECT status, owned_formats, demo FROM shelf WHERE book_id = 'fav-book'").get();
  assert.deepEqual({ ...favShelf }, { status: 'dropped', owned_formats: '["physical"]', demo: 0 });

  // Dois livros com mesmo título e primeiro autor recebem IDs distintos e entram ambos na lista "Em casa".
  const idB = first.books[4].book_id;
  const idC = first.books[5].book_id;
  assert.notEqual(idB, idC);
  assert.equal(idB, 'single-ol');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM list_items WHERE list_id = ?').get(first.lists.atHome).n, 6);
  assert.equal(db.prepare('SELECT status FROM shelf WHERE book_id = ?').get(idB).status, 'read');
  assert.equal(db.prepare('SELECT status FROM shelf WHERE book_id = ?').get(idC).status, 'want');

  // Reimportação (inclusive com os coautores em ordem inversa) mantém os mesmos IDs e estado idempotente.
  const beforeSecond = exportAll();
  const second = importHomeCatalogue(catalogue);
  assert.deepEqual(second, first);
  const afterSecond = exportAll();
  delete beforeSecond.exported_at;
  delete afterSecond.exported_at;
  assert.deepEqual(afterSecond, beforeSecond);
});
