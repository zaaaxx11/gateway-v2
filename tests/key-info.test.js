/**
 * tests/key-info.test.js — RED: GET /v1/key/info + admin default-quota setting.
 * /v1/key/info : auth key mana pun -> identitas key (untuk Azezmen middleware verifikasi sk-).
 * PUT /admin/settings/quota-default : quota awal user key saat bootstrap.
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { tempDb, bootApp, closeAll, all, seedKey, get, TEST_ADMIN_KEY, TEST_HMAC_SECRET } from './helpers.js';

afterEach(async () => { await closeAll(); });

function deps(db) {
  return {
    db,
    config: { hmacSecret: TEST_HMAC_SECRET, adminKey: TEST_ADMIN_KEY, minRemainUsd: 0.01, identityHeader: 'x-identity-token' },
    resolveRegisteredIdentity: (t) => (t === 'verified-registered' ? { external_subject: 'sub-1', issuer: 'issuer-test', email: 'a@example.test' } : { registered: false }),
    providers: { list: [], catalog: new Map() },
    health: { getModels: () => [] },
  };
}
const adminH = { 'x-admin-key': TEST_ADMIN_KEY };

describe('T12 key info + quota default', () => {
  test('GET /v1/key/info — key valid return identitas; tanpa key 401', async () => {
    const { db } = tempDb();
    const app = await bootApp(deps(db));
    const k = seedKey(db, { quota_usd: 7, remain_usd: 3.5 });
    const ok = await app.json('/v1/key/info', { headers: { authorization: `Bearer ${k.raw}` } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.id, k.id);
    assert.equal(ok.body.key_preview, k.preview);
    assert.equal(ok.body.quota_usd, 7);
    assert.equal(ok.body.remain_usd, 3.5);
    assert.equal(ok.body.status, 'active');
    assert.ok('kind' in ok.body && 'scope' in ok.body);
    assert.ok(!('key_hash' in ok.body), 'hash jangan pernah keluar');
    const bad = await app.json('/v1/key/info');
    assert.equal(bad.status, 401);
  });

  test('bootstrap user key memakai quota default dari admin setting (bukan hardcode 10)', async () => {
    const { db } = tempDb();
    const app = await bootApp(deps(db));
    const put = await app.json('/admin/settings/quota-default', { method: 'PUT', headers: { ...adminH, 'content-type': 'application/json' }, body: JSON.stringify({ quota_usd: 5 }) });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(put.body.quota_usd, 5);
    const boot = await app.json('/v1/account/bootstrap', { method: 'POST', headers: { 'x-identity-token': 'verified-registered' } });
    assert.equal(boot.status, 200);
    const row = get(db, 'SELECT quota_usd, remain_usd FROM api_keys WHERE id = ?', boot.body.user_key.id);
    assert.equal(row.quota_usd, 5);
    assert.equal(row.remain_usd, 5);
    const bad = await app.json('/admin/settings/quota-default', { method: 'PUT', headers: { ...adminH, 'content-type': 'application/json' }, body: JSON.stringify({ quota_usd: -2 }) });
    assert.equal(bad.status, 400);
  });
});
