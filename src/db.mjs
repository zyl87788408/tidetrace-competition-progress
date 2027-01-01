import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureDir, nowIso } from './util.mjs';

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_members (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('recorder','reviewer','admin')),
  joined_at TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id)
);

CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK(role IN ('recorder','reviewer','admin')),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_by TEXT REFERENCES users(id),
  used_at TEXT
);

CREATE TABLE IF NOT EXISTS worker_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  area_name TEXT NOT NULL,
  area_m2 REAL,
  duration_min REAL,
  latitude REAL,
  longitude REAL,
  surveyed_at TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE(project_id, code)
);

CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  definition TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#1aa6a6',
  active INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE(project_id, name)
);

CREATE TABLE IF NOT EXISTS source_images (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  batch_id TEXT NOT NULL REFERENCES batches(id),
  original_filename TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  mime TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  path TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  uploaded_at TEXT NOT NULL,
  latitude REAL,
  longitude REAL,
  quality_json TEXT NOT NULL DEFAULT '{}',
  grid_json TEXT,
  created_by TEXT NOT NULL REFERENCES users(id),
  UNIQUE(project_id, sha256)
);

CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  batch_id TEXT NOT NULL REFERENCES batches(id),
  source_image_id TEXT REFERENCES source_images(id) ON DELETE RESTRICT,
  item_code TEXT NOT NULL,
  client_id TEXT NOT NULL,
  original_filename TEXT NOT NULL,
  image_sha256 TEXT NOT NULL,
  image_mime TEXT NOT NULL,
  image_bytes INTEGER NOT NULL,
  image_path TEXT NOT NULL,
  thumb_path TEXT,
  thumb_mime TEXT,
  corrected_path TEXT,
  corrected_sha256 TEXT,
  captured_at TEXT NOT NULL,
  uploaded_at TEXT NOT NULL,
  latitude REAL,
  longitude REAL,
  grid_slot INTEGER,
  quality_json TEXT NOT NULL DEFAULT '{}',
  bbox_json TEXT,
  segmentation_json TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'unclassified'
    CHECK(state IN ('unclassified','ai_candidate','human_confirmed','unable_to_determine')),
  category_id TEXT REFERENCES categories(id),
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL REFERENCES users(id),
  withdrawn_at TEXT,
  UNIQUE(project_id, item_code),
  UNIQUE(project_id, client_id)
);

CREATE INDEX IF NOT EXISTS idx_items_project_batch ON items(project_id, batch_id);
CREATE INDEX IF NOT EXISTS idx_items_project_state ON items(project_id, state);
CREATE INDEX IF NOT EXISTS idx_items_project_category ON items(project_id, category_id);
CREATE INDEX IF NOT EXISTS idx_items_source_image ON items(source_image_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_items_source_grid_slot
  ON items(source_image_id, grid_slot)
  WHERE source_image_id IS NOT NULL AND grid_slot IS NOT NULL;

CREATE TABLE IF NOT EXISTS embeddings (
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dimension INTEGER NOT NULL,
  vector BLOB NOT NULL,
  norm REAL NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (item_id, model)
);

CREATE INDEX IF NOT EXISTS idx_embeddings_project_model ON embeddings(project_id, model);

CREATE TABLE IF NOT EXISTS revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_id TEXT REFERENCES items(id) ON DELETE CASCADE,
  actor_id TEXT REFERENCES users(id),
  actor_type TEXT NOT NULL DEFAULT 'user',
  created_at TEXT NOT NULL,
  action TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  note TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_revisions_item ON revisions(item_id, id);
CREATE INDEX IF NOT EXISTS idx_revisions_project ON revisions(project_id, id);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('embed_item','search_query')),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK(status IN ('queued','dispatched','completed','failed')),
  item_id TEXT REFERENCES items(id) ON DELETE CASCADE,
  query_sha256 TEXT,
  query_mime TEXT,
  query_path TEXT,
  top_k INTEGER NOT NULL DEFAULT 20,
  filters_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT,
  error TEXT,
  created_by TEXT REFERENCES users(id),
  worker_token_id TEXT REFERENCES worker_tokens(id),
  created_at TEXT NOT NULL,
  dispatched_at TEXT,
  lease_expires_at TEXT,
  completed_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_jobs_queue ON jobs(status, created_at);
CREATE INDEX IF NOT EXISTS idx_jobs_project ON jobs(project_id, created_at);

CREATE TABLE IF NOT EXISTS search_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_id TEXT REFERENCES items(id) ON DELETE CASCADE,
  decision TEXT NOT NULL CHECK(decision IN ('confirmed','excluded','uncertain','excluded_all')),
  actor_id TEXT NOT NULL REFERENCES users(id),
  note TEXT NOT NULL DEFAULT '',
  applied_revision_id INTEGER,
  undo_json TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_search_feedback_item
  ON search_feedback(job_id, item_id) WHERE item_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_search_feedback_job ON search_feedback(job_id, created_at);

CREATE TABLE IF NOT EXISTS search_favorites (
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (job_id, item_id)
);

CREATE INDEX IF NOT EXISTS idx_search_favorites_project ON search_favorites(project_id, created_at);
`;

function ensureColumn(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((entry) => entry.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export function openDatabase(dataDir) {
  ensureDir(dataDir);
  const dbPath = path.join(dataDir, 'tidetrace.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  migrateLegacyItemsUniqueConstraint(db);
  db.exec(SCHEMA);
  ensureColumn(db, 'search_feedback', 'applied_revision_id', 'INTEGER');
  ensureColumn(db, 'search_feedback', 'undo_json', 'TEXT');
  db.exec('PRAGMA foreign_keys = ON;');
  db.prepare(`
    INSERT INTO meta(key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run('schema_version', '3');
  db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)').run('created_at', nowIso());
  return db;
}

function migrateLegacyItemsUniqueConstraint(db) {
  const itemsTable = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'items'").get();
  if (!itemsTable?.sql?.includes('UNIQUE(project_id, image_sha256)')) return;

  // SQLite cannot drop a table-level UNIQUE constraint in place. Rebuilding keeps
  // all item IDs intact so embeddings, jobs, feedback and revision history remain
  // attached to the same immutable evidence records.
  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS source_images (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        batch_id TEXT NOT NULL REFERENCES batches(id),
        original_filename TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        mime TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        path TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        uploaded_at TEXT NOT NULL,
        latitude REAL,
        longitude REAL,
        quality_json TEXT NOT NULL DEFAULT '{}',
        grid_json TEXT,
        created_by TEXT NOT NULL REFERENCES users(id),
        UNIQUE(project_id, sha256)
      );
      CREATE TABLE items_v2 (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        batch_id TEXT NOT NULL REFERENCES batches(id),
        source_image_id TEXT REFERENCES source_images(id) ON DELETE RESTRICT,
        item_code TEXT NOT NULL,
        client_id TEXT NOT NULL,
        original_filename TEXT NOT NULL,
        image_sha256 TEXT NOT NULL,
        image_mime TEXT NOT NULL,
        image_bytes INTEGER NOT NULL,
        image_path TEXT NOT NULL,
        thumb_path TEXT,
        thumb_mime TEXT,
        corrected_path TEXT,
        corrected_sha256 TEXT,
        captured_at TEXT NOT NULL,
        uploaded_at TEXT NOT NULL,
        latitude REAL,
        longitude REAL,
        grid_slot INTEGER,
        quality_json TEXT NOT NULL DEFAULT '{}',
        bbox_json TEXT,
        segmentation_json TEXT NOT NULL DEFAULT '{}',
        state TEXT NOT NULL DEFAULT 'unclassified'
          CHECK(state IN ('unclassified','ai_candidate','human_confirmed','unable_to_determine')),
        category_id TEXT REFERENCES categories(id),
        note TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL REFERENCES users(id),
        withdrawn_at TEXT,
        UNIQUE(project_id, item_code),
        UNIQUE(project_id, client_id)
      );
      INSERT INTO items_v2(
        id, project_id, batch_id, item_code, client_id, original_filename,
        image_sha256, image_mime, image_bytes, image_path, thumb_path, thumb_mime,
        corrected_path, corrected_sha256, captured_at, uploaded_at, latitude, longitude,
        grid_slot, quality_json, bbox_json, state, category_id, note, created_by, withdrawn_at
      )
      SELECT
        id, project_id, batch_id, item_code, client_id, original_filename,
        image_sha256, image_mime, image_bytes, image_path, thumb_path, thumb_mime,
        corrected_path, corrected_sha256, captured_at, uploaded_at, latitude, longitude,
        grid_slot, quality_json, bbox_json, state, category_id, note, created_by, withdrawn_at
      FROM items;
      DROP TABLE items;
      ALTER TABLE items_v2 RENAME TO items;
    `);
    db.exec('COMMIT;');
  } catch (error) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // Preserve the migration failure.
    }
    throw error;
  }
}

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The original error is more useful than a rollback failure.
    }
    throw error;
  }
}

export function cleanExpiredState(db) {
  const now = nowIso();
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
  db.prepare('DELETE FROM invites WHERE expires_at < ? AND used_at IS NULL').run(now);
}

export function databaseFileExists(dataDir) {
  return fs.existsSync(path.join(dataDir, 'tidetrace.sqlite'));
}

