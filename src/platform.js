/**
 * src/platform.js — MODEL SATU KEY PLATFORM (kind='platform') untuk azezmen.
 * FRAMEWORK v2 §2: satu key platform hidup di env azezmen, semua user memakai key itu.
 *
 * Modul ini SENGAJA self-contained & ADITIF:
 *   - ensurePlatformSchema(db)  : migrasi idempoten, izinkan kind='platform' di
 *                                 api_keys & account_keys (rebuild CHECK constraint
 *                                 hanya bila perlu), + tabel platform_key_state.
 *   - createPlatformKey/rotatePlatformKey : pembuatan & rotasi atomik (1 transaksi).
 *   - activePlatformKey / platformKeyMetadata : baca metadata (TANPA raw key).
 *   - platformBudgetShared / platformDebitAmount : mode budget dari ENV (bukan hardcode).
 *
 * Catatan keamanan: raw key HANYA dikembalikan sekali oleh rotate/create; DB hanya
 * menyimpan hash + preview. Audit memakai src/audit.js dan TIDAK pernah mencatat raw.
 */

import { transaction, migrate as migrateDb } from './db.js';
import { generateKey, hashKey, previewOf } from './keys.js';

export const PLATFORM_KIND = 'platform';
export const VALID_KINDS = Object.freeze(['user', 'external', 'platform']);
export const VALID_SCOPES = Object.freeze(['user', 'external', 'platform']);

export function isValidKind(kind) {
  return VALID_KINDS.includes(String(kind));
}

/** Scope default mengikuti kind; default LAMA (external/external) dipertahankan. */
export function defaultScopeForKind(kind) {
  const k = String(kind ?? 'external');
  if (k === 'user') return 'user';
  if (k === 'platform') return 'platform';
  return 'external';
}

/* ------------------------------------------------------------------ budget env */

/**
 * Mode budget key platform dari ENV `PLATFORM_BUDGET_SHARED=true|false`.
 *   true  (default) = saldo key platform DIBAGI BERSAMA (model satu-akun / sekarang).
 *   false           = saldo key platform TIDAK dipotong (mis. key internal/unlimited).
 * Prioritas: config.platformBudgetShared (hasil loadConfig) -> process.env -> default true.
 */
export function platformBudgetShared(config = {}) {
  if (config && config.platformBudgetShared !== undefined) return !!config.platformBudgetShared;
  const raw = process.env.PLATFORM_BUDGET_SHARED;
  return String(raw ?? '').trim().toLowerCase() !== 'false';
}

/**
 * Jumlah debit efektif untuk sebuah key.
 * Key platform + PLATFORM_BUDGET_SHARED=false -> 0 (tidak memotong saldo bersama).
 */
export function platformDebitAmount({ key, config, amount } = {}) {
  const amt = Number(amount) || 0;
  if (amt <= 0) return 0;
  if (String(key?.kind ?? '') === PLATFORM_KIND && !platformBudgetShared(config)) return 0;
  return amt;
}

/* ------------------------------------------------------------------- migrasi */

function tableSql(db, name) {
  try {
    return db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name = ?").get(name)?.sql ?? '';
  } catch {
    return '';
  }
}

function tableExists(db, name) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(name);
  } catch {
    return false;
  }
}

/**
 * true kalau tabel punya CHECK pada kolom kind yang BELUM mengizinkan 'platform'.
 * - tanpa kolom/constraint kind -> tidak perlu rebuild (sudah permisif).
 * - sudah menyebut 'platform'   -> tidak perlu rebuild (idempoten).
 */
function needsPlatformRebuild(db, name) {
  const sql = tableSql(db, name);
  if (!sql) return false;
  if (!/kind/i.test(sql)) return false;
  if (/'platform'/i.test(sql)) return false;
  return /CHECK\s*\(/i.test(sql);
}

function rebuildApiKeys(db) {
  db.exec('DROP TABLE IF EXISTS api_keys__platform_new');
  db.exec(`CREATE TABLE api_keys__platform_new (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT NOT NULL,
    key_hash      TEXT NOT NULL UNIQUE,
    key_preview   TEXT NOT NULL,
    quota_usd     REAL NOT NULL DEFAULT 10.0,
    remain_usd    REAL NOT NULL DEFAULT 10.0,
    models        TEXT NOT NULL DEFAULT '*',
    status        TEXT NOT NULL DEFAULT 'active',
    created_at    INTEGER NOT NULL DEFAULT (unixepoch()),
    expires_at    INTEGER,
    kind          TEXT NOT NULL DEFAULT 'external' CHECK(kind IN ('user','external','platform')),
    scope         TEXT NOT NULL DEFAULT 'external'
  )`);
  db.exec(`INSERT INTO api_keys__platform_new
      (id,name,key_hash,key_preview,quota_usd,remain_usd,models,status,created_at,expires_at,kind,scope)
    SELECT id,name,key_hash,key_preview,quota_usd,remain_usd,models,status,created_at,expires_at,kind,scope
    FROM api_keys`);
  db.exec('DROP TABLE api_keys');
  db.exec('ALTER TABLE api_keys__platform_new RENAME TO api_keys');
  db.exec('CREATE INDEX IF NOT EXISTS idx_keys_status ON api_keys(status)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_api_keys_scope_status ON api_keys(scope,status)');
}

function rebuildAccountKeys(db) {
  db.exec('DROP TABLE IF EXISTS account_keys__platform_new');
  db.exec(`CREATE TABLE account_keys__platform_new (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
    api_key_id INTEGER NOT NULL UNIQUE REFERENCES api_keys(id) ON DELETE RESTRICT,
    kind       TEXT NOT NULL CHECK(kind IN ('user','external','platform')),
    scope      TEXT NOT NULL DEFAULT 'user',
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    revoked_at INTEGER,
    PRIMARY KEY(account_id, kind)
  )`);
  db.exec(`INSERT INTO account_keys__platform_new (account_id,api_key_id,kind,scope,created_at,revoked_at)
    SELECT account_id,api_key_id,kind,scope,created_at,revoked_at FROM account_keys`);
  db.exec('DROP TABLE account_keys');
  db.exec('ALTER TABLE account_keys__platform_new RENAME TO account_keys');
  db.exec('CREATE INDEX IF NOT EXISTS idx_account_keys_kind ON account_keys(kind)');
}

/**
 * ensurePlatformSchema(db) — IDEMPOTEN. Aman dijalankan berkali-kali (dipakai tiap
 * endpoint platform & POST /admin/keys kind=platform). Urutan:
 *   1. migrate() dasar (kolom kind/scope, tabel accounts/account_keys).
 *   2. rebuild api_keys / account_keys HANYA jika CHECK-nya belum izinkan 'platform'.
 *   3. buat tabel platform_key_state (pointer key platform aktif + lineage rotasi).
 */
export function ensurePlatformSchema(db) {
  // PG mode: schema handled by initPgSchema in ddl.js; skip SQLite migration
  if (db._pool) return true;
  migrateDb(db);

  // Rebuild butuh FK OFF (no-op di dalam transaksi) -> set SEBELUM BEGIN.
  let fkWasOn = true;
  try {
    fkWasOn = String(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys) === '1';
  } catch {
    fkWasOn = true;
  }
  db.exec('PRAGMA foreign_keys=OFF');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (needsPlatformRebuild(db, 'api_keys')) rebuildApiKeys(db);
    if (tableExists(db, 'account_keys') && needsPlatformRebuild(db, 'account_keys')) rebuildAccountKeys(db);
    db.exec(`CREATE TABLE IF NOT EXISTS platform_key_state (
      id         INTEGER PRIMARY KEY CHECK(id=1),
      api_key_id INTEGER REFERENCES api_keys(id),
      name       TEXT,
      rotated_from INTEGER,
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* sudah rollback */ }
    throw err;
  } finally {
    db.exec(`PRAGMA foreign_keys=${fkWasOn ? 'ON' : 'OFF'}`);
  }
  return true;
}

/* ------------------------------------------------------------------- query */

/** Key platform AKTIF terbaru (atau null). */
export function activePlatformKey(db) {
  ensurePlatformSchema(db);
  return (
    db.prepare("SELECT * FROM api_keys WHERE kind='platform' AND status='active' ORDER BY id DESC LIMIT 1").get() ?? null
  );
}

/** Metadata key platform TANPA raw key (aman ditampilkan di admin). */
export async function platformKeyMetadata(db, config = {}) {
  const row = await activePlatformKey(db);
  let lineage = null;
  try {
    lineage = await db.prepare('SELECT api_key_id, rotated_from, name, updated_at FROM platform_key_state WHERE id=1').get() ?? null;
  } catch { /* tabel belum ada */ }
  return {
    exists: !!row,
    budget_shared: platformBudgetShared(config),
    key: row
      ? {
          id: row.id,
          name: row.name,
          key_preview: row.key_preview,
          kind: row.kind,
          scope: row.scope,
          status: row.status,
          quota_usd: row.quota_usd,
          remain_usd: row.remain_usd,
          models: row.models,
          created_at: row.created_at,
          expires_at: row.expires_at ?? null,
        }
      : null,
    rotation: lineage
      ? { current_key_id: lineage.api_key_id ?? null, rotated_from: lineage.rotated_from ?? null, updated_at: lineage.updated_at ?? null }
      : null,
  };
}

/* --------------------------------------------------------------- create/rotate */

/**
 * createPlatformKey(db, {secret,name,quota_usd,models,expires_at,scope})
 * -> { id, raw, key_preview, kind:'platform', scope, ... }. Raw HANYA di sini.
 */
export async function createPlatformKey(db, { secret, name = 'platform', quota_usd = 10, models = '*', expires_at = null, scope = 'platform' } = {}) {
  ensurePlatformSchema(db);
  const g = generateKey(secret);
  const hash = hashKey(g.raw, secret);
  const preview = previewOf(g.raw);
  const out = await transaction(db, async (d) => {
    const info = await d
      .prepare(
        `INSERT INTO api_keys(name, key_hash, key_preview, quota_usd, remain_usd, models, status, expires_at, kind, scope)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, 'platform', ?)`,
      )
      .run(String(name), hash, preview, Number(quota_usd), Number(quota_usd), String(models), expires_at ?? null, String(scope));
    const id = Number(info.lastInsertRowid);
    await d.prepare(
      `INSERT INTO platform_key_state(id, api_key_id, name, rotated_from, updated_at) VALUES(1, ?, ?, NULL, unixepoch())
       ON CONFLICT(id) DO UPDATE SET api_key_id=excluded.api_key_id, name=excluded.name, updated_at=excluded.updated_at`,
    ).run(id, String(name));
    return { id, name: String(name), quota_usd: Number(quota_usd), models: String(models), scope: String(scope), expires_at: expires_at ?? null, key_preview: preview };
  });
  return { ...out, raw: g.raw, kind: PLATFORM_KIND };
}

/**
 * rotatePlatformKey(db, {secret, name?, quota_usd?, models?, expires_at?, scope?})
 * -> { oldId, newId, raw, key_preview, ... }
 *
 * SATU transaksi:
 *   1. baca key platform aktif (kalau ada)
 *   2. INSERT key baru (saldo tetap dari key lama bila ada -> budget bersama TIDAK reset)
 *   3. DISABLE key lama (riwayat usage tetap utuh)
 *   4. update pointer platform_key_state (rotated_from = id lama)
 * Semua berhasil bersama, atau tidak ada yang berubah.
 */
export async function rotatePlatformKey(db, { secret, name, quota_usd, models, expires_at, scope } = {}) {
  ensurePlatformSchema(db);
  const raw = generateKey(secret).raw;
  const hash = hashKey(raw, secret);
  const preview = previewOf(raw);

  const out = await transaction(db, async (d) => {
    const old = await d.prepare("SELECT * FROM api_keys WHERE kind='platform' AND status='active' ORDER BY id DESC LIMIT 1").get() ?? null;
    const finalName = String(name ?? old?.name ?? 'platform');
    const finalQuota = quota_usd != null ? Number(quota_usd) : Number(old?.quota_usd ?? 10);
    const finalRemain = old != null ? Number(old.remain_usd) : finalQuota; // lanjutkan saldo bersama
    const finalModels = String(models ?? old?.models ?? '*');
    const finalScope = String(scope ?? old?.scope ?? 'platform');
    const finalExpires = expires_at !== undefined ? expires_at : (old?.expires_at ?? null);

    const info = await d
      .prepare(
        `INSERT INTO api_keys(name, key_hash, key_preview, quota_usd, remain_usd, models, status, expires_at, kind, scope)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, 'platform', ?)`,
      )
      .run(finalName, hash, preview, finalQuota, finalRemain, finalModels, finalExpires ?? null, finalScope);
    const newId = Number(info.lastInsertRowid);

    if (old) await d.prepare("UPDATE api_keys SET status='disabled' WHERE id = ?").run(old.id);

    await d.prepare(
      `INSERT INTO platform_key_state(id, api_key_id, name, rotated_from, updated_at) VALUES(1, ?, ?, ?, unixepoch())
       ON CONFLICT(id) DO UPDATE SET api_key_id=excluded.api_key_id, name=excluded.name, rotated_from=excluded.rotated_from, updated_at=excluded.updated_at`,
    ).run(newId, finalName, old?.id ?? null);

    return {
      oldId: old?.id ?? null,
      newId,
      name: finalName,
      quota_usd: finalQuota,
      remain_usd: finalRemain,
      models: finalModels,
      scope: finalScope,
      expires_at: finalExpires ?? null,
      key_preview: preview,
    };
  });

  return { ...out, raw, kind: PLATFORM_KIND };
}

export default ensurePlatformSchema;
