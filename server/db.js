import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const DATA_DIR = process.env.ORELHA_DATA_DIR || join(import.meta.dirname, '..', 'data');
export const COVERS_DIR = join(DATA_DIR, 'covers');
mkdirSync(COVERS_DIR, { recursive: true });

export const db = new DatabaseSync(join(DATA_DIR, 'orelha.sqlite'));

const SCHEMA_VERSION = 6;

db.exec(`
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
`);

for (let attempt = 0; attempt < 5; attempt++) {
  if (db.prepare('PRAGMA journal_mode').get().journal_mode === 'wal') break;
  try {
    db.exec('PRAGMA journal_mode = WAL');
    break;
  } catch (err) {
    if (err?.errcode !== 5 || attempt === 4) throw err;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
  }
}

let txDepth = 0;

export function transaction(fn) {
  const outer = txDepth === 0;
  const sp = outer ? null : `sp_${txDepth}`;
  db.exec(outer ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
  txDepth++;
  try {
    const result = fn();
    db.exec(outer ? 'COMMIT' : `RELEASE SAVEPOINT ${sp}`);
    return result;
  } catch (err) {
    try {
      db.exec(outer ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
    } catch { /* SQLite pode já ter revertido a transação */ }
    throw err;
  } finally {
    txDepth--;
  }
}

const currentVersion = db.prepare('PRAGMA user_version').get().user_version;

if (currentVersion < SCHEMA_VERSION) {
  transaction(() => {
    if (db.prepare('PRAGMA user_version').get().user_version >= SCHEMA_VERSION) return;
    db.exec(`
-- Metadados de livro. Resultados de busca também ficam aqui, como cache:
-- um livro só "é seu" quando tem linha em shelf ou logs.
CREATE TABLE IF NOT EXISTS books (
  id TEXT PRIMARY KEY,
  ol_key TEXT UNIQUE,
  title TEXT NOT NULL,
  title_is_pt INTEGER NOT NULL DEFAULT 0,
  original_title TEXT,
  subtitle TEXT,
  authors TEXT NOT NULL DEFAULT '[]',
  year INTEGER,
  pages INTEGER,
  isbn TEXT,
  cover_id INTEGER,
  cover_isbn TEXT,
  cover_file TEXT,
  color TEXT,
  description TEXT,
  subjects TEXT NOT NULL DEFAULT '[]',
  media_type TEXT NOT NULL DEFAULT 'book' CHECK (media_type IN ('book','comic')),
  comic_format TEXT CHECK (comic_format IS NULL OR comic_format IN ('issue','tpb','hardcover','omnibus','graphic_novel','manga','series')),
  publisher TEXT,
  series_name TEXT,
  series_year INTEGER,
  issue_number TEXT,
  issues_count INTEGER,
  current_issue INTEGER,
  collects TEXT,
  credits_json TEXT,
  characters TEXT NOT NULL DEFAULT '[]',
  universe TEXT,
  gcd_series_id INTEGER,
  gcd_issue_id INTEGER,
  source TEXT NOT NULL DEFAULT 'openlibrary',
  user_edited INTEGER NOT NULL DEFAULT 0,
  details_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS books_isbn ON books(isbn);

CREATE TABLE IF NOT EXISTS shelf (
  book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
  status TEXT CHECK (status IN ('want','reading','read','dropped')),
  liked INTEGER NOT NULL DEFAULT 0,
  current_page INTEGER,
  started_on TEXT,
  owned_formats TEXT NOT NULL DEFAULT '[]',
  demo INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS shelf_status ON shelf(status);

CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  finished_on TEXT,
  started_on TEXT,
  rating INTEGER CHECK (rating BETWEEN 1 AND 10), -- meias estrelas: 1 = ½, 10 = 5
  review TEXT,
  spoilers INTEGER NOT NULL DEFAULT 0,
  reread INTEGER NOT NULL DEFAULT 0,
  format TEXT CHECK (format IN ('paper','ebook','audio')),
  import_key TEXT UNIQUE,
  demo INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);
CREATE INDEX IF NOT EXISTS logs_book ON logs(book_id);
CREATE INDEX IF NOT EXISTS logs_finished ON logs(finished_on);

CREATE TABLE IF NOT EXISTS progress (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  page INTEGER NOT NULL,
  on_day TEXT NOT NULL,
  start_page INTEGER,       -- só em sessões cronometradas
  duration_seconds INTEGER, -- idem
  demo INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
);
CREATE INDEX IF NOT EXISTS progress_day ON progress(on_day);
CREATE INDEX IF NOT EXISTS progress_book_day ON progress(book_id, on_day, id);

CREATE TABLE IF NOT EXISTS quotes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  page INTEGER,
  source_key TEXT, -- origem no Kindle; não muda quando o trecho é editado
  demo INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS quotes_book ON quotes(book_id);

-- Destaques importados que o leitor apagou: uma nova importação não os traz de volta.
CREATE TABLE IF NOT EXISTS dismissed_quotes (source_key TEXT PRIMARY KEY);

CREATE TABLE IF NOT EXISTS lists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT,
  ranked INTEGER NOT NULL DEFAULT 0,
  demo INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS list_items (
  list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  PRIMARY KEY (list_id, book_id)
);
CREATE INDEX IF NOT EXISTS list_items_book ON list_items(book_id);

CREATE TABLE IF NOT EXISTS collections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  external_key TEXT UNIQUE,
  author TEXT,
  dismissed_keys TEXT NOT NULL DEFAULT '[]',
  demo INTEGER NOT NULL DEFAULT 0,
  checked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS collection_items (
  collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  volume_label TEXT,
  volume_key TEXT,
  PRIMARY KEY (collection_id, book_id)
);
CREATE INDEX IF NOT EXISTS collection_items_book ON collection_items(book_id);

CREATE TABLE IF NOT EXISTS favorites (
  slot INTEGER PRIMARY KEY CHECK (slot BETWEEN 1 AND 4),
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  demo INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS drops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  dropped_on TEXT,
  demo INTEGER NOT NULL DEFAULT 0,
  created_at TEXT
);
CREATE INDEX IF NOT EXISTS drops_book ON drops(book_id);
CREATE INDEX IF NOT EXISTS drops_date ON drops(dropped_on);

CREATE TABLE IF NOT EXISTS loans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  borrower TEXT NOT NULL,
  lent_on TEXT NOT NULL,
  returned_on TEXT,
  notes TEXT,
  demo INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS loans_book ON loans(book_id);
CREATE UNIQUE INDEX IF NOT EXISTS loans_active_book ON loans(book_id) WHERE returned_on IS NULL;

CREATE TABLE IF NOT EXISTS api_cache (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS api_cache_expires ON api_cache(expires_at);

CREATE TABLE IF NOT EXISTS sync_ops (
  op_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  book_id TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS sync_ops_created ON sync_ops(created_at);

CREATE TABLE IF NOT EXISTS reading_guides (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT UNIQUE,
  title TEXT NOT NULL,
  subtitle TEXT,
  description TEXT,
  publisher TEXT,
  creator TEXT,
  characters TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'manual',
  demo INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS reading_guide_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guide_id INTEGER NOT NULL REFERENCES reading_guides(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  arc TEXT,
  arc_order INTEGER NOT NULL DEFAULT 0,
  series_name TEXT NOT NULL,
  series_year INTEGER,
  issue_number TEXT NOT NULL,
  title TEXT,
  collected_in TEXT,
  optional INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  book_id TEXT REFERENCES books(id) ON DELETE SET NULL,
  read_at TEXT,
  rating INTEGER CHECK (rating BETWEEN 1 AND 10),
  gcd_series_id INTEGER,
  gcd_issue_id INTEGER
);
CREATE INDEX IF NOT EXISTS reading_guide_items_guide ON reading_guide_items(guide_id, position);
CREATE INDEX IF NOT EXISTS reading_guide_items_read ON reading_guide_items(read_at);
CREATE INDEX IF NOT EXISTS reading_guide_items_book ON reading_guide_items(book_id);

-- Leituras do Komga já aplicadas. target é 'item:<id>' (edição de guia) ou 'book:<id>'.
CREATE TABLE IF NOT EXISTS komga_reads (
  komga_book_id TEXT NOT NULL,
  target TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (komga_book_id, target)
);
`);

  // Se `drops` foi criada com `dropped_on` ou `created_at` NOT NULL, recria permitindo NULL
  // para distinguir eventos explícitos dos migrados/legados sem timestamp próprio.
  const dropCols = db.prepare('PRAGMA table_info(drops)').all();
  if (dropCols.some((c) => (c.name === 'dropped_on' || c.name === 'created_at') && c.notnull)) {
    transaction(() => {
      db.exec(`
        DROP TABLE IF EXISTS drops_new;
        CREATE TABLE drops_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          dropped_on TEXT,
          demo INTEGER NOT NULL DEFAULT 0,
          created_at TEXT
        );
        INSERT INTO drops_new (id, book_id, dropped_on, demo, created_at)
          SELECT id, book_id, dropped_on, demo, created_at FROM drops;
        DROP TABLE drops;
        ALTER TABLE drops_new RENAME TO drops;
        CREATE INDEX IF NOT EXISTS drops_book ON drops(book_id);
        CREATE INDEX IF NOT EXISTS drops_date ON drops(dropped_on);
      `);
    });
  }

  // Migra eventuais datas gravadas em `shelf.dropped_on` com `created_at = NULL` (sem fabricar horário do evento).
  const shelfColumns = db.prepare('PRAGMA table_info(shelf)').all().map((c) => c.name);
  if (!shelfColumns.includes('owned_formats')) {
    db.exec(`ALTER TABLE shelf ADD COLUMN owned_formats TEXT NOT NULL DEFAULT '[]'`);
  }
  const collectionColumns = db.prepare('PRAGMA table_info(collections)').all().map((c) => c.name);
  if (!collectionColumns.includes('dismissed_keys')) {
    db.exec(`ALTER TABLE collections ADD COLUMN dismissed_keys TEXT NOT NULL DEFAULT '[]'`);
  }
  const collectionItemColumns = db.prepare('PRAGMA table_info(collection_items)').all().map((c) => c.name);
  if (!collectionItemColumns.includes('volume_key')) {
    db.exec(`ALTER TABLE collection_items ADD COLUMN volume_key TEXT`);
  }
  const progressColumns = db.prepare('PRAGMA table_info(progress)').all().map((c) => c.name);
  for (const column of ['start_page', 'duration_seconds']) {
    if (!progressColumns.includes(column)) db.exec(`ALTER TABLE progress ADD COLUMN ${column} INTEGER`);
  }
  if (!progressColumns.includes('created_at')) {
    db.exec('ALTER TABLE progress ADD COLUMN created_at TEXT');
  }
  const quoteColumns = db.prepare('PRAGMA table_info(quotes)').all().map((c) => c.name);
  if (!quoteColumns.includes('source_key')) db.exec('ALTER TABLE quotes ADD COLUMN source_key TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS quotes_source_key ON quotes(source_key)');

  const bookColumns = db.prepare('PRAGMA table_info(books)').all().map((c) => c.name);
  const comicCols = [
    ['media_type', `TEXT NOT NULL DEFAULT 'book'`],
    ['comic_format', 'TEXT'],
    ['publisher', 'TEXT'],
    ['series_name', 'TEXT'],
    ['series_year', 'INTEGER'],
    ['issue_number', 'TEXT'],
    ['issues_count', 'INTEGER'],
    ['current_issue', 'INTEGER'],
    ['collects', 'TEXT'],
    ['credits_json', 'TEXT'],
    ['characters', `TEXT NOT NULL DEFAULT '[]'`],
    ['universe', 'TEXT'],
    ['gcd_series_id', 'INTEGER'],
    ['gcd_issue_id', 'INTEGER'],
  ];
  for (const [col, def] of comicCols) {
    if (!bookColumns.includes(col)) db.exec(`ALTER TABLE books ADD COLUMN ${col} ${def}`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS books_media_type ON books(media_type)');
  db.exec('CREATE INDEX IF NOT EXISTS books_gcd_series ON books(gcd_series_id)');
  if (shelfColumns.includes('dropped_on')) {
    db.exec(`INSERT INTO drops (book_id, dropped_on, demo, created_at)
      SELECT s.book_id, s.dropped_on, s.demo, NULL FROM shelf s
      WHERE s.dropped_on IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM drops d WHERE d.book_id = s.book_id AND d.dropped_on = s.dropped_on)`);
  }

  // Materializa abandonos legados (status = 'dropped' sem evento em `drops`) com `dropped_on = NULL` e `created_at = NULL`.
  db.exec(`INSERT INTO drops (book_id, dropped_on, demo, created_at)
    SELECT s.book_id, NULL, s.demo, NULL FROM shelf s
    WHERE s.status = 'dropped'
      AND NOT EXISTS (SELECT 1 FROM drops d WHERE d.book_id = s.book_id)`);

  // Copia notas antigas dadas no guia de leitura para o log sem nota da mesma data em edições avulsas.
  db.exec(`UPDATE logs
    SET rating = (
      SELECT i.rating FROM reading_guide_items i
      JOIN books b ON b.id = i.book_id
      WHERE i.book_id = logs.book_id
        AND b.media_type = 'comic' AND b.comic_format = 'issue'
        AND i.rating IS NOT NULL
        AND i.read_at IS NOT NULL AND i.read_at = logs.finished_on
      ORDER BY i.id DESC
      LIMIT 1
    )
    WHERE rating IS NULL
      AND logs.id = (
        SELECT l3.id FROM logs l3
        WHERE l3.book_id = logs.book_id AND l3.finished_on = logs.finished_on
        ORDER BY l3.id DESC
        LIMIT 1
      )
      AND EXISTS (
        SELECT 1 FROM reading_guide_items i
        JOIN books b ON b.id = i.book_id
        WHERE i.book_id = logs.book_id
          AND b.media_type = 'comic' AND b.comic_format = 'issue'
          AND i.rating IS NOT NULL
          AND i.read_at IS NOT NULL AND i.read_at = logs.finished_on
      )
      AND NOT EXISTS (
        SELECT 1 FROM logs l2 WHERE l2.book_id = logs.book_id AND l2.rating IS NOT NULL
      )`);

  migrateEmCasaOwnership();
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  });
}

export function getSetting(key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setSetting(key, value) {
  if (value === null || value === undefined) {
    db.prepare('DELETE FROM settings WHERE key = ?').run(key);
  } else {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(value));
  }
}

// Migração única: livros que estavam na lista "Em casa" ganham posse física automaticamente.
export function migrateEmCasaOwnership({ force = false } = {}) {
  if (!force && getSetting('migrated_em_casa_ownership')) return 0;
  return transaction(() => {
    const rows = db.prepare(`SELECT DISTINCT li.book_id FROM list_items li
      JOIN lists l ON l.id = li.list_id
      WHERE l.demo = 0 AND lower(trim(l.title)) = 'em casa'`).all();
    let updated = 0;
    for (const { book_id: bookId } of rows) {
      db.prepare('INSERT INTO shelf (book_id) VALUES (?) ON CONFLICT(book_id) DO NOTHING').run(bookId);
      const cur = db.prepare('SELECT owned_formats FROM shelf WHERE book_id = ?').get(bookId);
      let list = [];
      try { list = JSON.parse(cur?.owned_formats || '[]'); } catch { list = []; }
      if (!Array.isArray(list)) list = [];
      if (!list.includes('physical')) {
        list.unshift('physical');
        db.prepare('UPDATE shelf SET owned_formats = ? WHERE book_id = ?').run(JSON.stringify(list), bookId);
        updated++;
      }
    }
    setSetting('migrated_em_casa_ownership', '1');
    return updated;
  });
}
