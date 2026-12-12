/**
 * src/store/pg/index.js — Adapter PostgreSQL (pg Pool) untuk lapisan store async.
 *
 * Kontrak IDENTIK dengan src/store/sqlite (PLAN §2.2, T-R4):
 *   store = { kind, raw, get, all, run, exec, tx(fn), close }
 *
 * Semantik PG vs SQLite yang diadaptasi:
 *  - Placeholder: `?` SQLite -> `$n` PostgreSQL (dikonversi otomatis per query).
 *  - exec(): PG tidak punya ekivalen multi-statement di driver -> dipakai untuk
 *    DDL tunggal; DDL multi-tabel dijalankan lewat execDDL() helper.
 *  - run(): RETURNING id -> lastInsertRowid (number); rowCount -> changes.
 *    Untuk INSERT tanpa RETURNING, lastInsertRowid = 0.
 *  - tx(fn): BEGIN/COMMIT/ROLLBACK pada SATU koneksi dari pool;
 *    store terikat (fn) memakai koneksi tx yang sama -> atomisitas (R2/T-R4).
 *
 * openStorePg({ connectionString, max }) -> Promise<store>.
 * connectionString dari env DATABASE_URL (PLAN §6); wajib non-kosong.
 */

import { createPool } from './pool.js';

/** Konversi placeholder SQLite (`?`) ke PostgreSQL (`$1, $2, ...`). */
function toPgSql(sql, paramCount) {
  // Ganti setiap `?` (diluar string literal sederhana) dengan $n berurutan.
  let i = 0;
  let inStr = false;
  let out = '';
  for (let k = 0; k < sql.length; k++) {
    const c = sql[k];
    if (c === "'" ) { inStr = !inStr; out += c; continue; }
    if (!inStr && c === '?') { i++; out += '$' + i; continue; }
    out += c;
  }
  return out;
}

/**
 * Buat store async di atas pool pg.
 * @param {object} opts { pool?, connectionString?, max?, searchPath? }
 *   - pool: Pool yang sudah dibuat (untuk tes / reuse)
 *   - connectionString: alternatif (make pool sendiri)
 *   - searchPath: opsional, set per client (mis. 'gw2_test')
 */
export function createPgStore(opts = {}) {
  const ownsPool = !opts.pool;
  const pool = opts.pool ?? createPool({
    connectionString: opts.connectionString,
    max: opts.max,
  });
  if (!opts.pool && !opts.connectionString) {
    throw new Error('createPgStore: butuh connectionString atau pool');
  }
  let closed = false;

  /** Ambil client; set search_path bila diminta. */
  async function client() {
    const c = await pool.connect();
    if (opts.searchPath) {
      await c.query(`SET search_path TO ${opts.searchPath}`);
    }
    return c;
  }

  const store = {
    kind: 'pg',
    get raw() { return pool; },
    get closed() { return closed; },

    /** get(sql, ...params) -> row|null. `?` dikonversi ke $n. */
    async get(sql, ...params) {
      const c = await client();
      try {
        const r = await c.query(toPgSql(sql, params.length), params);
        return r.rows[0] ? { ...r.rows[0] } : null;
      } finally {
        c.release();
      }
    },

    /** all(sql, ...params) -> row[] */
    async all(sql, ...params) {
      const c = await client();
      try {
        const r = await c.query(toPgSql(sql, params.length), params);
        return r.rows.map((row) => ({ ...row }));
      } finally {
        c.release();
      }
    },

    /**
     * run(sql, ...params) -> { changes, lastInsertRowid }.
     * - INSERT dengan RETURNING id: lastInsertRowid diisi (number, sesuai
     *   kontrak SQLite: angka, bukan string).
     * - Tanpa RETURNING: lastInsertRowid = 0.
     * - UPDATE/DELETE: changes = rowCount.
     */
    async run(sql, ...params) {
      let pgSql = toPgSql(sql, params.length);
      let wantsId = false;
      // Jika INSERT tanpa RETURNING, tambahkan `RETURNING id` untuk
      // lastInsertRowid (mirip lastInsertRowid SQLite).
      if (/^\s*INSERT\b/i.test(pgSql) && !/RETURNING\b/i.test(pgSql)) {
        pgSql = pgSql.replace(/;\s*$/, '') + ' RETURNING id';
        wantsId = true;
      }
      const c = await client();
      try {
        const r = await c.query(pgSql, params);
        return {
          changes: Number(r.rowCount ?? 0),
          lastInsertRowid: wantsId && r.rows[0] ? Number(r.rows[0].id) : 0,
        };
      } finally {
        c.release();
      }
    },

    /**
     * exec(sql) -> void. DDL tunggal. Untuk multi-statement DDL,
     * gunakan execDDL (helper bawah) — driver pg menolak multi-statement
     * dalam satu query() untuk alasan keamanan.
     */
    async exec(sql) {
      const c = await client();
      try {
        await c.query(sql);
        return undefined;
      } finally {
        c.release();
      }
    },

    /**
     * tx(fn) -> hasil fn(txStore). BEGIN...COMMIT / ROLLBACK pada SATU
     * koneksi pool. txStore terikat ke koneksi tx (query di dalam fn
     * JANGAN jalan di pool global -> atomisitas, R2/T-R4/PLAN §2.2).
     */
    async tx(fn) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const txStore = createBoundStore(c);
        try {
          const result = await fn(txStore);
          await c.query('COMMIT');
          return result;
        } catch (err) {
          try { await c.query('ROLLBACK'); } catch { /* tx mungkin sudah berakhir */ }
          throw err;
        }
      } finally {
        c.release();
      }
    },

    close() {
      if (closed) return;
      closed = true;
      if (ownsPool) {
        try { pool.end(); } catch { /* close idempoten */ }
      }
    },
  };

  return store;
}

/** Store terikat ke KONEKSI tx: method identik, query di koneksi tx. */
function createBoundStore(client) {
  return {
    kind: 'pg',
    raw: client,
    async get(sql, ...params) {
      const r = await client.query(toPgSql(sql, params.length), params);
      return r.rows[0] ? { ...r.rows[0] } : null;
    },
    async all(sql, ...params) {
      const r = await client.query(toPgSql(sql, params.length), params);
      return r.rows.map((row) => ({ ...row }));
    },
    async run(sql, ...params) {
      let pgSql = toPgSql(sql, params.length);
      let wantsId = false;
      if (/^\s*INSERT\b/i.test(pgSql) && !/RETURNING\b/i.test(pgSql)) {
        pgSql = pgSql.replace(/;\s*$/, '') + ' RETURNING id';
        wantsId = true;
      }
      const r = await client.query(pgSql, params);
      return {
        changes: Number(r.rowCount ?? 0),
        lastInsertRowid: wantsId && r.rows[0] ? Number(r.rows[0].id) : 0,
      };
    },
    async exec(sql) {
      await client.query(sql);
      return undefined;
    },
    // tx di dalam tx: sudah dalam tx (koneksi terikat) — jalankan fn langsung
    // pada store terikat yang sama (tidak nested; PLAN §2.2).
    tx: (fn) => Promise.resolve().then(() => fn(this)),
    close() { /* terikat ke tx; jangan tutup */ },
  };
}

/**
 * Jalankan DDL multi-statement (file SQL) per statement pada satu client.
 * @param {import('pg').Pool} pool
 * @param {string} sqlFileIsi konten SQL (dipisah per statement `;`)
 * @param {string} [searchPath]
 */
export async function execDDL(pool, sqlIsi, searchPath) {
  const c = await pool.connect();
  try {
    if (searchPath) await c.query(`SET search_path TO ${searchPath}`);
    // Pecah per statement; simpan SET search_path bila ada di awal file.
    const statements = sqlIsi
      .split(/;\s*(?:\n|$)/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !/^\s*\/\*/.test(s));
    for (const st of statements) {
      await c.query(st);
    }
    return undefined;
  } finally {
    c.release();
  }
}

/**
 * Buka store PG:
 *  - openStorePg({ connectionString }) -> buat pool sendiri, close() menutupnya
 *  - openStorePg({ pool })            -> wrap pool yang sudah ada (close idempoten)
 *  - openStorePg({ connectionString, searchPath }) -> set search_path per klien
 * @returns {Promise<object>} store
 */
export function openStorePg(opts = {}) {
  return Promise.resolve(createPgStore(opts));
}

export { createBoundStore };
export default openStorePg;
