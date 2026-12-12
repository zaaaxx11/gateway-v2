/**
 * src/request-log.js — pencatat ringan tiap request masuk (IP, model, body preview).
 * Dipakai oleh halaman "Upstream" di admin UI untuk monitoring realtime.
 *
 * TABEL: gw2.request_log
 *   id, request_id, ip, method, path, model, body_json (max 800 char),
 *   user_key_id, user_key_preview, created_at
 *
 * RETENSI: baris > 24 jam dihapus otomatis tiap 30 menit oleh server.js (best-effort).
 */
import { readFileSync } from 'node:fs';
import { join, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const nowSec = () => Math.floor(Date.now() / 1000);

/** Simpan satu request ke request_log. Dipanggil di finalize callback v1 handlers. */
export function logRequest(db, opts = {}) {
  if (!db) return;
  const {
    request_id, ip, method = 'POST', path = '/v1/chat/completions',
    model, body_json, user_key_id, user_key_preview,
  } = opts;
  try {
      const stmt = db.prepare(`INSERT INTO request_log (request_id, ip, method, path, model, body_json, user_key_id, user_key_preview, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const result = stmt.run(request_id ?? '', ip ?? 'unknown', method, path, model ?? '', body_json ?? '', user_key_id ?? null, user_key_preview ?? '', nowSec());
      // PG compat: .run() mungkin Promise; SQLite: sinkron. Promise.reject -> best-effort ignore.
      if (result && typeof result.then === 'function') result.catch(() => {});
    } catch { /* best-effort */ }
}

/** Baris terbaru dari request_log (monitoring). */
export function recentRequestLog(db, { limit = 100, offset = 0, ip, model, minutes = 60 } = {}) {
  if (!db) return [];
  const clauses = ['1=1'];
  const params = [];
  if (ip) { clauses.push('ip LIKE ?'); params.push(`%${ip}%`); }
  if (model) { clauses.push('lower(model) LIKE ?'); params.push(`%${String(model).toLowerCase()}%`); }
  if (minutes > 0) {
    clauses.push('created_at >= ?');
    params.push(nowSec() - minutes * 60);
  }
  const Q = `SELECT id, request_id, ip, method, path, model, body_json, user_key_preview, created_at FROM request_log WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ${Number(limit)} OFFSET ${Number(offset)}`;
    try {
      const rows = db.prepare(Q).all(...params);
      // PG compat: .all() mungkin Promise (async), SQLite: sinkron.
      if (rows && typeof rows.then === 'function') return rows.then(r => r).catch(() => []);
      return Array.isArray(rows) ? rows : [];
    } catch { return []; }
}

/** Hapus baris > retensi. Dipanggil berkala dari server.js. */
export function pruneRequestLog(db, { maxAgeH = 26 } = {}) {
  if (!db) return;
  try {
    const result = db.prepare('DELETE FROM request_log WHERE created_at < ?').run(nowSec() - maxAgeH * 3600);
    // PG compat: .run() mungkin Promise
    if (result && typeof result.then === 'function') result.catch(() => {});
  } catch { /* best-effort */ }
}