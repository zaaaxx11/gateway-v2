import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempDb, bootApp, writeProvidersFile, mockEnv, seedPricing, TEST_ADMIN_KEY } from './helpers.js';

test('#V1S /v1/models default sorts alive then latency, null last and includes pricing', async (t) => {
  const { db } = tempDb();
  const pf = writeProvidersFile([{ name: 'p', models: [{ id: 'fast', price_in: 1, price_out: 2 }, { id: 'slow', price_in: 3, price_out: 4 }, { id: 'unknown', price_in: 5, price_out: 6 }] }]);
  const providers = await import('../src/providers.js').then((m) => m.loadProviders({ file: pf.file, env: mockEnv(pf.entries) }));
  for (const [model, i, o] of [['fast', 1, 2], ['slow', 3, 4], ['unknown', 5, 6]]) seedPricing(db, { provider: 'p', model, price_in: i, price_out: o });
  const health = { getModels: () => [{ id: 'slow', provider: 'p', alive: true, status: 'alive', latency_ms: 300 }, { id: 'fast', provider: 'p', alive: true, status: 'alive', latency_ms: 20 }, { id: 'unknown', provider: 'p', alive: true, status: 'alive', latency_ms: null }], start() {}, stop() {} };
  const app = await bootApp({ db, config: { providersFile: pf.file, adminKey: TEST_ADMIN_KEY, hmacSecret: (await import('./helpers.js')).TEST_HMAC_SECRET }, providers, health, adminKey: TEST_ADMIN_KEY }); t.after(() => app.close?.());
  const authKey = (await import('./helpers.js')).seedKey(db).raw;
  const r = await app.asKey(authKey)('/v1/models'); assert.equal(r.status, 200); const body = r.body;
  assert.deepEqual(body.data.slice(0, 3).map((x) => x.id), ['fast', 'slow', 'unknown']); assert.equal(body.data[0].price_in, 1); assert.ok('price_out' in body.data[0] && 'latency_ms' in body.data[0]);
});
