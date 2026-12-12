/**
 * src/store/pg/pool.js — Pool pg untuk backend PostgreSQL.
 *
 * Type parser (PLAN §3.1, T-R6): pg mengembalikan int8 (OID 20) dan
 * NUMERIC (OID 1700) sebagai string; COUNT(*)/SUM(bigint) juga int8.
 * Dipasang parser Number agar BIGINT/COUNT/SUM jadi number, bukan string.
 */

import pg from 'pg';
import { Pool } from 'pg';

// Oid 20 = int8 (BIGINT, COUNT(*), SUM(bigint)); 1700 = NUMERIC.
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));

/**
 * Buat pool sesuai opsi.
 * @param {object} opts { connectionString?: string, max?: number }
 * @returns {import('pg').Pool}
 */
export function createPool(opts = {}) {
  const pool = new Pool({
    connectionString: opts.connectionString,
    max: opts.max ?? 5,
  });
  // Terapkan search_path di setiap koneksi baru (driver pg tidak persist
  // `SET search_path` antar-panggilan query() pada koneksi berbeda di pool).
  if (opts.searchPath) {
    pool.on('connect', (client) => {
      client.query(`SET search_path TO ${opts.searchPath}`).catch(() => {});
    });
  }
  // Jaga agar error pool tidak crash proses.
  pool.on('error', () => { /* connection error ditangani per query */ });
  return pool;
}

export default createPool;
