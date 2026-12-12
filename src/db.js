/**
 * src/db.js — INFRA IMPLEMENTED (keputusan scaffold: openDb/migrate/transaction adalah
 * infrastruktur DB, bukan behaviour yang diuji RED; builder tinggal pakai).
 *
 * DDL diduplikasi identik dari PLAN §3 (sama dengan DDL di tests/helpers.js — test tidak
 * boleh di-import oleh src, jadi duplikasi DIHARAPKAN). PRAGMA identik dengan tempDb():
 * journal_mode=WAL, synchronous=NORMAL, temp_store=MEMORY, foreign_keys=ON, busy_timeout=5000.
 */

import { DatabaseSync } from 'node:sqlite';

export const DDL = `
CREATE TABLE IF NOT EXISTS api_keys (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  key_hash      TEXT NOT NULL UNIQUE,
  key_preview   TEXT NOT NULL,
  quota_usd     REAL NOT NULL DEFAULT 10.0,
  remain_usd    REAL NOT NULL DEFAULT 10.0,
  models        TEXT NOT NULL DEFAULT '*',
  status        TEXT NOT NULL DEFAULT 'active',
  created_at    INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_keys_status ON api_keys(status);

CREATE TABLE IF NOT EXISTS usage (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_key_id      INTEGER NOT NULL REFERENCES api_keys(id),
  request_id       TEXT NOT NULL UNIQUE,
  model            TEXT NOT NULL,
  provider         TEXT NOT NULL,
  provider_key     TEXT,
  prompt_tokens    INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens     INTEGER NOT NULL DEFAULT 0,
  total_tokens     INTEGER NOT NULL DEFAULT 0,
  cost_usd         REAL NOT NULL DEFAULT 0,
  cost_idr         REAL NOT NULL DEFAULT 0,
  latency_ms       INTEGER NOT NULL DEFAULT 0,
  stream           INTEGER NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT 'ok',
  created_at       INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_usage_key_time ON usage(user_key_id, created_at);
CREATE INDEX IF NOT EXISTS idx_usage_model ON usage(model);

CREATE TABLE IF NOT EXISTS usage_daily (
  day              TEXT NOT NULL,
  model            TEXT NOT NULL,
  provider         TEXT NOT NULL,
  requests         INTEGER NOT NULL DEFAULT 0,
  prompt_tokens    INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd         REAL NOT NULL DEFAULT 0,
  cost_idr         REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (day, model, provider)
);

CREATE TABLE IF NOT EXISTS pricing (
  provider           TEXT NOT NULL,
  model              TEXT NOT NULL,
  price_in_usd_per_1m  REAL NOT NULL,
  price_out_usd_per_1m REAL NOT NULL,
  updated_at         INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (provider, model)
);

CREATE TABLE IF NOT EXISTS rates (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  usd_idr    REAL NOT NULL DEFAULT 16000,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
INSERT OR IGNORE INTO rates (id, usd_idr) VALUES (1, 16000);

CREATE TABLE IF NOT EXISTS model_settings_meta (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  version    INTEGER NOT NULL DEFAULT 1,
  source     TEXT NOT NULL DEFAULT 'local',
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
INSERT OR IGNORE INTO model_settings_meta (id, version, source) VALUES (1, 1, 'local');

CREATE TABLE IF NOT EXISTS model_settings_state (
  model      TEXT PRIMARY KEY,
  enabled    INTEGER NOT NULL,
  providers  TEXT NOT NULL DEFAULT '[]',
  price_in   REAL NOT NULL DEFAULT 0,
  price_out  REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  actor      TEXT,
  action     TEXT NOT NULL,
  target     TEXT,
  detail     TEXT NOT NULL DEFAULT '{}',
  ip         TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action);

-- FRAMEWORK v2 §2 (model SATU KEY PLATFORM): pointer key platform aktif + lineage rotasi.
CREATE TABLE IF NOT EXISTS platform_key_state (
  id           INTEGER PRIMARY KEY CHECK(id = 1),
  api_key_id   INTEGER REFERENCES api_keys(id),
  name         TEXT,
  rotated_from INTEGER,
  updated_at   INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Realtime models (PLAN models-realtime §2): reachability per model, PERSIST di PG (lifetime,
-- gak ilang pas restart). status: alive|dead|unknown. last_error = keterangan tak reachable.
CREATE TABLE IF NOT EXISTS model_reachability (
  model              TEXT PRIMARY KEY,
  status             TEXT NOT NULL DEFAULT 'unknown',
  latency_ms         REAL NOT NULL DEFAULT 0,
  last_error         TEXT,
  providers_serving  TEXT NOT NULL DEFAULT '[]',
  last_check_at      INTEGER NOT NULL DEFAULT 0,
  updated_at         INTEGER NOT NULL DEFAULT (unixepoch())
);
-- Tabel monitoring permintaan masuk (IP, model, body preview) — halaman "Upstream" di admin UI.
CREATE TABLE IF NOT EXISTS request_log (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id         TEXT,
  ip                 TEXT,
  method             TEXT NOT NULL DEFAULT 'POST',
  path               TEXT NOT NULL DEFAULT '/v1/chat/completions',
  model              TEXT,
  body_json          TEXT,
  user_key_id        INTEGER,
  user_key_preview   TEXT,
  created_at         INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_reqlog_created ON request_log(created_at);
`;

/** Buka DB di path, terapkan PRAGMA wajib + DDL PLAN §3. */
export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL;');
  db.exec('PRAGMA synchronous=NORMAL;');
  db.exec('PRAGMA temp_store=MEMORY;');
  db.exec('PRAGMA foreign_keys=ON;');
  db.exec('PRAGMA busy_timeout=5000;');
  db.exec(DDL);
  return db;
}

/** Jalankan migrasi (idempoten via IF NOT EXISTS); kembalikan user_version. */
export function migrate(db) {
  // PG mode: schema handled by initPgSchema in ddl.js; skip SQLite migration
  if (db._pool) return 2;
  db.exec(DDL);
  const current = Number(db.prepare('PRAGMA user_version').get().user_version ?? 0);
  if (current >= 3) return 2;
  db.exec('BEGIN IMMEDIATE');
  try {
    const cols = new Set(db.prepare('PRAGMA table_info(api_keys)').all().map((r) => r.name));
    if (!cols.has('kind')) db.exec("ALTER TABLE api_keys ADD COLUMN kind TEXT NOT NULL DEFAULT 'external'");
    if (!cols.has('scope')) db.exec("ALTER TABLE api_keys ADD COLUMN scope TEXT NOT NULL DEFAULT 'external'");
    const usageCols = new Set(db.prepare('PRAGMA table_info(usage)').all().map((r) => r.name));
    if (!usageCols.has('provider_key')) db.exec('ALTER TABLE usage ADD COLUMN provider_key TEXT');
    db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, issuer TEXT NOT NULL, external_subject TEXT NOT NULL,
        email TEXT, display_name TEXT, status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled')),
        created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
        UNIQUE(issuer, external_subject)
      );
      CREATE TABLE IF NOT EXISTS account_keys (
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
        api_key_id INTEGER NOT NULL UNIQUE REFERENCES api_keys(id) ON DELETE RESTRICT,
        kind TEXT NOT NULL CHECK(kind IN ('user','external')), scope TEXT NOT NULL DEFAULT 'user',
        created_at INTEGER NOT NULL DEFAULT (unixepoch()), revoked_at INTEGER,
        PRIMARY KEY(account_id, kind)
      );
      CREATE INDEX IF NOT EXISTS idx_account_keys_kind ON account_keys(kind);
      CREATE INDEX IF NOT EXISTS idx_api_keys_scope_status ON api_keys(scope,status);
      CREATE TABLE IF NOT EXISTS model_settings_meta (
        id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL DEFAULT 1,
        source TEXT NOT NULL DEFAULT 'local', updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      INSERT OR IGNORE INTO model_settings_meta(id,version,source) VALUES(1,1,'local');
      CREATE TABLE IF NOT EXISTS model_settings_state (
        model TEXT PRIMARY KEY, enabled INTEGER NOT NULL, providers TEXT NOT NULL DEFAULT '[]',
        price_in REAL NOT NULL DEFAULT 0, price_out REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT NOT NULL, target TEXT,
        detail TEXT NOT NULL DEFAULT '{}', ip TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);
      CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action);
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      PRAGMA user_version=3;
    `);
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
  return 2;
}

/** Transaction BEGIN IMMEDIATE / COMMIT / ROLLBACK -> hasil fn(db).
 *  PG mode (db._tx exists): delegate to db._tx(fn) which handles
 *    BEGIN/COMMIT/ROLLBACK on a single pooled connection.
 *  SQLite sync callback -> sync return (SQLite native).
 *  SQLite async callback -> Promise, serialized via _txQueue to prevent
 *    concurrent BEGIN on the same SQLite connection.
 */
let _txQueue = Promise.resolve();
export function transaction(db, fn) {
  // PG compat layer: db._tx(fn) handles transaction on a single connection
  if (typeof db._tx === "function") {
    return db._tx(fn);
  }
  const isAsync = fn.constructor.name === "AsyncFunction";
  if (!isAsync) {
    // Sync path: BEGIN / fn / COMMIT synchronously
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn(db);
      db.exec("COMMIT");
      return result;
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }
  // Async path: queue to serialize concurrent BEGIN on same SQLite connection
  const run = async () => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const v = await fn(db);
      db.exec("COMMIT");
      return v;
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  };
  _txQueue = _txQueue.then(run, run);
  return _txQueue;
}
