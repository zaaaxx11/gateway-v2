import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempDb, bootApp, writeProvidersFile, mockEnv, TEST_ADMIN_KEY } from './helpers.js';
import { parseProviders } from '../src/providers.js';
import { pickProviderKey, noteKeyFailure, keyHealth, __resetKeyState } from '../src/keys.js';

const provider = { name: 'p', api_keys: ['key-a', 'key-b'], strategy: 'round_robin' };

test('#PK1 providers.json api_keys/strategy/base_url normalize and dedupe', () => {
  const { list } = parseProviders([{ name: 'p', base_url: 'https://example.test/v1', api_keys: ['a', 'a', 'b'], strategy: 'invalid', models: [] }], { env: {} });
  assert.equal(list[0].base_url, 'https://example.test');
  assert.deepEqual(list[0].api_keys, ['a', 'b']);
  assert.equal(list[0].strategy, 'round_robin');
});

test('#PK2 pickProviderKey round_robin rotates 0,1,0,1', () => {
  __resetKeyState();
  assert.deepEqual([0, 1, 0, 1].map(() => pickProviderKey(provider).index), [0, 1, 0, 1]);
});

test('#PK3 pickProviderKey failover selects index 0 then excludes it', () => {
  __resetKeyState();
  assert.equal(pickProviderKey({ ...provider, strategy: 'failover' }).index, 0);
  assert.equal(pickProviderKey({ ...provider, strategy: 'failover' }, { exclude: [0] }).index, 1);
});

async function adminFixture(t) {
  const { db } = tempDb();
  const pf = writeProvidersFile([{ name: 'p', base_url: 'http://127.0.0.1:1', api_keys: ['key-a'], models: [{ id: 'm' }] }]);
  const providers = await import('../src/providers.js').then((m) => m.loadProviders({ file: pf.file, env: mockEnv(pf.entries) }));
  const health = { getModels: () => [], getStatus: () => ({ alive: false }), start() {}, stop() {} };
  const app = await bootApp({ db, config: { providersFile: pf.file, adminKey: TEST_ADMIN_KEY, hmacSecret: 'secret' }, providers, health, adminKey: TEST_ADMIN_KEY });
  t.after(() => app.close?.());
  return app;
}

test('#PK4 POST provider keys adds/dedupes and rejects >50/missing provider', async (t) => {
  const app = await adminFixture(t);
  const add = await app.admin('/admin/providers/keys', { method: 'POST', body: { provider: 'p', keys: ['key-b', 'key-b'] } });
  assert.equal(add.status, 200);
  assert.equal(add.body.added, 1);
  assert.equal(add.body.keys_total, 2);
  assert.equal((await app.admin('/admin/providers/keys', { method: 'POST', body: { provider: 'p', keys: Array.from({ length: 51 }, (_, i) => `k${i}`) } })).status, 400);
  assert.equal((await app.admin('/admin/providers/keys', { method: 'POST', body: { keys: ['x'] } })).status, 400);
});

test('#PK5 DELETE provider key supports suffix and missing key is 404', async (t) => {
  const app = await adminFixture(t);
  assert.equal((await app.admin('/admin/providers/keys', { method: 'DELETE', body: { provider: 'p', key: 'key-a' } })).status, 200);
  assert.equal((await app.admin('/admin/providers/keys', { method: 'DELETE', body: { provider: 'p', key: 'missing' } })).status, 404);
});

test('#PK6 POST strategy sets strategy/priority and rejects invalid strategy', async (t) => {
  const app = await adminFixture(t);
  const ok = await app.admin('/admin/providers/strategy', { method: 'POST', body: { provider: 'p', strategy: 'failover', priority: 3 } });
  assert.equal(ok.status, 200); assert.equal(ok.body.strategy, 'failover'); assert.equal(ok.body.priority, 3);
  assert.equal((await app.admin('/admin/providers/strategy', { method: 'POST', body: { provider: 'p', strategy: 'bad' } })).status, 400);
});

test('#PK7 GET providers returns previews/health and never raw key', async (t) => {
  const app = await adminFixture(t); const r = await app.admin('/admin/providers');
  assert.equal(r.status, 200); assert.equal(r.body.providers[0].keys_total, 1);
  assert.deepEqual(r.body.providers[0].keys_preview, ['...y-a']); assert.ok(Array.isArray(r.body.providers[0].key_health));
  assert.doesNotMatch(JSON.stringify(r.body), /key-a/);
});

test('#PK8 two failures put key in cooldown and expose preview only', () => {
  __resetKeyState(); noteKeyFailure(provider, 0); const state = noteKeyFailure(provider, 0);
  assert.equal(state.status, 'cooldown'); assert.equal(keyHealth(provider)[0].preview, '...ey-a'); assert.doesNotMatch(JSON.stringify(keyHealth(provider)), /key-a/);
});
