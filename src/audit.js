/**
 * src/audit.js — audit trail semua aksi admin (FRAMEWORK v2 §5).
 *
 * Setiap aksi key (buat/rotasi/ubah kuota/hapus) dan setiap perubahan ON/OFF model
 * dicatat: apa, oleh siapa (actor), dari mana (ip), kapan (created_at), plus detail JSON.
 * Tabel: audit_log (lihat src/db.js DDL). actor default dari header x-admin-key (bukan nilai
 * key — hanya jejak 'admin:x' + fingerprint 4 char terakhir supaya tidak bocor).
 */

import { nowUnix } from './util.js';

export async function ensureAuditTable(db) {
  await db.exec(
    `CREATE TABLE IF NOT EXISTS audit_log (
       id         INTEGER PRIMARY KEY AUTOINCREMENT,
       actor      TEXT,
       action     TEXT NOT NULL,
       target     TEXT,
       detail     TEXT NOT NULL DEFAULT '{}',
       ip         TEXT,
       created_at INTEGER NOT NULL DEFAULT (unixepoch())
     )`,
  );
  await db.exec('CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at)');
  await db.exec('CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action)');
}

/** Identitas aktor dari request admin (tanpa membocorkan key penuh). */
export function actorOf(req, { fallback = 'admin' } = {}) {
  const hdr = req?.headers?.['x-admin-key'];
  if (typeof hdr === 'string' && hdr) return `${fallback}:...${hdr.slice(-4)}`;
  return fallback;
}

function ipOf(req) {
  const xff = req?.headers?.['x-forwarded-for'];
  if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  return req?.socket?.remoteAddress ?? null;
}

/**
 * recordAudit(db, { actor, action, target, detail, ip, created_at })
 * Non-fatal: kegagalan audit TIDAK boleh menggagalkan aksi bisnis.
 */
export async function recordAudit(db, { actor = 'admin', action, target = null, detail = {}, ip = null, created_at = nowUnix() } = {}) {
  if (!action) return null;
  try {
    await ensureAuditTable(db);
    const info = await db
      .prepare('INSERT INTO audit_log(actor, action, target, detail, ip, created_at) VALUES(?,?,?,?,?,?)')
      .run(String(actor), String(action), target == null ? null : String(target), JSON.stringify(detail ?? {}), ip == null ? null : String(ip), created_at);
    return Number(info.lastInsertRowid);
  } catch {
    return null;
  }
}

/** Helper request-bound: action + target + detail, aktor/ip otomatis dari req. */
export function auditFrom(req, db, action, target = null, detail = {}) {
  return recordAudit(db, { actor: actorOf(req), action, target, detail, ip: ipOf(req) });
}

/** Baca jejak audit (admin): urut terbaru dulu, bisa difilter action/limit. */
export async function listAudit(db, { limit = 200, action = null } = {}) {
  await ensureAuditTable(db);
  const n = Math.min(Math.max(Number(limit) || 200, 1), 2000);
  const rows = action
    ? await db.prepare('SELECT * FROM audit_log WHERE action=? ORDER BY id DESC LIMIT ?').all(String(action), n)
    : await db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(n);
  return rows.map((r) => ({
    id: r.id,
    actor: r.actor,
    action: r.action,
    target: r.target,
    detail: (() => {
      try {
        return JSON.parse(r.detail ?? '{}');
      } catch {
        return {};
      }
    })(),
    ip: r.ip,
    created_at: r.created_at,
  }));
}

export default recordAudit;