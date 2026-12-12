import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempDb, bootApp, writeProvidersFile, mockEnv, TEST_ADMIN_KEY } from './helpers.js';
import { loadProviders, parseProviders } from '../src/providers.js';
import { __resetKeyState, noteKeyFailure } from '../src/keys.js';

const keys120 = Array.from({ length: 120 }, (_, i) => `mistral-secret-${String(i).padStart(3, '0')}`);
const models = [
  { id: 'mistral-small', price_in: 0.2, price_out: 0.6 },
  { id: 'mistral-large', price_in: 0.8, price_out: 2.4 },
];

async function fixture(t, overrides = {}) {
  const { db } = tempDb();
  const pf = writeProvidersFile([{
    name: 'mistral',
    base_url: 'http://127.0.0.1:1/v1',
    api_key_env: null,
    api_keys: keys120,
    models,
    strategy: 'round_robin',
    ...overrides,
  }]);
  const providers = await loadProviders({ file: pf.file, env: mockEnv(pf.entries) });
  const health = { getModels: () => [], getStatus: () => ({ alive: false }), stateFor: () => ({ status: 'unknown' }), start() {}, stop() {} };
  const app = await bootApp({
    db,
    config: { providersFile: pf.file, adminKey: TEST_ADMIN_KEY, hmacSecret: 'test-secret' },
    providers,
    health,
    adminKey: TEST_ADMIN_KEY,
  });
  assert.equal(app.ok, true, app.error);
  t.after(() => app.close?.());
  return { app, db, pf, providers };
}

test('#PP1 one provider with 120 api_keys has one registry entry and no duplicate provider catalog rows', async () => {
  const parsed = parseProviders([{ name: 'mistral', base_url: 'https://mistral.example/v1', api_keys: keys120, models }], { env: {} });
  assert.equal(parsed.list.length, 1);
  assert.equal(parsed.registry.size, 1);
  assert.equal(parsed.registry.has('mistral'), true);
  assert.deepEqual([...parsed.catalog.keys()], ['mistral-small', 'mistral-large']);
  assert.equal(parsed.catalog.get('mistral-small').length, 1);
  assert.equal(parsed.catalog.get('mistral-large').length, 1);
  assert.equal(parsed.list[0].api_keys.length, 120);
});

test('#PP2 GET /admin/providers exposes exactly one sanitized mistral row with unique models and keys_total=120', async (t) => {
  const { app } = await fixture(t);
  const response = await app.admin('/admin/providers');
  assert.equal(response.status, 200);
  assert.equal(response.body.providers.length, 1);
  const [provider] = response.body.providers;
  assert.equal(provider.name, 'mistral');
  assert.equal(provider.keys_total, 120);
  assert.equal(provider.models.length, 2);
  assert.equal(new Set(provider.models.map((model) => model.id)).size, provider.models.length);
  assert.doesNotMatch(JSON.stringify(response.body), /mistral-secret-/);
});

test('#PP3 key health is per-key preview and health counts cover all 120 keys without raw keys', async (t) => {
  __resetKeyState();
  const { app, providers } = await fixture(t);
  noteKeyFailure(providers.registry.get('mistral'), 0);
  noteKeyFailure(providers.registry.get('mistral'), 0);
  const response = await app.admin('/admin/providers');
  assert.equal(response.status, 200);
  const health = response.body.providers[0].key_health;
  assert.equal(health.length, 120);
  assert.equal(new Set(health.map((entry) => entry.preview)).size, 120);
  assert.ok(health.every((entry) => ['alive', 'cooldown', 'failed', 'unknown'].includes(entry.status)));
  const counts = health.reduce((out, entry) => {
    out[entry.status] = (out[entry.status] ?? 0) + 1;
    return out;
  }, {});
  assert.equal(Object.values(counts).reduce((sum, count) => sum + count, 0), 120);
  assert.equal(health.filter((entry) => entry.status === 'cooldown').length, 1);
  assert.doesNotMatch(JSON.stringify(response.body), /mistral-secret-/);
});

test('#PP4 repeated 120-key chunks are idempotent and keep one provider at keys_total=120', async (t) => {
  const { app } = await fixture(t, { api_keys: [] });
  for (let offset = 0; offset < keys120.length; offset += 40) {
    const response = await app.admin('/admin/providers/keys', {
      method: 'POST',
      body: { provider: 'mistral', keys: keys120.slice(offset, offset + 40) },
    });
    assert.equal(response.status, 200);
  }
  for (let offset = 0; offset < keys120.length; offset += 40) {
    const response = await app.admin('/admin/providers/keys', {
      method: 'POST',
      body: { provider: 'mistral', keys: keys120.slice(offset, offset + 40) },
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.keys_total, 120);
  }
  const listed = await app.admin('/admin/providers');
  assert.equal(listed.body.providers.length, 1);
  assert.equal(listed.body.providers[0].keys_total, 120);
});

test('#PP5 changing provider strategy preserves provider row count and model catalog', async (t) => {
  const { app } = await fixture(t);
  const before = await app.admin('/admin/providers');
  const changed = await app.admin('/admin/providers/strategy', {
    method: 'POST',
    body: { provider: 'mistral', strategy: 'failover', priority: 7 },
  });
  assert.equal(changed.status, 200);
  const after = await app.admin('/admin/providers');
  assert.equal(after.body.providers.length, 1);
  assert.equal(after.body.providers[0].strategy, 'failover');
  assert.deepEqual(after.body.providers[0].models, before.body.providers[0].models);
  assert.equal(after.body.providers[0].models.length, 2);
});

test('#PP7 duplicate model IDs across credentials are deduped at provider catalog level', () => {
  const parsed = parseProviders([{ name: 'mistral', base_url: 'https://mistral.example', api_keys: keys120, models: [models[0], models[0]] }], { env: {} });
  assert.equal(parsed.catalog.size, 1);
  assert.equal(parsed.catalog.get('mistral-small').length, 1);
  assert.equal(parsed.list[0].models.filter((model) => model.id === 'mistral-small').length, 1);
});

test('#PP8 suffix collision is rejected while exact key deletion removes only one key', async (t) => {
  const colliding = ['prefix-AAAA12341234', 'other-BBBB12341234', 'unique-CCCC56785678'];
  const { app } = await fixture(t, { api_keys: colliding });
  const ambiguous = await app.admin('/admin/providers/keys', {
    method: 'DELETE',
    body: { provider: 'mistral', key: '12341234' },
  });
  assert.equal(ambiguous.status, 409);
  const exact = await app.admin('/admin/providers/keys', {
    method: 'DELETE',
    body: { provider: 'mistral', key: colliding[0] },
  });
  assert.equal(exact.status, 200);
  assert.equal(exact.body.keys_total, 2);
  const listed = await app.admin('/admin/providers');
  assert.equal(listed.body.providers[0].keys_total, 2);
  assert.doesNotMatch(JSON.stringify(exact.body), /prefix-AAAA1234/);
  assert.doesNotMatch(JSON.stringify(listed.body), /prefix-AAAA1234/);
});
