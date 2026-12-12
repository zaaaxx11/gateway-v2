/**
 * src/auth.js — middleware auth (kontrak tests/helpers.js §auth, PLAN §4, KEPUTUSAN A/B/J).
 *  - requireKey: Authorization Bearer (case-insensitive) -> keys.verifyKey
 *      invalid/unknown -> 401 invalid_key ; disabled/expired -> 403 forbidden (KEPUTUSAN A)
 *      saldo < minRemain -> 402 insufficient_quota
 *      (KEPUTUSAN B: minRemain = max(config.minRemainUsd ?? 0.01, quota_usd * 0.01))
 *  - requireAdmin: x-admin-key vs config.adminKey via timingSafeEqual (KEPUTUSAN J:
 *      panjang berbeda -> false tanpa throw -> 403 forbidden).
 */

import { timingSafeEqual } from 'node:crypto';
import { verifyKey, generateKey, hashKey, previewOf } from './keys.js';
import { migrate as migrateDb, transaction as runTx } from './db.js';
import { makeJwtIdentityResolver } from './identity.js';

/** identity header -> {key: api_keys row} lewat akun+user key yang sudah di-bootstrap. */
async function keyFromIdentity(deps, req) {
  const config = deps.config ?? deps.state?.config ?? {};
  const header = String(config.identityHeader ?? 'x-identity-token').toLowerCase();
  const token = String(req.headers[header] ?? '').trim();
  if (!token) return null;
  let resolver = deps.resolveRegisteredIdentity;
  if (typeof resolver !== 'function') {
    if (!config.identitySecret) return { error: { http: 401, code: 'invalid_identity', message: 'identity adapter tidak tersedia' } };
    resolver = makeJwtIdentityResolver({ secret: config.identitySecret, audience: config.identityAudience ?? 'authenticated', issuer: config.identityIssuer ?? null });
  }
  let identity;
  try {
    identity = resolver(token);
  } catch {
    return { error: { http: 401, code: 'invalid_identity', message: 'identity tidak valid' } };
  }
  if (identity?.invalid) {
    return { error: { http: 401, code: 'invalid_identity', message: 'identity tidak valid' } };
  }
  if (!identity || identity.registered === false) {
    return { error: { http: 403, code: 'not_registered', message: 'identity belum terdaftar' } };
  }
  if (identity.verified === false || !identity.external_subject || !identity.issuer) {
    return { error: { http: 401, code: 'invalid_identity', message: 'identity tidak valid' } };
  }
  const db = deps.db ?? deps.state?.db;
  const find = async () => await db.prepare(`
    SELECT k.* FROM accounts a
    JOIN account_keys ak ON ak.account_id = a.id AND ak.kind='user'
    JOIN api_keys k ON k.id = ak.api_key_id
    WHERE a.issuer = ? AND a.external_subject = ? AND a.status='active' AND k.status='active'
    ORDER BY k.id DESC LIMIT 1
  `).get(String(identity.issuer), String(identity.external_subject));
  let row = await find();
  if (!row) {
    // lazy bootstrap: identity platform yang SAH otomatis punya akun+user key.
    try {
      await migrateDb(db);
      let quotaDefault = 10;
      try {
        const s = await db.prepare("SELECT value FROM settings WHERE key='user_key_quota_usd'").get();
        if (s && Number(s.value) > 0) quotaDefault = Number(s.value);
      } catch { /* default */ }
      const raw = generateKey(config.hmacSecret).raw;
      await runTx(db, async (d) => {
        await d.prepare(`INSERT INTO accounts(issuer,external_subject,email,display_name) VALUES(?,?,?,?)
          ON CONFLICT(issuer,external_subject) DO UPDATE SET updated_at=unixepoch()`)
          .run(String(identity.issuer), String(identity.external_subject), identity.email ?? null, identity.display_name ?? null);
        const account = await d.prepare('SELECT * FROM accounts WHERE issuer=? AND external_subject=?').get(String(identity.issuer), String(identity.external_subject));
        const existing = await d.prepare("SELECT ak.api_key_id FROM account_keys ak JOIN api_keys k ON k.id=ak.api_key_id WHERE ak.account_id=? AND ak.kind='user' AND k.status='active'").get(account.id);
        if (!existing) {
          const info = await d.prepare(`INSERT INTO api_keys(name,key_hash,key_preview,quota_usd,remain_usd,models,status,kind,scope)
            VALUES(?,?,?,?,?,'*','active','user','user')`).run(`user:${identity.external_subject}`, hashKey(raw, config.hmacSecret), previewOf(raw), quotaDefault, quotaDefault);
          await d.prepare("INSERT INTO account_keys(account_id,api_key_id,kind,scope) VALUES(?,?, 'user','user')").run(account.id, Number(info.lastInsertRowid));
        }
      });
      row = await find();
    } catch {
      return { error: { http: 403, code: 'not_registered', message: 'akun belum di-bootstrap' } };
    }
  }
  if (!row) {
    return { error: { http: 403, code: 'not_registered', message: 'akun belum di-bootstrap' } };
  }
  return { key: row };
}

/** timingSafeEqual yang aman utk panjang berbeda (selalu false, tanpa throw). */
export function safeEqual(a, b) {
  const ab = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  if (ab.length !== bb.length) return false;
  try {
    return timingSafeEqual(ab, bb);
  } catch {
    return false;
  }
}

export function errBody(code, type, message) {
  return { error: { type, message, code } };
}

export function requireKey(deps = {}) {
  const db = deps.db ?? deps.state?.db;
  const config = deps.config ?? deps.state?.config ?? {};
  return async function requireKeyMw(req, res, next) {
    let hdr = String(req.headers['authorization'] ?? '').trim();
    let m = /^Bearer\s+(.+)$/i.exec(hdr);
    if (!m) {
      const xkey = String(req.headers['x-api-key'] ?? '').trim();
      if (xkey) m = [null, xkey];
    }
    if (!m) {
      // jalur platform: x-identity-token (tanpa Bearer). Invalid Bearer TIDAK
      // pernah jatuh ke sini — harus 401, bukan silent-fallback.
      const idn = await keyFromIdentity(deps, req);
      if (idn?.error) {
        const e = idn.error;
        return res.status(e.http).json(errBody(e.code, e.code, e.message));
      }
      if (idn?.key) {
        const key = idn.key;
        const minRemain0 = Math.max(config.minRemainUsd ?? 0.01, (Number(key.quota_usd) || 0) * 0.01);
        if ((Number(key.remain_usd) || 0) < minRemain0) {
          return res.status(402).json(errBody('insufficient_quota', 'insufficient_quota', `Saldo tidak cukup (butuh > $${minRemain0.toFixed(4)})`));
        }
        req.key = key;
        req.identity = true;
        return next();
      }
      return res.status(401).json(errBody('invalid_key', 'invalid_key', 'Authorization: Bearer *** atau x-identity-token wajib ada'))
    }
    let v;
    try {
      v = await verifyKey(db, { secret: config.hmacSecret, raw: m[1] });
    } catch (err) {
      return res.status(500).json(errBody('internal_error', 'internal_error', `verifikasi key gagal: ${err.message}`));
    }
    if (!v.valid) {
      const http = v.http === 403 ? 403 : 401;
      const reason = v.http === 403 ? 'forbidden' : 'invalid_key';
      const msg = reason === 'forbidden' ? 'Key tidak diizinkan (disabled/expired)' : 'API key tidak valid';
      return res.status(http).json(errBody(reason, reason, msg));
    }
    const key = v.key;
    // KEPUTUSAN B: ambang saldo tipis
    const minRemain = Math.max(config.minRemainUsd ?? 0.01, (Number(key.quota_usd) || 0) * 0.01);
    if ((Number(key.remain_usd) || 0) < minRemain) {
      return res
        .status(402)
        .json(errBody('insufficient_quota', 'insufficient_quota', `Saldo tidak cukup (butuh > $${minRemain.toFixed(4)})`));
    }
    req.key = key;
    next();
  };
}

export function requireAdmin(deps = {}) {
  const config = deps.config ?? deps.state?.config ?? {};
  const expected = config.adminKey ?? deps.adminKey;
  return function requireAdminMw(req, res, next) {
    const given = req.headers['x-admin-key'];
    if (typeof given !== 'string' || !expected || !safeEqual(given, expected)) {
      return res.status(403).json(errBody('forbidden', 'forbidden', 'Admin key tidak valid'));
    }
    next();
  };
}
