import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { tempDb, bootApp, closeAll, get, all, TEST_HMAC_SECRET, TEST_ADMIN_KEY } from './helpers.js';

afterEach(async () => { await closeAll(); });
function deps(db, resolveRegisteredIdentity) {
  return { db, config: { hmacSecret: TEST_HMAC_SECRET, adminKey: TEST_ADMIN_KEY, minRemainUsd: 0.01, identityHeader: 'x-identity-token' }, resolveRegisteredIdentity, providers: { list: [], catalog: new Map() }, health: { getModels: () => [] } };
}
const registered = (token) => token === 'verified-registered' ? { external_subject: 'sub-1', issuer: 'issuer-test', email: 'a@example.test' } : { registered: false };

describe('T7 account bootstrap', () => {
  test('T7 account bootstrap > registered identity creates exactly one account and one user key', async () => {
    const { db } = tempDb();
    const app = await bootApp(deps(db, registered));
    assert.equal(app.ok, true, app.error);
    const first = await app.json('/v1/account/bootstrap', { method: 'POST', headers: { 'x-identity-token': 'verified-registered' } });
    assert.equal(first.status, 200);
    assert.equal(first.body.user_key.kind, 'user');
    assert.equal(first.body.user_key.scope, 'user');
    assert.match(first.body.user_key.key, /^sk-[A-Za-z0-9_-]{43}$/);
    assert.equal(all(db, 'SELECT * FROM accounts').length, 1);
    assert.equal(all(db, "SELECT * FROM account_keys WHERE kind='user'").length, 1);
    assert.equal(all(db, 'SELECT * FROM api_keys').length, 1);
    assert.ok(!JSON.stringify(all(db, 'SELECT * FROM api_keys')).includes(first.body.user_key.key));
  });

  test('T7 account bootstrap > repeated bootstrap returns same account and does not create duplicate user key', async () => {
    const { db } = tempDb(); const app = await bootApp(deps(db, registered)); assert.equal(app.ok, true, app.error);
    const headers = { 'x-identity-token': 'verified-registered' };
    const a = await app.json('/v1/account/bootstrap', { method: 'POST', headers });
    const b = await app.json('/v1/account/bootstrap', { method: 'POST', headers });
    assert.equal(b.status, 200); assert.equal(b.body.account.id, a.body.account.id);
    assert.equal(b.body.user_key.id, a.body.user_key.id); assert.equal(b.body.user_key.key, null); assert.equal(b.body.created, false);
    assert.equal(all(db, 'SELECT * FROM accounts').length, 1); assert.equal(all(db, "SELECT * FROM account_keys WHERE kind='user'").length, 1);
  });

  test('T7 account bootstrap > unregistered or unverified identity never writes account or key', async () => {
    const { db } = tempDb(); const app = await bootApp(deps(db, registered)); assert.equal(app.ok, true, app.error);
    for (const [token, status, code] of [['unregistered', 403, 'not_registered'], ['', 401, 'invalid_identity']]) {
      const init = { method: 'POST', headers: token ? { 'x-identity-token': token } : {} };
      const out = await app.json('/v1/account/bootstrap', init);
      assert.equal(out.status, status); assert.equal(out.body?.error?.code, code);
      assert.equal(all(db, 'SELECT COUNT(*) AS n FROM accounts').at(0).n, 0); assert.equal(all(db, 'SELECT COUNT(*) AS n FROM api_keys').at(0).n, 0);
    }
    const forged = await app.json('/v1/account/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ external_subject: 'sub-1', issuer: 'issuer-test' }) });
    assert.equal(forged.status, 401); assert.equal(all(db, 'SELECT COUNT(*) AS n FROM accounts').at(0).n, 0);
  });

  test('T7 concurrency > concurrent bootstrap calls converge to one account and one user key', async () => {
    const { db } = tempDb(); const app = await bootApp(deps(db, registered)); assert.equal(app.ok, true, app.error);
    const results = await Promise.all(Array.from({ length: 20 }, () => app.json('/v1/account/bootstrap', { method: 'POST', headers: { 'x-identity-token': 'verified-registered' } })));
    assert.ok(results.every((r) => r.status === 200)); assert.equal(all(db, 'SELECT COUNT(*) AS n FROM accounts').at(0).n, 1); assert.equal(all(db, "SELECT COUNT(*) AS n FROM account_keys WHERE kind='user'").at(0).n, 1);
  });
});
