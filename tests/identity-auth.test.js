/**
 * tests/identity-auth.test.js — RED: requireKey menerima x-identity-token
 * (path platform Azezmen) sbg alternatif Bearer key (path eksternal).
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { tempDb, bootApp, closeAll, all, get, TEST_ADMIN_KEY, TEST_HMAC_SECRET } from './helpers.js';

afterEach(async () => { await closeAll(); });

function deps(db, providers = { list: [], catalog: new Map() }) {
  return {
    db,
    config: { hmacSecret: TEST_HMAC_SECRET, adminKey: TEST_ADMIN_KEY, minRemainUsd: 0.01, identityHeader: 'x-identity-token' },
    resolveRegisteredIdentity: (t) => (t === 'verified-registered' ? { external_subject: 'sub-1', issuer: 'issuer-test', email: 'a@example.test', verified: true } : t === 'registered-tapi-gak-known' ? { registered: false } : { registered: false, invalid: true }),
    providers,
    health: { getModels: () => [] },
  };
}

describe('T13 identity auth di /v1', () => {
  test('usage/me dgn identity valid -> data key user tsb; garbage -> 401; unregistered -> 403', async () => {
    const { db } = tempDb();
    const app = await bootApp(deps(db));
    const boot = await app.json('/v1/account/bootstrap', { method: 'POST', headers: { 'x-identity-token': 'verified-registered' } });
    assert.equal(boot.status, 200);
    const me = await app.json('/v1/usage/me', { headers: { 'x-identity-token': 'verified-registered' } });
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal(me.body.quota_usd, boot.body.user_key ? 10 : 10);
    const bad = await app.json('/v1/usage/me', { headers: { 'x-identity-token': 'bukan-token' } });
    assert.equal(bad.status, 401);
    assert.equal(bad.body.error.code, 'invalid_identity');
    const unreg = await app.json('/v1/usage/me', { headers: { 'x-identity-token': 'registered-tapi-gak-known' } });
    assert.equal(unreg.status, 403);
    assert.equal(unreg.body.error.code, 'not_registered');
  });

  test('Bearer invalid tetap 401 walau identity valid dikirim (Bearer menang, gak silent-fallback)', async () => {
    const { db } = tempDb();
    const app = await bootApp(deps(db));
    await app.json('/v1/account/bootstrap', { method: 'POST', headers: { 'x-identity-token': 'verified-registered' } });
    const out = await app.json('/v1/usage/me', { headers: { authorization: 'Bearer sk-yang-salah', 'x-identity-token': 'verified-registered' } });
    assert.equal(out.status, 401);
    assert.equal(out.body.error.code, 'invalid_key');
  });

  test('identity SAH tanpa akun -> lazy-bootstrap: akun+key dibuat otomatis, request lolos', async () => {
    const { db } = tempDb();
    const app = await bootApp(deps(db));
    const out = await app.json('/v1/usage/me', { headers: { 'x-identity-token': 'verified-registered' } });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(all(db, 'SELECT * FROM accounts').length, 1);
    assert.equal(all(db, "SELECT * FROM api_keys WHERE kind='user'").length, 1);
    // idempoten: request kedua tidak bikin key baru
    await app.json('/v1/usage/me', { headers: { 'x-identity-token': 'verified-registered' } });
    assert.equal(all(db, "SELECT * FROM api_keys WHERE kind='user'").length, 1);
  });

  test('chat dgn identity tanpa model terdaftar -> 404 unknown_model (bukan 401; auth lolos)', async () => {
    const { db } = tempDb();
    const app = await bootApp(deps(db));
    await app.json('/v1/account/bootstrap', { method: 'POST', headers: { 'x-identity-token': 'verified-registered' } });
    const out = await app.json('/v1/chat/completions', {
      method: 'POST',
      headers: { 'x-identity-token': 'verified-registered', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'tidak-ada', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(out.status, 404);
    assert.equal(out.body.error.code, 'unknown_model');
  });
});
