import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { tempDb, writeProvidersFile, mockEnv, bootApp, closeAll, get, TEST_ADMIN_KEY, TEST_HMAC_SECRET } from './helpers.js';
import { parseProviders } from '../src/providers.js';

afterEach(async () => { await closeAll(); });
const settings = (version, price = 1) => ({ expected_version: version, version, source: 'local', models: [{ id: 'm1', enabled: true, providers: ['p1'], price_in: price, price_out: 2, max_context: null, capabilities: { stream: true } }] });

describe('T8 provider settings', () => {
  test('T8 provider settings > rejects non-http, credentials, and private upstream URLs outside explicit test mode', () => {
    for (const base_url of ['file:///etc/passwd', 'http://user:pass@example.test/x', 'http://127.0.0.1:1234', 'http://169.254.169.254/latest']) assert.throws(() => parseProviders([{ name: 'unsafe', base_url, models: [{ id: 'm1' }] }]), /url|private|credential|scheme|unsafe/i, base_url);
  });
  test('T8 provider settings > model settings version conflict returns 409 and leaves catalog unchanged', async () => {
    const { db } = tempDb(); const p = writeProvidersFile([{ name: 'p1', models: [{ id: 'm1', price_in: 1, price_out: 2 }] }]);
    const app = await bootApp({ db, config: { hmacSecret: TEST_HMAC_SECRET, adminKey: TEST_ADMIN_KEY, providersFile: p.file }, providers: { ...((await import('../src/providers.js')).loadProviders({ file: p.file, env: mockEnv(p.entries) })) }, health: { getModels: () => [] } }); assert.equal(app.ok, true, app.error);
    const before = get(db, "SELECT * FROM pricing WHERE model='m1'"); const out = await app.admin('/admin/settings/models', { method: 'PUT', body: settings(0, 99) }); assert.equal(out.status, 409); assert.equal(get(db, "SELECT * FROM pricing WHERE model='m1'")?.price_in_usd_per_1m, before?.price_in_usd_per_1m);
  });
  test('T8 provider settings > valid settings update atomically replaces catalog and pricing', async () => {
    const { db } = tempDb(); const p = writeProvidersFile([{ name: 'p1', models: [{ id: 'm1', price_in: 1, price_out: 2 }] }]); const providers = await (await import('../src/providers.js')).loadProviders({ file: p.file, env: mockEnv(p.entries) });
    const app = await bootApp({ db, config: { hmacSecret: TEST_HMAC_SECRET, adminKey: TEST_ADMIN_KEY, providersFile: p.file }, providers, health: { getModels: () => [] } }); assert.equal(app.ok, true, app.error);
    const out = await app.admin('/admin/settings/models', { method: 'PUT', body: settings(1, 7) }); assert.equal(out.status, 200); assert.equal(out.body.version, 2); assert.equal(get(db, "SELECT price_in_usd_per_1m FROM pricing WHERE model='m1'")?.price_in_usd_per_1m, 7);
  });
});
