/**
 * tests/keys-vault.test.js — Key Vault (reveal) round-trip + endpoint reveal.
 * Kontrak:
 *   encryptKey(raw, secret) -> 'v1:' + base64url(iv||ct||tag)  (AES-256-GCM)
 *   decryptKey(blob, secret) -> raw ; throw jelas kalau blob rusak / secret salah
 *   POST /admin/keys            -> simpan key_cipher (kalau KEY_VAULT_SECRET set)
 *   GET  /admin/keys            -> TIDAK memuat key_cipher
 *   POST /admin/keys/:id/reveal -> 200 {key} key baru ; 422 key cipher-null ; 404 key tidak ada
 *                                  + audit 'key_reveal' tercatat
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { encryptKey, decryptKey, generateKey } from '../src/keys.js';
import {
  tempDb,
  seedRate,
  seedPricing,
  seedKey,
  writeProvidersFile,
  mockEnv,
  bootApp,
  get,
  TEST_HMAC_SECRET,
  TEST_ADMIN_KEY,
} from './helpers.js';

const VAULT_SECRET = 'vault-secret-0123456789abcdef-xyz';
const VAULT_SECRET_OTHER = 'vault-secret-BERBEDA-987654321';

describe('keys vault', () => {
  test('round-trip encrypt/decrypt — format v1:base64url, raw pulih persis', () => {
    for (let i = 0; i < 50; i++) {
      const raw = generateKey().raw;
      const blob = encryptKey(raw, VAULT_SECRET);
      assert.ok(blob.startsWith('v1:'), `blob harus berawalan 'v1:', dapat "${blob.slice(0, 8)}…"`);
      assert.match(blob.slice(3), /^[A-Za-z0-9_-]+$/, 'payload harus base64url (url-safe)');
      assert.equal(decryptKey(blob, VAULT_SECRET), raw, 'decrypt(encrypt(raw)) === raw');
    }
    // IV acak: raw yang sama -> cipher berbeda (no deterministic-encryption leak)
    const raw = 'sk-fixed-test-key-value-0123456789';
    const a = encryptKey(raw, VAULT_SECRET);
    const b = encryptKey(raw, VAULT_SECRET);
    assert.notEqual(a, b, 'IV acak — ciphertext tidak boleh deterministik');
    assert.equal(decryptKey(a, VAULT_SECRET), raw);
    assert.equal(decryptKey(b, VAULT_SECRET), raw);
  });

  test('decrypt blob rusak -> throw jelas (bukan balik nilai sampah)', () => {
    const blob = encryptKey('sk-broken-ref-test-key-1', VAULT_SECRET);
    for (const corrupted of [
      'v1:' + blob.slice(3).slice(0, -6) + 'XXXXXX',          // payload terganggu
      'v1:' + Buffer.from('coruptedpayload').toString('base64url'), // terlalu pendek
      'v2:' + blob.slice(3),                                // prefix versi salah
      blob.slice(3),                                        // payload valid tapi tanpa prefix 'v1:'
      'v1:',                                                // payload kosong
    ]) {
      assert.throws(() => decryptKey(corrupted, VAULT_SECRET), /keyVault/, `blob rusak harus throw: "${corrupted.slice(0, 20)}…"`);
    }
  });

  test('decrypt secret salah -> throw jelas', () => {
    const blob = encryptKey('sk-wrong-secret-test-key-1', VAULT_SECRET);
    assert.throws(() => decryptKey(blob, VAULT_SECRET_OTHER), /keyVault/, 'secret berbeda -> auth tag GCM gagal -> throw');
    assert.throws(() => decryptKey(blob, ''), /keyVault/, 'secret kosong -> throw');
  });

  test('encryptKey secret kosong -> throw jelas', () => {
    assert.throws(() => encryptKey('sk-x', ''), /keyVault/);
    assert.throws(() => encryptKey('sk-x', '   '), /keyVault/);
  });
});

/** Boot app untuk endpoint reveal: DB + kolom key_cipher + config.keyVaultSecret. */
async function bootVault({ withSecret = true } = {}) {
  const { db } = tempDb();
  // Kolom key_cipher ditambahkan migrasi (orchestrator); test simulasikan kolom ada.
  db.exec('ALTER TABLE api_keys ADD COLUMN key_cipher text');
  seedRate(db, 16000);
  const pf = writeProvidersFile([
    { name: 'pA', api_key_env: 'K_A', priority: 1, models: [{ id: 'm1', price_in: 1, price_out: 2 }] },
  ]);
  const env = mockEnv(pf.entries);
  const providers = await import('../src/providers.js').then((m) => m.loadProviders({ file: pf.file, env }));
  for (const p of pf.entries) for (const mdl of p.models) seedPricing(db, { provider: p.name, model: mdl.id, price_in: mdl.price_in, price_out: mdl.price_out });
  const health = {
    getModels: () => [], getStatus: () => ({ status: 'unknown', alive: false }),
    stateFor: () => ({ status: 'alive' }), start() {}, stop() {}, runOnce: async () => {},
  };
  const config = {
    port: 0, adminKey: TEST_ADMIN_KEY, hmacSecret: TEST_HMAC_SECRET, providersFile: pf.file,
    healthIntervalMs: 10_000_000, healthTimeoutMs: 500, circuitFailures: 2,
    allowSelfRegister: false, minRemainUsd: 0.01, usdIdr: 16000,
    keyVaultSecret: withSecret ? VAULT_SECRET : '',
  };
  const app = await bootApp({ db, config, providers, health, adminKey: TEST_ADMIN_KEY });
  assert.ok(app.ok, app.error);
  const close = async () => { if (app.ok) await app.close(); };
  openCtx.push(close);
  return { db, app, config, close };
}

/** Closer terdaftar supaya test yang GAGAL tetap lepas server (runner tidak menggantung). */
const openCtx = [];
const codeOf = (body) => body?.error?.code ?? body?.error?.type ?? body?.error;

describe('keys vault endpoint reveal', () => {
  after(async () => { while (openCtx.length) await openCtx.pop()(); });
  test('key baru -> reveal 200 + key cocok + audit tercatat; GET list TIDAK bocorkan cipher', async () => {
    const ctx = await bootVault();
    const { app, db } = ctx;

    // POST /admin/keys -> response.key (sekali)
    const created = await app.admin('/admin/keys', { method: 'POST', body: { name: 'vault-reveal-me', quota_usd: 7 } });
    assert.equal(created.status, 200, `create harus 200, dapat ${created.status} ${JSON.stringify(created.body)}`);
    const rawKey = created.body?.key;
    assert.ok(rawKey, 'create harus mengembalikan key');
    const id = created.body?.id;
    assert.ok(Number.isInteger(id), 'create harus mengembalikan id');

    // key_cipher tersimpan (v1:...) dan TIDAK sama dengan raw (terenkripsi)
    const row = get(db, 'SELECT key_cipher FROM api_keys WHERE id = ?', id);
    assert.ok(row?.key_cipher?.startsWith('v1:'), 'key_cipher harus tersimpan berawalan v1:');
    assert.ok(!JSON.stringify(row).includes(rawKey), 'key_cipher TIDAK boleh memuat raw key polos');

    // GET /admin/keys TIDAK boleh memuat key_cipher
    const list = await app.admin('/admin/keys');
    assert.equal(list.status, 200);
    assert.ok(!JSON.stringify(list.body).includes('key_cipher'), 'GET /admin/keys TIDAK boleh ada key_cipher');
    assert.ok(!JSON.stringify(list.body).includes(rawKey), 'GET /admin/keys TIDAK boleh ada raw key');

    // POST reveal -> 200 + key persis sama
    const rev = await app.admin(`/admin/keys/${id}/reveal`, { method: 'POST', body: {} });
    assert.equal(rev.status, 200, `reveal harus 200, dapat ${rev.status} ${JSON.stringify(rev.body)}`);
    assert.equal(rev.body?.key, rawKey, 'reveal harus mengembalikan raw key persis');

    // audit key_reveal tercatat
    const audit = get(db, "SELECT * FROM audit_log WHERE action = 'key_reveal' ORDER BY id DESC");
    assert.ok(audit, 'reveal harus tercatat di audit_log');
    assert.match(String(audit.detail), /key_preview/, 'detail audit memuat key_preview');

    // reveal TIDAK mematikan key (status tetap active) dan tidak merusak hash
    const after = get(db, 'SELECT status, key_hash FROM api_keys WHERE id = ?', id);
    assert.equal(after.status, 'active');
    await ctx.close();
  });

  test('key cipher-null (dibuat sebelum vault) -> 422 jelas, bukan crash', async () => {
    const ctx = await bootVault();
    const { app } = ctx;
    // seedKey tidak set key_cipher -> null = key legacy (sebelum fitur vault)
    const legacy = seedKey(ctx.db, { name: 'legacy-key' });
    const rev = await app.admin(`/admin/keys/${legacy.id}/reveal`, { method: 'POST', body: {} });
    assert.equal(rev.status, 422, `key tanpa cipher -> 422, dapat ${rev.status} ${JSON.stringify(rev.body)}`);
    assert.match(String(codeOf(rev.body)), /not_revealable/);
    assert.match(String(rev.body?.error?.message ?? rev.body?.error), /sebelum vault|rotate/, 'pesan harus menyuruh rotate');
    assert.ok(!JSON.stringify(rev.body).includes(legacy.raw), 'respons 422 TIDAK boleh membocorkan raw key');
    await ctx.close();
  });

  test('reveal key tidak ada -> 404', async () => {
    const ctx = await bootVault();
    const { app } = ctx;
    const rev = await app.admin('/admin/keys/99999999/reveal', { method: 'POST', body: {} });
    assert.equal(rev.status, 404, `key hilang -> 404, dapat ${rev.status}`);
    await ctx.close();
  });

  test('secret vault salah (cipher dari secret lama) -> gagal jelas 500, proses tetap hidup', async () => {
    const ctx = await bootVault();
    const { app, db } = ctx;
    // cipher dibuat dengan secret LAIN, lalu disuntikkan sebagai key berstatus aktif
    const legacy = seedKey(db, { name: 'cipher-secret-lama' });
    db.prepare('UPDATE api_keys SET key_cipher = ? WHERE id = ?').run(encryptKey(legacy.raw, VAULT_SECRET_OTHER), legacy.id);
    const rev = await app.admin(`/admin/keys/${legacy.id}/reveal`, { method: 'POST', body: {} });
    assert.equal(rev.status, 500, `cipher beda secret -> 500 vault_decrypt_failed, dapat ${rev.status} ${JSON.stringify(rev.body)}`);
    assert.match(String(codeOf(rev.body)), /vault_decrypt_failed/);
    assert.match(String(rev.body?.error?.message ?? rev.body?.error), /keyVault/, 'pesan harus jelas dari keyVault (bukan crash polos)');
    assert.ok(!JSON.stringify(rev.body).includes(legacy.raw), 'respons gagal TIDAK boleh membocorkan raw key');
    // app masih hidup setelah kegagalan decrypt (tidak ada proses-crash)
    const alive = await app.admin('/admin/status');
    assert.equal(alive.status, 200, 'proses TIDAK boleh crash setelah decrypt gagal');
    await ctx.close();
  });

  test('cipher VALID tapi bukan key ini (hash beda) -> 409 vault_mismatch', async () => {
    const ctx = await bootVault();
    const { app, db } = ctx;
    // cipher dienkripsi dengan secret yang BENAR, tapi berisi raw key LAIN
    // (mis. disalin dari baris berbeda) -> decrypt sukses, hash != key_hash.
    const target = seedKey(db, { name: 'hash-mismatch-target' });
    const stranger = seedKey(db, { name: 'hash-mismatch-source' });
    db.prepare('UPDATE api_keys SET key_cipher = ? WHERE id = ?').run(encryptKey(stranger.raw, VAULT_SECRET), target.id);
    const rev = await app.admin(`/admin/keys/${target.id}/reveal`, { method: 'POST', body: {} });
    assert.equal(rev.status, 409, `hash tak cocok -> 409 vault_mismatch, dapat ${rev.status} ${JSON.stringify(rev.body)}`);
    assert.match(String(codeOf(rev.body)), /vault_mismatch/);
    assert.ok(!JSON.stringify(rev.body).includes(stranger.raw), 'respons mismatch TIDAK boleh membocorkan cipher orang lain');
    await ctx.close();
  });

  test('KEY_VAULT_SECRET kosong -> create tetap jalan (cipher null)', async () => {
    const ctx = await bootVault({ withSecret: false });
    const { app, db } = ctx;
    const created = await app.admin('/admin/keys', { method: 'POST', body: { name: 'no-vault-key' } });
    assert.equal(created.status, 200, `create tanpa vault tetap 200, dapat ${created.status}`);
    assert.ok(created.body?.key, 'create tetap mengembalikan key sekali');
    const row = get(db, 'SELECT key_cipher FROM api_keys WHERE id = ?', created.body.id);
    assert.equal(row?.key_cipher ?? null, null, 'tanpa secret -> key_cipher null');
    const rev = await app.admin(`/admin/keys/${created.body.id}/reveal`, { method: 'POST', body: {} });
    assert.equal(rev.status, 422, `cipher null -> 422, dapat ${rev.status}`);
    assert.match(String(rev.body?.error?.message ?? rev.body?.error), /sebelum vault|rotate/);
    await ctx.close();
  });
});