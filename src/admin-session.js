/**
 * src/admin-session.js — session-cookie auth untuk Admin UI (hardening).
 *
 * GANTI jalur localStorage -> header x-admin-key dengan HttpOnly cookie:
 *   POST   /admin/session {key} -> set cookie gw_admin_session (hmac expiry)
 *   DELETE /admin/session       -> clear cookie
 *
 * - verifyAdminKey: timingSafeEqual vs config.adminKey (panjang beda -> false).
 * - cookie value = `<expiry>.<hmac_sha256(ADMIN_KEY, expiry)>` — stateless,
 *   tanpa tabel; expired -> 403.
 * - verifyAdminSession(req,res,next): cookie valid ATAU header x-admin-key
 *   (kompatibilitas sementara; header di-log biar migrasi terukur).
 * - ipAllowlist: config.adminIpAllowlist (CSV) kosong = nonaktif; request
 *   dari IP luar daftar -> 403. req.ip dipakai hanya kalau trust proxy set,
 *   fallback req.socket.remoteAddress (jangan percaya header spoofable).
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { errBody, safeEqual } from './auth.js';

export const SESSION_COOKIE = 'gw_admin_session';
const SESSION_TTL_MS = 12 * 3600 * 1000;
const LOGIN_MAX = 5;
const LOGIN_WINDOW_MS = 60 * 1000;

/** IP klien: trust-proxy aware, fallback socket. */
export function clientIp(req) {
  if (req.app?.get?.('trust proxy') && req.ip) return String(req.ip);
  return String(req.socket?.remoteAddress ?? req.ip ?? '');
}

/** timingSafeEqual vs adminKey (KEPUTUSAN J: panjang beda -> 403, tanpa throw). */
export function verifyAdminKey(given, expected) {
  if (typeof given !== 'string' || !expected) return false;
  return safeEqual(given, expected);
}

/* ── rate limit login per-IP (in-memory, 5/menit) ─────────────────────────── */
const loginHits = new Map(); // ip -> [ts,...]

export function loginAllowed(ip) {
  const now = Date.now();
  const arr = (loginHits.get(ip) ?? []).filter((t) => now - t < LOGIN_WINDOW_MS);
  if (arr.length >= LOGIN_MAX) {
    loginHits.set(ip, arr);
    return false;
  }
  arr.push(now);
  loginHits.set(ip, arr);
  return true;
}

export function resetLoginLimiter() {
  loginHits.clear();
}

/* ── cookie sign/verify ────────────────────────────────────────────────────── */
export function signSessionCookie(adminKey, ttlMs = SESSION_TTL_MS, now = Date.now()) {
  const exp = Math.floor((now + ttlMs) / 1000);
  const sig = createHmac('sha256', String(adminKey)).update(String(exp)).digest('hex');
  return `${exp}.${sig}`;
}

/** null kalau format rusak / expired / signature tak cocok. */
export function verifySessionCookie(value, adminKey, now = Date.now()) {
  if (typeof value !== 'string') return null;
  const i = value.indexOf('.');
  if (i < 0) return null;
  const exp = Number(value.slice(0, i));
  const sig = value.slice(i + 1);
  if (!Number.isFinite(exp) || !sig) return null;
  if (exp <= Math.floor(now / 1000)) return null;
  const want = createHmac('sha256', String(adminKey)).update(value.slice(0, i)).digest('hex');
  try {
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(want, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  } catch {
    return null;
  }
  return exp;
}

function cookieHeader(value, maxAgeMs) {
  const parts = [
    `${SESSION_COOKIE}=${value}`,
    'Path=/',
    'HttpOnly',
    // Lax (bukan Strict): UI panel bisa diakses dari hostname lain (admin-gw vs
    // gateway.example) — Strict MEMBUAT browser tidak mengirim cookie saat
    // navigasi lintas-host sehingga login selalu gagal. CSRF tetap tertahan
    // oleh HttpOnly + verifikasi HMAC + SameSite=Lax (hanya top-level nav).
    'SameSite=Lax',
    `Max-Age=${Math.floor(maxAgeMs / 1000)}`,
  ];
  return parts.join('; ');
}

export function clearSessionCookie(res) {
  res.set('Set-Cookie', cookieHeader('', 0) + '; Secure');
}

function setSessionCookie(res, value) {
  res.set('Set-Cookie', cookieHeader(value, SESSION_TTL_MS));
}

// Secure hanya kalau request sebenarnya https (produksi di belakang TLS).
// Kalau http (local/dev/test/biar curl kerja) cookie TETAP diset (tanpa Secure)
// supaya flow login tidak patah — SameSite=Strict + HttpOnly sudah menahan CSRF.
// Secure: kalau request datang lewat hostname publik (bukan loopback), cookie
// HARUS Secure — browser modern menolak SameSite=None tanpa Secure, dan kita
// di belakang TLS terminator (Cloudflare/nginx) yang tidak selalu meneruskan
// X-Forwarded-Proto ke app. Loopback/localhost tetap tanpa Secure supaya
// curl/dev tidak patah.
function wantSecure(req) {
  const proto = String(req.headers?.['x-forwarded-proto'] ?? '').split(',')[0].trim();
  if (proto) return proto === 'https';
  if (req.socket?.encrypted || req.connection?.encrypted) return true;
  const host = String(req.headers?.host ?? '').toLowerCase().split(':')[0];
  return !(host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '');
}

/* ── middleware ────────────────────────────────────────────────────────────── */
/** Terima cookie valid ATAU header x-admin-key (header = compat sementara). */
export function verifyAdminSession(deps = {}) {
  const config = deps.config ?? deps.state?.config ?? {};
  const expected = config.adminKey ?? deps.adminKey;
  const logger = deps.logger;
  return function verifyAdminSessionMw(req, res, next) {
    const cookie = String(req.headers?.cookie ?? '')
      .split(';')
      .map((c) => c.trim())
      .find((c) => c.startsWith(`${SESSION_COOKIE}=`));
    if (cookie) {
      const raw = cookie.slice(SESSION_COOKIE.length + 1);
      if (verifySessionCookie(raw, expected)) return next();
    }
    // compat: header lama (migrasi terukur)
    const hdr = req.headers['x-admin-key'];
    if (typeof hdr === 'string' && verifyAdminKey(hdr, expected)) {
      logger?.warn?.('admin-session: compat header x-admin-key dipakai ip=%s path=%s', clientIp(req), req.path);
      return next();
    }
    return res.status(403).json(errBody('forbidden', 'forbidden', 'Sesi admin tidak valid'));
  };
}

/** Allowlist IP untuk /admin/*. Kosong/non-array = nonaktif. */
export function ipAllowlist(deps = {}) {
  const config = deps.config ?? deps.state?.config ?? {};
  const list = Array.isArray(config.adminIpAllowlist) ? config.adminIpAllowlist.filter(Boolean) : [];
  if (!list.length) return function ipAllowlistDisabled(_req, _res, next) { next(); };
  const set = new Set(list);
  return function ipAllowlistMw(req, res, next) {
    const ip = clientIp(req);
    // cocok persis; IPv4-mapped IPv6 (::ffff:x) dinormalisasi
    const norm = ip.replace(/^::ffff:/, '');
    if (set.has(ip) || set.has(norm)) return next();
    return res.status(403).json(errBody('forbidden', 'forbidden', 'IP tidak diizinkan untuk endpoint admin'));
  };
}

/** Endpoint session (dipanggil dari router admin). */
export function sessionEndpoints(deps = {}) {
  const config = deps.config ?? deps.state?.config ?? {};
  const expected = config.adminKey ?? deps.adminKey;
  return {
    /** POST /admin/session {key} -> {ok:true} + Set-Cookie (rate-limited 5/menit/IP). */
    login: (req, res) => {
      const ip = clientIp(req);
      if (!loginAllowed(ip)) {
        return res.status(403).json(errBody('forbidden', 'forbidden', 'Terlalu banyak percobaan login — coba lagi sebentar'));
      }
      const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
      if (!verifyAdminKey(key, expected)) {
        return res.status(403).json(errBody('forbidden', 'forbidden', 'Admin key tidak valid'));
      }
      setSessionCookie(res, signSessionCookie(expected), wantSecure(req));
      return res.json({ ok: true });
    },
    /** DELETE /admin/session -> {ok:true} + clear cookie. */
    logout: (_req, res) => {
      clearSessionCookie(res);
      return res.json({ ok: true });
    },
  };
}