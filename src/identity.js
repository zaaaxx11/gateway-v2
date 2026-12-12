/**
 * src/identity.js — JWT identity adapter (HS256, pola Supabase custom-access-token).
 * makeJwtIdentityResolver({secret, audience}) -> (token) -> identity | {registered:false}
 * TIDAK pernah trust body mentah; signature H256 + aud + exp wajib lolos.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

const b64urlJson = (part) => {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
};

export function makeJwtIdentityResolver({ secret, audience = 'authenticated', issuer = null } = {}) {
  const key = String(secret ?? '').trim();
  return function resolveRegisteredIdentity(token) {
    const invalid = { registered: false, invalid: true };
    if (!key) return invalid;
    const raw = String(token ?? '').trim();
    const parts = raw.split('.');
    if (parts.length !== 3 || !parts[0] || !parts[1]) return invalid;
    const [h, p, s] = parts;
    const header = b64urlJson(h);
    if (!header || String(header.alg).toLowerCase() !== 'hs256' || header.typ !== 'JWT') return invalid;
    const want = createHmac('sha256', key).update(`${h}.${p}`).digest();
    let given;
    try {
      given = Buffer.from(s, 'base64url');
    } catch {
      return invalid;
    }
    if (given.length !== want.length || !timingSafeEqual(given, want)) return invalid;
    const claims = b64urlJson(p);
    if (!claims) return invalid;
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(Number(claims.exp)) || Number(claims.exp) <= now) return invalid;
    if (claims.aud !== audience) return invalid;
    if (issuer && claims.iss !== issuer) return invalid;
    const subject = String(claims.sub ?? '').trim();
    if (!subject) return invalid;
    // claim `registered:false` dari platform = user dikenal JWT-nya tapi belum
    // daftar di produk -> 403 (bukan 401: assertion-nya sah).
    if (claims.registered === false) return { registered: false };
    return {
      registered: true,
      verified: true,
      external_subject: subject,
      email: claims.email ?? null,
      display_name: claims.name ?? claims.user_metadata?.name ?? null,
      issuer: String(claims.iss ?? audience),
    };
  };
}

export default makeJwtIdentityResolver;
