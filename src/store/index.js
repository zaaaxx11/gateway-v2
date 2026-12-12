/**
 * src/store/index.js — Entry point lapisan storage async (PLAN §2.2).
 *
 * openStore(config) -> Promise<store>
 *  - config = { dbBackend: 'sqlite'|'postgres', dbPath?, db?, connectionString?, pool? }
 *  - backend 'sqlite' -> src/store/sqlite (Fase A)
 *  - backend 'postgres'/'pg' -> src/store/pg (Fase B) — butuh connectionString
 *    (env DATABASE_URL) atau pool yang sudah dibuat.
 *
 * store:
 *  { kind, raw, get, all, run, exec, tx(fn), close }
 *  Semua method adalah async (Promise), meski eksekusi SQLite-nya sinkron,
 *  sehingga kontrak pemanggil identik saat backend PG (pool) hadir.
 *
 * Catatan: file ini HANYA menambahi; tidak mengubah src/db.js atau file src
 * lama apa pun. Perubahan fase B: menambah branch postgres + import pg.
 */

import { openStoreSqlite } from './sqlite/index.js';
import { openStorePg, createPgStore } from './pg/index.js';

/**
 * Buka store sesuai konfigurasi.
 * @param {object} config { dbBackend?: 'sqlite'|'postgres', dbPath?: string, db?: DatabaseSync,
 *   connectionString?: string, max?: number, searchPath?: string }
 * @returns {Promise<object>} store async
 */
export function openStore(config = {}) {
  const backend = config.dbBackend ?? 'sqlite';
  if (backend === 'sqlite') {
    return openStoreSqlite(config);
  }
  if (backend === 'pg' || backend === 'postgres') {
    // Backend PostgreSQL (Fase B). Butuh connectionString (env DATABASE_URL)
    // ATAU pool yang sudah dibuka. Lihat src/store/pg/index.js.
    if (!config.connectionString && !config.pool) {
      return Promise.reject(
        new Error('openStore: backend "postgres" butuh connectionString (DATABASE_URL) atau pool')
      );
    }
    return openStorePg(config);
  }
  return Promise.reject(new Error(`openStore: dbBackend tidak dikenal: ${String(backend)}`));
}

export { openStoreSqlite } from './sqlite/index.js';
export { openStorePg, createPgStore } from './pg/index.js';
export { createPool } from './pg/pool.js';

export default openStore;
