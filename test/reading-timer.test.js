import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clockText, createTimer, durationText, elapsedMs } from '../public/app/timer.js';
import { applyBookOp } from '../public/app/sync.js';

const dir = mkdtempSync(join(tmpdir(), 'orelha-timer-'));
process.env.ORELHA_DATA_DIR = dir;
process.env.ORELHA_NO_ENRICH = '1';

// Banco no formato da 1.3.0, para conferir a migração.
const old = new DatabaseSync(join(dir, 'orelha.sqlite'));
old.exec(`
  CREATE TABLE books (id TEXT PRIMARY KEY, ol_key TEXT UNIQUE, title TEXT NOT NULL, title_is_pt INTEGER NOT NULL DEFAULT 0,
    original_title TEXT, subtitle TEXT, authors TEXT NOT NULL DEFAULT '[]', year INTEGER, pages INTEGER, isbn TEXT, cover_id INTEGER,
    cover_isbn TEXT, cover_file TEXT, color TEXT, description TEXT, subjects TEXT NOT NULL DEFAULT '[]',
    source TEXT NOT NULL DEFAULT 'openlibrary', user_edited INTEGER NOT NULL DEFAULT 0, details_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE progress (id INTEGER PRIMARY KEY AUTOINCREMENT, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    page INTEGER NOT NULL, on_day TEXT NOT NULL, demo INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE quotes (id INTEGER PRIMARY KEY AUTOINCREMENT, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    text TEXT NOT NULL, page INTEGER, demo INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));
  INSERT INTO books (id, title) VALUES ('velho', 'Livro antigo');
  INSERT INTO progress (book_id, page, on_day) VALUES ('velho', 10, '2026-01-01');
  INSERT INTO quotes (book_id, text) VALUES ('velho', 'Trecho antigo');
  PRAGMA user_version = 1;
`);
old.close();

const { db } = await import('../server/db.js');
const lib = await import('../server/library.js');
const { importData } = await import('../server/importers.js');

const migrated = {
  progress: { ...db.prepare('SELECT page, start_page, duration_seconds, created_at FROM progress').get() },
  quote: { ...db.prepare('SELECT text, source_key FROM quotes').get() },
  version: db.prepare('PRAGMA user_version').get().user_version,
};

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => db.exec('DELETE FROM books; DELETE FROM settings; DELETE FROM sync_ops;'));

const newBook = () => lib.createManualBook({ title: 'Livro', authors: 'Autora', pages: 200, status: 'reading' });

test('a migração preserva progresso e trechos de um banco da 1.3.0', () => {
  assert.deepEqual(migrated, {
    progress: { page: 10, start_page: null, duration_seconds: null, created_at: null },
    quote: { text: 'Trecho antigo', source_key: null },
    version: 4,
  });
});

test('cronômetro vem desligado e, desligado, não aparece em lugar nenhum', async () => {
  const book = newBook();
  lib.addProgress(book.id, { page: 30, start_page: 0, duration_seconds: 3600, on_day: '2026-03-01' });
  assert.equal(lib.profile().reading_timer, false);
  assert.equal((await lib.bookPage(book.id)).reading_time, null);
  assert.equal(lib.stats({ year: '2026' }).reading_time, null);
  lib.updateSettings({ reading_timer: true });
  assert.equal(lib.profile().reading_timer, true);
  assert.equal((await lib.bookPage(book.id)).reading_time.seconds, 3600);
  assert.throws(() => lib.updateSettings({ reading_timer: 'sim' }), { status: 400 });
  lib.updateSettings({ reading_timer: false });
  assert.equal(lib.profile().reading_timer, false);
});

test('grava página e duração juntas, ou nada, e o reenvio não repete a sessão', () => {
  const book = newBook();
  const body = { page: 40, start_page: 10, duration_seconds: 1800, op_id: 'sessao-1' };
  assert.equal(lib.addProgress(book.id, body).current_page, 40);
  lib.addProgress(book.id, body);
  assert.deepEqual(db.prepare('SELECT page, start_page, duration_seconds FROM progress').all().map((r) => ({ ...r })),
    [{ page: 40, start_page: 10, duration_seconds: 1800 }]);

  for (const bad of [{ duration_seconds: 0 }, { duration_seconds: 86_401 }, { duration_seconds: 60, start_page: -1 }, { duration_seconds: 60, page: 201 }]) {
    assert.throws(() => lib.addProgress(book.id, { page: 50, ...bad }), { status: 400 });
  }
  assert.throws(() => lib.addProgress(book.id, { page: 50, duration_seconds: 60, expected: { current_page: 1 } }), { status: 409 });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM progress').get().n, 1);
  assert.equal(lib.getBookRow(book.id).current_page, 40);
});

test('ritmo ignora registros manuais e respeita o ano, mesmo sem livro terminado', () => {
  lib.updateSettings({ reading_timer: true });
  const book = newBook();
  lib.addProgress(book.id, { page: 30, start_page: 0, duration_seconds: 3600, on_day: '2025-12-31' });
  lib.addProgress(book.id, { page: 100, on_day: '2026-01-01' });
  lib.addProgress(book.id, { page: 110, start_page: 100, duration_seconds: 1800, on_day: '2026-01-02' });
  const stats = lib.stats({ year: '2026' });
  assert.equal(stats.books, 0);
  assert.deepEqual(stats.years, [2026, 2025]);
  assert.deepEqual(stats.reading_time, { sessions: 1, seconds: 1800, pages: 10, pages_per_hour: 20 });
  assert.equal(lib.stats({ year: 'all' }).reading_time.seconds, 5400);
});

test('encerrar o cronômetro de um livro já lido não o devolve para Lendo', () => {
  const book = newBook();
  lib.createLog(book.id, { finished_on: null });
  const payload = { page: 200, start_page: 150, duration_seconds: 900 };
  assert.equal(lib.addProgress(book.id, payload).status, 'read');
  const shelf = { id: book.id, status: 'read', current_page: null };
  assert.equal(applyBookOp(shelf, { kind: 'progress', book_id: book.id, payload }), shelf);
  assert.equal(applyBookOp(shelf, { kind: 'progress', book_id: book.id, payload: { page: 5 } }).status, 'reading');
});

test('backup JSON leva sessões e a opção, sem duplicar ao restaurar', () => {
  lib.updateSettings({ reading_timer: true });
  const book = newBook();
  lib.addProgress(book.id, { page: 30, start_page: 5, duration_seconds: 600, on_day: '2026-03-01' });
  const backup = JSON.stringify(lib.exportAll());
  importData(backup);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM progress').get().n, 1);
  db.exec('DELETE FROM books; DELETE FROM settings;');
  importData(backup);
  assert.equal(lib.profile().reading_timer, true);
  assert.deepEqual({ ...db.prepare('SELECT start_page, duration_seconds FROM progress').get() }, { start_page: 5, duration_seconds: 600 });
});

test('a sessão sobrevive a recarga, soma pausas e avisa as outras abas', () => {
  const data = new Map();
  const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: (k) => data.delete(k) };
  const target = new EventTarget();
  let now = 1_000_000;
  const open = () => createTimer({ storage, target, now: () => now });

  const timer = open();
  timer.start({ id: 'a', title: 'A', current_page: 12 });
  now += 60_000;
  timer.pause();
  now += 500_000;
  const reloaded = open();
  assert.equal(elapsedMs(reloaded.get(), now), 60_000);
  reloaded.resume();
  now += 30_000;
  assert.equal(elapsedMs(reloaded.get(), now), 90_000);
  assert.equal(reloaded.start({ id: 'b', title: 'B' }).book_id, 'a');
  assert.equal(reloaded.get().start_page, 12);
  assert.equal(elapsedMs(reloaded.get(), now - 999_999), 60_000);

  const seen = [];
  timer.subscribe((s) => seen.push(s));
  reloaded.clear();
  target.dispatchEvent(Object.assign(new Event('storage'), { key: 'orelha.timer' }));
  assert.deepEqual(seen, [null]);
  data.set('orelha.timer', '{quebrado');
  assert.equal(timer.get(), null);
});

test('com o armazenamento cheio, a sessão segue na memória até a próxima gravação', () => {
  let full = true;
  const data = new Map();
  const storage = {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => { if (full) throw new Error('QuotaExceededError'); data.set(k, v); },
    removeItem: (k) => data.delete(k),
  };
  let now = 1_000;
  const timer = createTimer({ storage, target: new EventTarget(), now: () => now });
  timer.start({ id: 'a', title: 'A' });
  now += 60_000;
  assert.equal(elapsedMs(timer.pause(), now), 60_000);
  assert.equal(timer.get().running_since, null);
  full = false;
  timer.resume();
  assert.equal(JSON.parse(data.get('orelha.timer')).book_id, 'a');
  timer.clear();
  assert.equal(timer.get(), null);
});

test('sessão presa na memória cede ao que outra aba gravou', () => {
  let full = false;
  const data = new Map();
  const storage = {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => { if (full) throw new Error('QuotaExceededError'); data.set(k, v); },
    removeItem: (k) => data.delete(k),
  };
  const targets = [new EventTarget(), new EventTarget()];
  const [first, second] = targets.map((target) => createTimer({ storage, target }));
  first.start({ id: 'a', title: 'A' });
  full = true;
  first.pause();
  second.clear();
  targets[0].dispatchEvent(Object.assign(new Event('storage'), { key: 'orelha.timer' }));
  assert.equal(first.get(), null);
});

test('com o acesso ao armazenamento bloqueado, o cronômetro funciona só na memória', (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('SecurityError'); } });
  t.after(() => (original ? Object.defineProperty(globalThis, 'localStorage', original) : delete globalThis.localStorage));
  const timer = createTimer({ target: new EventTarget() });
  timer.start({ id: 'a', title: 'A' });
  assert.equal(timer.pause().running_since, null);
  assert.equal(timer.get().book_id, 'a');
});

test('formata relógio e duração', () => {
  assert.deepEqual([0, 65_000, 3_725_000].map(clockText), ['00:00', '01:05', '1:02:05']);
  assert.deepEqual([5, 1800, 3600, 5400, 3599].map(durationText), ['1 min', '30 min', '1 h', '1 h 30 min', '1 h']);
});
