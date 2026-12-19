// Empréstimos de exemplares físicos.
import { db, transaction } from '../db.js';
import {
  HttpError,
  asDate,
  clampText,
  hasActiveLoan,
  parseOwnedFormats,
  requireBook,
  today,
} from './shared.js';

export function presentLoan(row) {
  return {
    id: row.id,
    book_id: row.book_id,
    borrower: row.borrower,
    lent_on: row.lent_on,
    returned_on: row.returned_on ?? null,
    notes: row.notes ?? null,
    created_at: row.created_at,
  };
}

export function createLoan(bookId, body = {}) {
  const borrower = clampText(body.borrower, 120);
  if (!borrower) throw new HttpError(400, 'Informe para quem o livro foi emprestado.');
  const lentOn = body.lent_on !== undefined && body.lent_on !== null && body.lent_on !== '' ? asDate(body.lent_on) : today();
  const notes = clampText(body.notes, 500);
  return transaction(() => {
    const book = requireBook(bookId);
    if (!parseOwnedFormats(book.owned_formats).includes('physical')) {
      throw new HttpError(400, 'Marque a posse física antes de registrar um empréstimo.');
    }
    if (hasActiveLoan(bookId)) {
      throw new HttpError(409, 'Este exemplar já está emprestado.', { code: 'active_loan' });
    }
    const { lastInsertRowid } = db.prepare('INSERT INTO loans (book_id, borrower, lent_on, notes) VALUES (?, ?, ?, ?)')
      .run(bookId, borrower, lentOn, notes);
    return presentLoan(db.prepare('SELECT * FROM loans WHERE id = ?').get(lastInsertRowid));
  });
}

export function updateLoan(id, body = {}) {
  const existing = db.prepare('SELECT * FROM loans WHERE id = ?').get(id);
  if (!existing) throw new HttpError(404, 'Empréstimo não encontrado.');
  const borrower = body.borrower !== undefined ? clampText(body.borrower, 120) : existing.borrower;
  if (!borrower) throw new HttpError(400, 'Informe para quem o livro foi emprestado.');
  const lentOn = body.lent_on !== undefined ? asDate(body.lent_on) : existing.lent_on;
  if (!lentOn) throw new HttpError(400, 'Informe a data do empréstimo.');
  const notes = body.notes !== undefined ? clampText(body.notes, 500) : existing.notes;
  const returnedOn = body.returned_on !== undefined ? asDate(body.returned_on) : existing.returned_on;
  if (returnedOn && returnedOn < lentOn) {
    throw new HttpError(400, 'A devolução não pode ser antes da data do empréstimo.');
  }
  return transaction(() => {
    if (existing.returned_on !== null && returnedOn === null) {
      const book = requireBook(existing.book_id);
      if (!parseOwnedFormats(book.owned_formats).includes('physical')) {
        throw new HttpError(400, 'Marque a posse física antes de reabrir o empréstimo.');
      }
      const conflict = db.prepare('SELECT 1 FROM loans WHERE book_id = ? AND returned_on IS NULL AND id != ? LIMIT 1')
        .get(existing.book_id, id);
      if (conflict) throw new HttpError(409, 'Este exemplar já está emprestado.', { code: 'active_loan' });
    }
    db.prepare('UPDATE loans SET borrower = ?, lent_on = ?, returned_on = ?, notes = ? WHERE id = ?')
      .run(borrower, lentOn, returnedOn, notes, id);
    return presentLoan(db.prepare('SELECT * FROM loans WHERE id = ?').get(id));
  });
}

export function returnLoan(id, body = {}) {
  const existing = db.prepare('SELECT * FROM loans WHERE id = ?').get(id);
  if (!existing) throw new HttpError(404, 'Empréstimo não encontrado.');
  if (existing.returned_on) throw new HttpError(409, 'Este empréstimo já foi marcado como devolvido.');
  let returnedOn;
  if (body?.returned_on !== undefined && body.returned_on !== null && body.returned_on !== '') {
    returnedOn = asDate(body.returned_on);
    if (returnedOn < existing.lent_on) {
      throw new HttpError(400, 'A devolução não pode ser antes da data do empréstimo.');
    }
  } else {
    const nowDay = today();
    returnedOn = nowDay < existing.lent_on ? existing.lent_on : nowDay;
  }
  db.prepare('UPDATE loans SET returned_on = ? WHERE id = ?').run(returnedOn, id);
  return presentLoan(db.prepare('SELECT * FROM loans WHERE id = ?').get(id));
}

export function deleteLoan(id) {
  const existing = db.prepare('SELECT id FROM loans WHERE id = ?').get(id);
  if (!existing) throw new HttpError(404, 'Empréstimo não encontrado.');
  db.prepare('DELETE FROM loans WHERE id = ?').run(id);
}
