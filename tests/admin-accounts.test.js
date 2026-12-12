/**
 * tests/admin-accounts.test.js — RED: admin accounts list + key topup (dibutuhkan UI Azezmen).
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { tempDb, bootApp, closeAll, all, seedKey, seedUsage, get, TEST_ADMIN_KEY } from './helpers.js';

afterEach(async () => { await closeAll(); });

function deps(db) {
  return {
    db,
    config: { hmacSecret: 'test-hmac-secret-0123456789abcdef', adminKey: TEST_ADMIN_KEY, minRemainUsd: 0.01, identityHeader: 'x-identity-token' },
    resolveRegisteredIdentity: (t) => (t === 'verified-registered' ? { external_subject: 'sub-1', issuer: 'issuer-test', email: 'a@example.test' } : { registered: false }),
    providers: { list: [], catalog: new Map() },
    health: { getModels: () => [] },
  };
}
const adminH = { 'x-admin-key': TEST_ADMIN_KEY };

describe('T11 admin accounts + topup', () => {
  test('GET /admin/accounts — daftar akun beserta user key preview dan aggregasi usage', async () => {
    const { db } = tempDb();
    const app = await bootApp(deps(db));
    await app.json('/v1/account/bootstrap', { method: 'POST', headers: { 'x-identity-token': 'verified-registered' } });
    const out = await app.json('/admin/accounts', { headers: adminH });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.accounts.length, 1);
    const a = out.body.accounts[0];
    assert.equal(a.external_subject, 'sub-1');
    assert.equal(a.email, 'a@example.test');
    assert.ok(a.user_key && a.user_key.key_preview && !('key' in a.user_key));
    assert.equal(typeof a.user_key.quota_usd, 'number');
    assert.equal(typeof a.requests, 'number');
  });

  test('POST /admin/keys/:id/topup — quota & remain naik delta, validasi angka', async () => {
    const { db } = tempDb();
    const app = await bootApp(deps(db));
    const k = seedKey(db, { quota_usd: 5, remain_usd: 2 });
    const ok = await app.json(`/admin/keys/${k.id}/topup`, { method: 'POST', headers: { ...adminH, 'content-type': 'application/json' }, body: JSON.stringify({ delta_usd: 3 }) });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.quota_usd, 8);
    assert.equal(ok.body.remain_usd, 5);
    const bad = await app.json(`/admin/keys/${k.id}/topup`, { method: 'POST', headers: { ...adminH, 'content-type': 'application/json' }, body: JSON.stringify({ delta_usd: -1 }) });
    assert.equal(bad.status, 400);
    const miss = await app.json('/admin/keys/99999/topup', { method: 'POST', headers: { ...adminH, 'content-type': 'application/json' }, body: JSON.stringify({ delta_usd: 1 }) });
    assert.equal(miss.status, 404);
    const noAdmin = await app.json(`/admin/keys/${k.id}/topup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ delta_usd: 1 }) });
    assert.equal(noAdmin.status, 403);
  });

  test('GET /admin/usage?key_id=N — agregasi ke satu key, bukan global', async () => {
    const { db } = tempDb();
    const app = await bootApp(deps(db));
    const k1 = seedKey(db, { name: 'k1' });
    const k2 = seedKey(db, { name: 'k2' });
    seedUsage(db, { user_key_id: k1.id, model: 'mA', cost_usd: 0.5 });
    seedUsage(db, { user_key_id: k2.id, model: 'mB', cost_usd: 0.25 });
    const scoped = await app.json(`/admin/usage?key_id=${k1.id}`, { headers: adminH });
    assert.equal(scoped.status, 200);
    assert.equal(scoped.body.totals.requests, 1);
    assert.equal(Number(scoped.body.totals.cost_usd.toFixed(4)), 0.5);
    assert.deepEqual(scoped.body.by_model.map((m) => m.model), ['mA']);
    const global = await app.json('/admin/usage', { headers: adminH });
    assert.equal(global.body.totals.requests, 2);
  });

  test('GET /admin/keys — menyertakan kind/scope + email akun bila user key', async () => {
    const { db } = tempDb();
    const app = await bootApp(deps(db));
    const boot = await app.json('/v1/account/bootstrap', { method: 'POST', headers: { 'x-identity-token': 'verified-registered' } });
    const keyId = boot.body.user_key.id;
    const out = await app.json('/admin/keys', { headers: adminH });
    assert.equal(out.status, 200);
    const row = out.body.keys.find((x) => x.id === keyId);
    assert.ok(row, 'key user harus muncul di daftar');
    assert.equal(row.kind, 'user');
    assert.equal(row.scope, 'user');
    assert.equal(row.email, 'a@example.test');
  });
});

describe('T14 admin usage per platform user', () => {
  test('GET /admin/usage/me?external_subject — scoped ke user key milik subjek; tanpa subjek 400', async () => {
    const { db } = tempDb();
    const app = await bootApp(deps(db));
    const boot = await app.json('/v1/account/bootstrap', { method: 'POST', headers: { 'x-identity-token': 'verified-registered' } });
    const noSub = await app.json('/admin/usage/me', { headers: adminH });
    assert.equal(noSub.status, 400);
    const ok = await app.json('/admin/usage/me?external_subject=sub-1', { headers: adminH });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.key.id, boot.body.user_key.id);
    const ghost = await app.json('/admin/usage/me?external_subject=hantu', { headers: adminH });
    assert.equal(ghost.status, 404);
  });
});

describe('T15 admin usage recent rows', () => {
  test('GET /admin/usage?recent=N — baris mentah terbaru + key preview, default tanpa recent', async () => {
    const { db } = tempDb();
    const app = await bootApp(deps(db));
    const k1 = seedKey(db, { name: 'k1' });
    seedUsage(db, { user_key_id: k1.id, model: 'mA', cost_usd: 0.5, created_at: 100 });
    seedUsage(db, { user_key_id: k1.id, model: 'mB', cost_usd: 0.25, created_at: 200 });
    const plain = await app.json('/admin/usage', { headers: adminH });
    assert.ok(!('recent' in plain.body));
    const withRecent = await app.json('/admin/usage?recent=10', { headers: adminH });
    assert.equal(withRecent.status, 200);
    assert.equal(withRecent.body.recent.length, 2);
    assert.equal(withRecent.body.recent[0].model, 'mB'); // terbaru dulu
    assert.equal(withRecent.body.recent[0].key_preview, k1.preview);
  });
});
