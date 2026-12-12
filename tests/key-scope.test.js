import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { tempDb, seedKey, bootApp, closeAll, TEST_HMAC_SECRET, TEST_ADMIN_KEY } from './helpers.js';

afterEach(async () => { await closeAll(); });
describe('T7 key scopes', () => {
  test('T7 key scopes > user key cannot access admin routes and external key cannot bootstrap identity', async () => {
    const { db } = tempDb(); const user = seedKey(db, { name: 'user' }); const external = seedKey(db, { name: 'external' });
    db.exec('CREATE TABLE IF NOT EXISTS accounts (id INTEGER PRIMARY KEY, issuer TEXT, external_subject TEXT, UNIQUE(issuer,external_subject)); CREATE TABLE IF NOT EXISTS account_keys (account_id INTEGER, api_key_id INTEGER, kind TEXT, scope TEXT)');
    db.prepare('INSERT INTO account_keys VALUES (1,?,?,?)').run(user.id, 'user', 'user'); db.prepare('INSERT INTO account_keys VALUES (2,?,?,?)').run(external.id, 'external', 'external');
    const app = await bootApp({ db, config: { hmacSecret: TEST_HMAC_SECRET, adminKey: TEST_ADMIN_KEY }, providers: { list: [], catalog: new Map() }, health: { getModels: () => [] } }); assert.equal(app.ok, true, app.error);
    const asUser = await app.json('/admin/status', { headers: { authorization: `Bearer ${user.raw}` } }); assert.equal(asUser.status, 403);
    const asExternal = await app.json('/v1/account/bootstrap', { method: 'POST', headers: { authorization: `Bearer ${external.raw}` } }); assert.equal(asExternal.status, 401, 'API keys must not satisfy identity bootstrap');
  });

  test('T7 key lifecycle > raw key is never present in api_keys/account tables or list responses', async () => {
    const { db, path } = tempDb(); const key = seedKey(db, { raw: 'sk-raw-must-not-persist' });
    db.exec('CREATE TABLE accounts (id INTEGER PRIMARY KEY, external_subject TEXT); CREATE TABLE account_keys (account_id INTEGER, api_key_id INTEGER, kind TEXT, scope TEXT)');
    db.prepare('INSERT INTO accounts VALUES (1,?)').run('subject'); db.prepare('INSERT INTO account_keys VALUES (1,?,?,?)').run(key.id, 'user', 'user');
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM api_keys').all()).includes(key.raw)); assert.ok(!JSON.stringify(db.prepare('SELECT * FROM accounts').all()).includes(key.raw));
    const app = await bootApp({ db, config: { hmacSecret: TEST_HMAC_SECRET, adminKey: TEST_ADMIN_KEY }, providers: { list: [], catalog: new Map() }, health: { getModels: () => [] } });
    const listed = await app.json('/admin/keys', { headers: { 'x-admin-key': TEST_ADMIN_KEY } }); assert.equal(listed.status, 200); assert.ok(!JSON.stringify(listed.body).includes(key.raw)); assert.ok(!listed.body.keys[0].key);
    void path;
  });
});
