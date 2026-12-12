/**
 * src/store/sqlite/index.js — Adapter SQLite (node:sqlite DatabaseSync)
 *
 * Lapisan storage async untuk backend SQLite. Menwrap DatabaseSync sinkron
 * dengan API Promise (get/all/run/exec/tx) sehingga pemanggil identik untuk
 * backend PG di masa depan (PLAN §2.2, T-R4).
 *
 * store = { kind, raw, get, all, run, exec, tx(fn), close }
 *  - get(sql, ...params)   -> Promise<row|null>   (stmt.get)
 *  - all(sql, ...params)   -> Promise<row[]>       (stmt.all)
 *  - run(sql, ...params)   -> Promise<{changes, lastInsertRowid}>
 *  - exec(sql)             -> Promise<void>         (DDL / statement banyak)
 *  - tx(fn)                -> Promise<hasil fn(txStore)>
 *      BEGIN IMMEDIATE ... COMMIT / ROLLBACK on error.
 *      `fn` menerima store yang TERBUAT ULANG di atas DatabaseSync yang sama
 *      (dalam transaksi aktif), sehingga query di dalam fn berjalan di dalam tx.
 *  - close()               -> idempoten.
 *
 * openStoreSqlite menerima { dbPath } (buka DatabaseSync sendiri + PRAGMA,
 * sesuai openDb di src/db.js) ATAU { db } (DatabaseSync yang sudah dibuka).
 */

import { DatabaseSync } from 'node:sqlite';

const PRAGMAS = [
  'PRAGMA journal_mode=WAL;',
  'PRAGMA synchronous=NORMAL;',
  'PRAGMA temp_store=MEMORY;',
  'PRAGMA foreign_keys=ON;',
  'PRAGMA busy_timeout=5000;',
];

/** Buat store async di atas DatabaseSync.
 *  @param {object} opts { db?: DatabaseSync, dbPath?: string }
 *  @returns store object
 */
export function createSqliteStore({ db, dbPath }) {
  if (!db && !dbPath) {
    throw new Error('createSqliteStore: butuh db (DatabaseSync) atau dbPath');
  }
  let raw = db;
  let ownsDb = false;
  if (!raw) {
    raw = new DatabaseSync(dbPath);
    ownsDb = true;
  }
  if (ownsDb) {
    raw.exec(PRAGMAS.join(''));
  }
  let closed = false;

  const store = {
    kind: 'sqlite',
    get raw() { return raw; },
    get closed() { return closed; },

    async get(sql, ...params) {
      const r = raw.prepare(sql).get(...params);
      return r ? { ...r } : null; // plain object (node:sqlite row ber-null-prototype)
    },

    async all(sql, ...params) {
      return raw.prepare(sql).all(...params);
    },

    async run(sql, ...params) {
      const info = raw.prepare(sql).run(...params);
      return {
        changes: Number(info.changes ?? 0),
        lastInsertRowid: Number(info.lastInsertRowid ?? 0),
      };
    },

    async exec(sql) {
      raw.exec(sql);
      return undefined;
    },

    /**
     * Jalankan fn(txStore) dalam transaksi terisolasi:
     * BEGIN IMMEDIATE -> fn -> COMMIT; error -> ROLLBACK.
     * txStore = store baru (method identik) di atas DatabaseSync yang sama,
     * sehingga setiap query di dalam fn berada dalam tx yang sama.
     */
    async tx(fn) {
      raw.exec('BEGIN IMMEDIATE');
      const txStore = createBoundStore(raw);
      try {
        const result = await fn(txStore);
        raw.exec('COMMIT');
        return result;
      } catch (err) {
        try { raw.exec('ROLLBACK'); } catch { /* tx mungkin sudah berakhir */ }
        throw err;
      }
    },

    close() {
      if (closed) return;
      closed = true;
      try {
        // Hapus WAL side-file hanya bila kita yang membuka DB.
        if (ownsDb) raw.close();
      } catch {
        /* close idempoten — abaikan error duplikat */
      }
    },
  };

  return store;
}

/** Store terikat: method yang sama, tanpa close/tx-berantai (memakai raw tsb). */
function createBoundStore(raw) {
  return {
    kind: 'sqlite',
    raw,
    async get(sql, ...params) {
      const r = raw.prepare(sql).get(...params);
      return r ? { ...r } : null;
    },
    async all(sql, ...params) { return raw.prepare(sql).all(...params); },
    async run(sql, ...params) {
      const info = raw.prepare(sql).run(...params);
      return { changes: Number(info.changes ?? 0), lastInsertRowid: Number(info.lastInsertRowid ?? 0) };
    },
    async exec(sql) { raw.exec(sql); return undefined; },
    // tx di dalam tx: mulai tx terpusat agar tidak nested (SQLite tidak support SAVEPOINT di sini).
    tx: (fn) => {
      // Jika dipanggil dari store terikat, anggap sudah dalam tx — jalankan fn langsung.
      return Promise.resolve().then(() => fn(this));
    },
    close() { /* terikat ke raw; jangan tutup */ },
  };
}

/**
 * Buka store SQLite:
 *  - openStoreSqlite({ dbPath })  -> buka DatabaseSync sendiri + PRAGMA
 *  - openStoreSqlite({ db })     -> wrap DatabaseSync yang sudah dibuka
 * @returns {Promise<object>} store
 */
export function openStoreSqlite(opts) {
  return Promise.resolve(createSqliteStore(opts));
}

export default openStoreSqlite;
