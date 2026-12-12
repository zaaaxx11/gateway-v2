/**
 * src/migrate.js — migrator SQL versioned untuk gateway-v2 (recovery story).
 *
 * TUGAS:
 *   - Tabel `schema_migrations (version TEXT PRIMARY KEY, applied_at BIGINT)`
 *     dibuat idempoten (CREATE IF NOT EXISTS; kompatibel tabel lama
 *     `version INTEGER` hasil migrations/pg/0001_init.sql: kolom di-ALTER ke
 *     TEXT — tabel itu kosong, casting aman dan tanpa kehilangan constraint).
 *   - Direktori migrasi: database/migrations/gateway/*.sql, diurutkan by nama.
 *   - Apply pending dalam SATU transaksi per file (BEGIN/COMMIT, ROLLBACK +
 *     exit(1) kalau gagal). Version yang dicatat = nama file.
 *   - CLI:
 *       node src/migrate.js status   -> daftar applied / pending (read-only)
 *       node src/migrate.js up       -> apply pending
 *
 * PEMISAHAN PURE / SIDE-EFFECT (wajib, supaya bisa di-unit-test tanpa PG):
 *   Pure   : versionFromFilename, isMigrationFile, sortMigrationFiles,
 *            listPending, splitStatements, formatStatusLines, redactUrl
 *   Effect : openMigrateDb, ensureSchemaMigrations, getAppliedVersions,
 *            applyMigration, migrateUp, migrateStatus, runCli
 *
 * CATATAN driver: TIDAK lewat src/store/pg/compat.js untuk DDL — compat
 * mentranslasikan SQLite → PG dan akan mengacaukan DDL migrasi (mis.
 * `INSERT OR IGNORE` di-append `ON CONFLICT DO NOTHING` di akhir string,
 * `?` → `$n`). Migrator pakai pool PG mentah (db._pool) via client.query
 * (simple query protocol, multi-statement per file OK dalam satu tx).
 */

import { createPool } from './store/pg/pool.js';
import { loadConfig } from './config.js';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Nama file migrasi polanya: <NNNN>_<slug>.sql */
export const MIGRATION_FILE_RE = /^\d{4}_[A-Za-z0-9._-]+\.sql$/;

/** Direktori migrasi default. */
export const MIGRATIONS_DIR = process.env.GW2_MIGRATIONS_DIR ?? join(ROOT, 'database', 'migrations', 'gateway');

/* ────────────────────────────── PURE HELPERS ────────────────────────────── */

/** Version migration = nama file (mis. '0001_baseline.sql'). null kalau bukan file migrasi. */
export function versionFromFilename(name) {
  if (typeof name !== 'string') return null;
  const base = basename(name.trim());
  return MIGRATION_FILE_RE.test(base) ? base : null;
}

/** True kalau nama file layak dijalankan migrator. */
export function isMigrationFile(name) {
  return versionFromFilename(name) !== null;
}

/** Sort daftar nama file migrasi (deterministik, by nama). Pure — input array dikembalikan tidak dimutasi. */
export function sortMigrationFiles(files) {
  return (files ?? [])
    .map((f) => String(f ?? '').trim())
    .filter(Boolean)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * listPending(appliedVersions, files) -> pending file versions (urut).
 *
 * Idempotensi: version yang sudah tercatat TIDAK diulang. Applied yang bukan
 * file yang ada diabaikan diam-diam (bukan error). Duplikat di `appliedVersions`
 * aman (Set).
 *
 * @param {Iterable<string>} appliedVersions — version yang sudah tercatat
 * @param {Iterable<string>} files — nama file di direktori migrasi
 * @returns {string[]} nama file yang masih pending, urut naik
 */
export function listPending(appliedVersions, files) {
  const applied = new Set((appliedVersions ?? []).map((v) => String(v ?? '').trim()).filter(Boolean));
  return sortMigrationFiles(files).filter((f) => isMigrationFile(f) && !applied.has(versionFromFilename(f)));
}

/**
 * Pecah SQL file jadi statement (aman terhadap string literal, dollar-quoting,
 * komentar baris & blok, dan psql meta-command `\restrict`/`\unrestrict`).
 * Digunakan untuk error-report statement mana yang gagal.
 */
export function splitStatements(sql) {
  const text = String(sql ?? '');
  const out = [];
  let i = 0;
  let inStr = false;
  let inDq = false;
  let inLine = false;
  let inBlock = false;
  let inDollar = false;
  let dollarTag = '';
  let start = 0;

  const flush = (end) => {
    const stmt = text.slice(start, end).trim();
    if (stmt && !/^--/.test(stmt)) out.push(stmt);
  };

  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];

    if (inLine) { if (c === '\n') inLine = false; i++; continue; }
    if (inBlock) { if (c === '*' && n === '/') { inBlock = false; i += 2; } else i++; continue; }
    if (inStr) { if (c === "'") { if (n === "'") i += 2; else { inStr = false; i++; } } else i++; continue; }
    if (inDq) { if (c === '"') inDq = false; i++; continue; }
    if (inDollar) {
      if (text.startsWith(dollarTag, i)) { i += dollarTag.length; inDollar = false; }
      else i++;
      continue;
    }

    if (c === '-' && n === '-') { inLine = true; i += 2; continue; }
    if (c === '/' && n === '*') { inBlock = true; i += 2; continue; }
    if (c === "'") { inStr = true; i++; continue; }
    if (c === '"') { inDq = true; i++; continue; }
    if (c === '$') {
      const m = /^\$[A-Za-z_0-9]*\$/.exec(text.slice(i));
      if (m) { dollarTag = m[0]; inDollar = true; i += dollarTag.length; continue; }
    }
    if (c === ';') { flush(i); i++; start = i; continue; }
    i++;
  }
  flush(text.length);
  return out;
}

/** Baris laporan status (pure) — dipakai CLI `status` + tes. */
export function formatStatusLines(applied, pending) {
  const lines = [];
  lines.push(`applied (${applied.length}):`);
  for (const v of applied) lines.push(`  ✓ ${v}`);
  lines.push(`pending (${pending.length}):`);
  for (const v of pending) lines.push(`  • ${v}`);
  return lines;
}

/** Redaksi URL/DSN: jangan pernah cetak password. Pure. */
export function redactUrl(url) {
  if (typeof url !== 'string' || !url) return '(none)';
  return url.replace(/:\/\/([^:/@]+):([^@]*)@/, '://$1:***@').replace(/:\/\/([^@]+)@/, '://***@');
}

/* ──────────────────────── SIDE-EFFECT (PG-only) ─────────────────────────── */

/**
 * Buka pool PG untuk migrasi. Sumber: env (DATABASE_URL, PG_SEARCH_PATH)
 * via loadConfig; bisa dioverride via opts (dipakai tes/CLI injeksi).
 */
export function openMigrateDb(opts = {}) {
  const cfg = opts.config ?? loadConfig(process.env);
  const connectionString = opts.connectionString ?? cfg.databaseUrl;
  if (!connectionString) throw new Error('migrate: DATABASE_URL tidak di-set (set di .env atau env)');
  const searchPath = opts.searchPath ?? cfg.pgSearchPath;
  const pool = createPool({ connectionString, max: opts.max ?? 4 });
  return { pool, searchPath, connectionString };
}

/**
 * Pastikan tabel schema_migrations ada dengan kontrak:
 *   schema_migrations (version TEXT PRIMARY KEY, applied_at BIGINT)
 *
 * Idempoten:
 *   - tabel baru → dibuat.
 *   - tabel lama (version INTEGER dari migrations/pg/0001_init.sql) → kolom
 *     version di-ALTER ke text USING version::text (PK mengikuti; tabel
 *     tercatat kosong di DB produksi, casting lossless).
 */
export async function ensureSchemaMigrations(client, searchPath) {
  if (searchPath) await client.query(`SET search_path TO ${searchPath}`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version     TEXT PRIMARY KEY,
      applied_at  BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM now())::bigint)
    )`);
  // Repair tabel legacy (version INTEGER): cast ke TEXT. Guard via pg_attribute
  // agar resolve nama tabel mengikuti search_path (bukan asumsi nama schema).
  const legacy = await client.query(`
    SELECT a.atttypid::regtype AS typ
      FROM pg_attribute a
     WHERE a.attrelid = 'schema_migrations'::regclass
       AND a.attname  = 'version'
       AND a.attnum   > 0
       AND NOT a.attisdropped`);
  if (legacy.rows[0] && legacy.rows[0].typ !== 'text') {
    await client.query(`ALTER TABLE schema_migrations ALTER COLUMN version TYPE text USING version::text`);
  }
}

/** Semua version yang sudah tercatat (urut). Read-only. */
export async function getAppliedVersions(client, searchPath) {
  if (searchPath) await client.query(`SET search_path TO ${searchPath}`);
  const r = await client.query(`SELECT version FROM schema_migrations ORDER BY version`);
  return r.rows.map((row) => row.version);
}

/**
 * Apply SATU file migrasi dalam satu transaksi:
 *   BEGIN; <isi file>; INSERT version (ON CONFLICT DO NOTHING); COMMIT
 * Gagal → ROLLBACK + throw.
 */
export async function applyMigration(client, searchPath, version, sql) {
  if (searchPath) await client.query(`SET search_path TO ${searchPath}`);
  await client.query('BEGIN');
  try {
    await client.query(sql); // simple query protocol: multi-statement OK
    await client.query(
      `INSERT INTO schema_migrations (version, applied_at)
       VALUES ($1, (EXTRACT(EPOCH FROM now())::bigint))
       ON CONFLICT (version) DO NOTHING`,
      [version],
    );
    await client.query('COMMIT');
    return { version, applied: true };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* tx sudah mati */ }
    throw new Error(`migrate: file ${version} gagal, di-rollback: ${err.message}`);
  }
}

/**
 * migrateUp(db, opts) — apply semua pending. Best-effort di boot server
 * (dipanggil dalam try/catch), fatal di CLI.
 *
 * @param {object} db  — { _pool } (openPgCompat) ATAU { pool } (openMigrateDb)
 * @param {string[]} opts.files   — inject daftar file (tes / dry-run)
 * @param {(msg:string)=>void} opts.log
 * @returns {Promise<{applied:string[], pending:string[], skipped:number}>}
 */
export async function migrateUp(db, opts = {}) {
  const pool = db?._pool ?? db?.pool;
  if (!pool) throw new Error('migrateUp: butuh db dengan _pool (openPgCompat)');
  const searchPath = db?._searchPath ?? opts.searchPath ?? null;
  const log = opts.log ?? (() => {});
  const applied = await db.appliedVersions?.();
  const migrationsDir = opts.dir ?? MIGRATIONS_DIR;

  // Ambil daftar file: inject (tes) atau scan direktori nyata.
  let files = opts.files;
  if (!files) {
    const { readdir } = await import('node:fs/promises');
    files = (await readdir(migrationsDir)).filter(isMigrationFile);
  }
  files = sortMigrationFiles(files).filter(isMigrationFile);

  const client = await pool.connect();
  try {
    await ensureSchemaMigrations(client, searchPath);
    const appliedVersions = applied ?? (await getAppliedVersions(client, searchPath));
    const pending = listPending(appliedVersions, files);

    const appliedNow = [];
    for (const file of pending) {
      const version = versionFromFilename(file);
      const sql = opts.sqls?.[file];
      if (sql === undefined && !opts.files) {
        const { readFile } = await import('node:fs/promises');
        const buf = await readFile(join(migrationsDir, file), 'utf8');
        await applyMigration(client, searchPath, version, buf);
      } else {
        await applyMigration(client, searchPath, version, sql ?? '');
      }
      appliedNow.push(version);
      log(`migrate: applied ${version}`);
    }
    if (pending.length === 0) log('migrate: up-to-date (tidak ada pending)');
    return { applied: appliedNow, pending, skipped: files.length - appliedNow.length };
  } finally {
    client.release();
  }
}

/** migrateStatus(db) — read-only: applied + pending. */
export async function migrateStatus(db, opts = {}) {
  const pool = db?._pool ?? db?.pool;
  if (!pool) throw new Error('migrateStatus: butuh db dengan _pool');
  const searchPath = db?._searchPath ?? opts.searchPath ?? null;
  const migrationsDir = opts.dir ?? MIGRATIONS_DIR;
  const client = await pool.connect();
  try {
    await ensureSchemaMigrations(client, searchPath);
    const appliedVersions = await getAppliedVersions(client, searchPath);
    let files = opts.files;
    if (!files) {
      const { readdir } = await import('node:fs/promises');
      files = (await readdir(migrationsDir)).filter(isMigrationFile);
    }
    const pending = listPending(appliedVersions, files);
    return { applied: appliedVersions, pending };
  } finally {
    client.release();
  }
}

/* ───────────────────────────────── CLI ──────────────────────────────────── */

async function main() {
  const cmd = process.argv[2] ?? 'status';
  const verbose = process.argv.includes('--verbose');

  // Auto-load .env dari CWD (pola sama seperti src/server.js) supaya
  // `node src/migrate.js status` jalan langsung dari root repo.
  try {
    const { existsSync } = await import('node:fs');
    if (existsSync('.env')) {
      const { config } = await import('dotenv');
      config({ path: '.env' });
    }
  } catch { /* dotenv npm mungkin tidak ada — pakai env shell */ }

  const { pool, searchPath, connectionString } = openMigrateDb();
  const db = { _pool: pool, _searchPath: searchPath };
  const log = (m) => { if (verbose || cmd !== 'up') console.log(m); };

  try {
    if (cmd === 'up') {
      const res = await migrateUp(db, { log: (m) => console.log(m) });
      console.log(`migrate: up selesai — ${res.applied.length} applied, ${res.pending.length} pending di-evaluasi`);
      process.exit(res.applied.length > 0 ? 0 : 0);
    } else if (cmd === 'status') {
      const st = await migrateStatus(db);
      for (const line of formatStatusLines(st.applied, st.pending)) console.log(line);
      if (st.pending.length > 0) {
        console.log(`migrate: ${st.pending.length} pending — jalankan: node src/migrate.js up`);
        process.exitCode = 3; // 3 = ada pending (read-only, bukan error)
      } else {
        console.log('migrate: skema up-to-date');
      }
    } else {
      console.error(`migrate: perintah tidak dikenal: ${cmd} (pakai 'up' atau 'status')`);
      process.exit(2);
    }
  } catch (err) {
    console.error(`migrate: ${err?.message ?? err}`);
    process.exit(1); // rollback sudah dilakukan per-file
  } finally {
    try { pool.end(); } catch { /* idempotent */ }
  }
  void connectionString;
}

// Jalankan CLI hanya kalau dieksekusi langsung (bukan saat di-import tes).
const invokedDirectly = (() => {
  try {
    return process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
  } catch { return false; }
})();

if (invokedDirectly) {
  main();
}

export default migrateUp;