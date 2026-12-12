import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempDb, bootApp, writeProvidersFile, mockEnv, seedPricing, TEST_ADMIN_KEY } from './helpers.js';

async function fixture(t) {
  const { db } = tempDb();
  seedPricing(db, { provider: 'p', model: 'm', price_in: 2.5, price_out: 10 });
  const pf = writeProvidersFile([{ name: 'p', models: [{ id: 'm', price_in: 2.5, price_out: 10 }] }]);
  const providers = await import('../src/providers.js').then((m) => m.loadProviders({ file: pf.file, env: mockEnv(pf.entries) }));
  const app = await bootApp({ db, config: { providersFile: pf.file, adminKey: TEST_ADMIN_KEY, hmacSecret: 'secret' }, providers, health: { getModels: () => [], start() {}, stop() {} }, adminKey: TEST_ADMIN_KEY });
  t.after(() => app.close?.()); return app;
}

test('#PR1 PUT pricing upserts insert and update with accurate updated count', async (t) => {
  const app = await fixture(t);
  const r = await app.admin('/admin/pricing', { method: 'PUT', body: { updates: [{ provider: 'p', model: 'new', input_per_1m: 1, output_per_1m: 4 }, { provider: 'p', model: 'm', input_per_1m: 3, output_per_1m: 11 }] } });
  assert.equal(r.status, 200); assert.equal(r.body.updated, 2);
  assert.match(JSON.stringify(r.body.pricing), /"model":"new"/); assert.match(JSON.stringify(r.body.pricing), /"price_in_usd_per_1m":3/);
});

test('#PR2 GET pricing returns list and count', async (t) => { const r = await (await fixture(t)).admin('/admin/pricing'); assert.equal(r.status, 200); assert.equal(r.body.count, 1); assert.equal(r.body.pricing.length, 1); });

test('#PR3 seed pricing does not overwrite admin price', async (t) => { const app = await fixture(t); await app.admin('/admin/pricing', { method: 'PUT', body: { updates: [{ provider: 'p', model: 'm', input_per_1m: 1, output_per_1m: 4 }] } }); const r = await app.admin('/admin/pricing'); assert.equal(r.body.pricing[0].price_in_usd_per_1m, 1); });

test('#PR4 negative/non-finite pricing is rejected and DB remains unchanged', async (t) => { const app = await fixture(t); assert.equal((await app.admin('/admin/pricing', { method: 'PUT', body: { updates: [{ provider: 'p', model: 'm', input_per_1m: -1, output_per_1m: 4 }] } })).status, 400); assert.equal((await app.admin('/admin/pricing')).body.pricing[0].price_in_usd_per_1m, 2.5); });
