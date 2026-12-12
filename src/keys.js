/**
 * src/keys.js — generate/verify API key + bulk create.
 * Kontrak: tests/helpers.js header §keys ; PLAN §3 (hash HMAC 'gw2:'+raw), §4 (bulk), §6.
 * DB HANYA menyimpan hash + preview; raw key hanya sekali di respons create (deviasi anti-9router).
 */

import { randomBytes, createHmac, timingSafeEqual, createHash, createCipheriv, createDecipheriv } from 'node:crypto';
import { migrate, transaction } from './db.js';
import { nowUnix } from './util.js';

/* ── KEY VAULT (reveal support) ────────────────────────────────────────────────
 * encryptKey/decryptKey: AES-256-GCM (iv 12B + ciphertext + tag 16B), output
 * base64url dengan prefix 'v1:'. Key 32B diturunkan dari secret lewat SHA-256
 * domain 'keyvault:' (domain BERBEDA dari HMAC 'gw2:' — hashKey/verifyKey TIDAK
 * tersentuh). Semua error = throw dengan pesan jelas; TIDAK ada proses-crash
 * path (semua lempar tertangani oleh caller/endpoint).
 */
const VAULT_PREFIX = 'v1:';
const VAULT_IV_LEN = 12;  // rekomendasi GCM
const VAULT_TAG_LEN = 16; // auth tag GCM

/** secret (string env) -> 32 byte key (SHA-256 domain 'keyvault:'). */
function vaultKey(secret) {
  return createHash('sha256').update('keyvault:' + String(secret)).digest();
}

/**
 * encryptKey(raw, secret) -> 'v1:' + base64url(iv||ciphertext||tag)
 * throw kalau secret kosong (reveal nonaktif = jangan diam-diam simpan setengah).
 */
export function encryptKey(raw, secret) {
  if (typeof secret !== 'string' || !secret.trim()) {
    throw new Error('keyVault: secret kosong — set KEY_VAULT_SECRET (tanpa vault, key baru tidak bisa di-reveal)');
  }
  if (typeof raw !== 'string' || !raw) throw new Error('keyVault: raw key kosong — tidak ada yang bisa dienkripsi');
  const iv = randomBytes(VAULT_IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', vaultKey(secret), iv);
  const ct = Buffer.concat([cipher.update(raw, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return VAULT_PREFIX + Buffer.concat([iv, ct, tag]).toString('base64url');
}

/**
 * decryptKey(blob, secret) -> raw key.
 * throw jelas kalau: format bukan 'v1:...', blob terlalu pendek/rusak, secret
 * salah (auth tag gagal), atau secret kosong. Pesan membedakan sebabnya supaya
 * operator bisa bedakan "secret berubah" vs "data korup".
 */
export function decryptKey(blob, secret) {
  if (typeof secret !== 'string' || !secret.trim()) {
    throw new Error('keyVault: secret kosong — set KEY_VAULT_SECRET yang sama dengan saat key dibuat');
  }
  if (typeof blob !== 'string' || !blob.startsWith(VAULT_PREFIX)) {
    throw new Error(`keyVault: format cipher tidak dikenal (harus 'v1:…', panjang ${String(blob ?? '').length})`);
  }
  let packed;
  try {
    packed = Buffer.from(blob.slice(VAULT_PREFIX.length), 'base64url');
  } catch {
    throw new Error('keyVault: cipher rusak — payload base64url tidak valid');
  }
  if (packed.length < VAULT_IV_LEN + VAULT_TAG_LEN) {
    throw new Error(`keyVault: cipher rusak — payload ${packed.length}B terlalu pendek (min ${VAULT_IV_LEN + VAULT_TAG_LEN}B)`);
  }
  const iv = packed.subarray(0, VAULT_IV_LEN);
  const tag = packed.subarray(packed.length - VAULT_TAG_LEN);
  const ct = packed.subarray(VAULT_IV_LEN, packed.length - VAULT_TAG_LEN);
  const decipher = createDecipheriv('aes-256-gcm', vaultKey(secret), iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('keyVault: dekripsi gagal — secret berbeda dari saat key dibuat, atau cipher korup');
  }
}

const keyCursors = new Map();
const keyStates = new Map();
const KEY_COOLDOWN_MS = 15_000; // 15s — cukup untuk rate limit, cepat recovery

/**
 * isKeyError(status, errText) -> true jika error adalah key-level (401/402/403 atau
 * pesan quota/unauthorized). 404, 5xx, network errors BUKAN key error — jangan mark
 * key gagal karena upstream sedang down atau model tidak ditemukan.
 */
export function isKeyError(status, errText) {
  const s = Number(status);
  // Hanya 401/402/403 yang pasti key error. 429 = provider-level rate limit.
  if ([401, 402, 403].includes(s)) return true;
  const t = String(errText ?? '').toLowerCase();
  return /quota|unauthorized|invalid.{0,10}(api.?key|token)|insufficient(?:.{0,5}quota|_quota)/.test(t);
}

export function keyPreview(key) { return '...' + String(key).slice(-4); }
function keyIdentity(provider, key) {
  const name = String(provider?.name ?? provider ?? 'default').trim().toLowerCase();
  return `${name}:${createHash('sha256').update(String(key)).digest('hex')}`;
}
export function pickProviderKey(provider, { strategy = provider?.strategy ?? 'round_robin', exclude = [] } = {}) {
  const keys = Array.isArray(provider) ? provider : (provider?.api_keys ?? (provider?.api_key ? [provider.api_key] : []));
  const blocked = new Set(exclude);

  const now = Date.now();
  const available = keys.map((key, index) => ({ key, index })).filter((x) => {
    if (blocked.has(x.index)) return false;
    const state = keyStates.get(keyIdentity(provider, x.key));
  if (!state || state.cooldown_until <= now) {
    // cooldown expired -> reset for fresh start
    if (state?.cooldown_until && state.cooldown_until <= now) {
      state.fails = 0; state.status = 'unknown'; state.cooldown_until = 0;
      keyStates.set(keyIdentity(provider, x.key), state);
    }
    return true;
  }
  return false;
  });
  if (!available.length) return { key: null, index: null, strategy, total: keys.length };
  const name = String(provider?.name ?? 'default').trim().toLowerCase();
  const pos = strategy === 'failover' ? 0 : (keyCursors.get(name) ?? 0) % available.length;
  const picked = available[pos];
  if (strategy !== 'failover') keyCursors.set(String(provider?.name ?? 'default').trim().toLowerCase(), (pos + 1) % available.length);
  return { ...picked, strategy, total: keys.length };
}
export function noteKeyFailure(provider, index, errorCode = '') {
  // Gate: jangan mark key gagal untuk non-key errors (404 model not found,
  // 5xx upstream error, network timeout). Health probe / startup probe yang
  // kena 404/502/503 tidak boleh merotasi key ke cooldown.
  if (errorCode && !isKeyError(errorCode)) {
    console.log(`[keys] noteKeyFailure SKIPPED — not a key error: ${errorCode}`);
    return { skipped: true, reason: 'not_key_error', errorCode };
  }
  const keys = Array.isArray(provider) ? provider : (provider?.api_keys ?? []); const k = keyIdentity(provider, keys[index]);
  const old = keyStates.get(k) ?? { fails: 0, cooldown_until: 0, status: 'unknown', last_error: null };
  old.fails += 1;
  // 429 / rate_limit = transient → cooldown pendek. 401/403 = auth failure → cooldown panjang.
  const isAuth = /invalid|unauthorized|forbidden|401|403/.test(String(errorCode));
  const cd = isAuth ? KEY_COOLDOWN_MS * 3 : KEY_COOLDOWN_MS; // auth fail = 3x longer (45s vs 15s)
  old.cooldown_until = Date.now() + cd;
  old.status = 'cooldown';
  old.last_error = errorCode || 'request_failed';
  keyStates.set(k, old); return { ...old };
}
export function noteKeySuccess(provider, index) { const keys = Array.isArray(provider) ? provider : (provider?.api_keys ?? []); const v = { fails: 0, cooldown_until: 0, status: 'working', last_error: null }; keyStates.set(keyIdentity(provider, keys[index]), v); return { ...v }; }
export function keyHealth(provider) { const keys = Array.isArray(provider) ? provider : (provider?.api_keys ?? []); return keys.map((k) => { const s = { ...(keyStates.get(keyIdentity(provider, k)) ?? { fails: 0, cooldown_until: 0, status: 'unknown', last_error: null }) }; if (s.cooldown_until && s.cooldown_until <= Date.now()) { s.status = s.fails > 10 ? 'failed' : 'unknown'; s.cooldown_until = 0; } return { preview: keyPreview(k), ...s }; }); }
export function __resetKeyState() { keyCursors.clear(); keyStates.clear(); }

/** raw = 'sk-azezmen-' + 32 char base64url (randomBytes(24)). */
export function generateKey(secret) {
  const raw = 'sk-azezmen-' + randomBytes(24).toString('base64url');
  return {
    raw,
    hash: secret ? hashKey(raw, secret) : null,
    preview: previewOf(raw),
  };
}

/** HMAC-SHA256(secret, 'gw2:'+raw) hex. */
export function hashKey(raw, secret) {
  return createHmac('sha256', secret).update('gw2:' + raw).digest('hex');
}

/** 'sk-xxxx…abcd' = 6 char awal + '…' + 4 char akhir. */
export function previewOf(raw) {
  return String(raw).slice(0, 6) + '…' + String(raw).slice(-4);
}

async function insertKey(db, { name, key_hash, key_preview, quota_usd, models = '*', status = 'active', expires_at = null, kind = 'external', scope = 'external' }) {
  const info = await db
    .prepare(
      `INSERT INTO api_keys (name, key_hash, key_preview, quota_usd, remain_usd, models, status, expires_at, kind, scope)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(name, key_hash, key_preview, quota_usd, quota_usd, models, status, expires_at, kind, scope);
  return Number(info.lastInsertRowid);
}

/**
 * createKey(db, {secret, name, quota_usd, models, expires_at, status, raw})
 * -> row api_keys + {key: raw} (raw hanya di respons, tidak masuk kolom DB).
 */
export async function createKey(db, { secret, name, quota_usd = 10, models = '*', expires_at = null, status = 'active', raw = null, kind = 'external', scope = 'external' } = {}) {
  // Existing v1/temp databases are upgraded lazily before key writes.
  await migrate(db);
  const g = raw ? { raw } : generateKey(secret);
  const key_hash = hashKey(g.raw, secret);
  const key_preview = previewOf(g.raw);
  return await transaction(db, async (d) => {
    const id = await insertKey(d, { name, key_hash, key_preview, quota_usd, models, status, expires_at, kind, scope });
    const row = await d.prepare('SELECT * FROM api_keys WHERE id = ?').get(id);
    return { ...row, key: g.raw, key_preview, id };
  });
}

/**
 * bulkCreate(db, opts) -> {created, failed} — TIDAK throw utk item duplikat.
 * Mode A (generate): {secret, prefix, count, quota_usd} -> nama `${prefix}-${i}`.
 * Mode B (paste):    {secret, keys:[{name, quota_usd, key?}]} -> key literal tanpa 'sk-' di-encode base64url penuh
 *                    supaya tetap regex-safe; dengan key -> pakai raw itu (hash saja, `key` TIDAK dikembalikan).
 * Duplikat (name UNIQUE/tabr key_hash UNIQUE) -> masuk failed:[{name,error}] dengan pesan /dup|exist/.
 */
export async function bulkCreate(db, { secret, keys, prefix = 'key', count = 0, quota_usd = 10, models = '*', expires_at = null } = {}) {
  const items = Array.isArray(keys)
    ? keys.map((k) => ({
        name: k.name,
        quota_usd: k.quota_usd ?? quota_usd,
        raw:
          k.key != null
            ? /^[A-Za-z0-9_-]{43}$/.test(k.key)
              ? 'sk-' + Buffer.from(k.key, 'base64url').toString('base64url')
              : k.key
            : generateKey(secret).raw,
        given: k.key != null,
      }))
    : Array.from({ length: count }, (_, i) => ({
        name: `${prefix}-${i + 1}`,
        quota_usd,
        raw: generateKey(secret).raw,
        given: false,
      }));

  const created = [];
  const failed = [];
  const seenNames = new Set(); // duplikat name dalam satu batch -> failed (DB tdk UNIQUE name)
  for (const it of items) {
    if (seenNames.has(it.name)) {
      failed.push({ name: it.name, error: `duplicate name: "${it.name}" already exists` });
      continue;
    }
    seenNames.add(it.name);
    try {
      await createKey(db, { secret, name: it.name, quota_usd: it.quota_usd, models, expires_at, raw: it.raw });
      created.push({ name: it.name, id: undefined, key_preview: previewOf(it.raw), key: it.raw });
      const last = created[created.length - 1];
      const _row = await db.prepare('SELECT id FROM api_keys WHERE key_hash = ?').get(hashKey(it.raw, secret));
      last.id = _row?.id;
    } catch (err) {
      const msg = String(err?.message || err);
      failed.push({
        name: it.name,
        error: /UNIQUE constraint failed: api_keys\.name/i.test(msg)
          ? `duplicate name: "${it.name}" already exists`
          : /UNIQUE constraint failed: api_keys\.key_hash/i.test(msg)
            ? `duplicate key: key already exists`
            : msg,
      });
    }
  }
  return { created, failed };
}

/**
 * verifyKey(db, {secret, raw}) ->
 *   {valid:true, key} | {valid:false, reason:'invalid_key', http:401}
 *   | {valid:false, reason:'forbidden', http:403}  (status disabled / expired — Keputusan A)
 */
export async function verifyKey(db, { secret, raw } = {}) {
  if (typeof raw !== 'string' || !raw) return { valid: false, reason: 'invalid_key', http: 401 };
  const hash = hashKey(raw, secret);
  // PG compat: .get() async -> WAJIB await (kalau tidak, row=Promise -> Buffer.from(undefined) meledak).
  const row = await db.prepare('SELECT * FROM api_keys WHERE key_hash = ?').get(hash);
  if (!row) return { valid: false, reason: 'invalid_key', http: 401 };
  // sanity timing-safe compare (hash sudah dari lookup — tetap sesuai pola safeEqual)
  const a = Buffer.from(row.key_hash, 'utf8');
  const b = Buffer.from(hash, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { valid: false, reason: 'invalid_key', http: 401 };
  if (row.status !== 'active') return { valid: false, reason: 'forbidden', http: 403, key: row };
  if (row.expires_at != null && Number(row.expires_at) < nowUnix())
    return { valid: false, reason: 'forbidden', http: 403, key: row };
  return { valid: true, key: row };
}
