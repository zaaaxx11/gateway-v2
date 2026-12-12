import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempDb, bootApp, seedKey, seedUsage, writeProvidersFile, mockEnv, TEST_ADMIN_KEY } from './helpers.js';

test('#U1 record usage provider_key is aggregated and never raw', async (t) => {
  const { db } = tempDb(); const key = seedKey(db);
  seedUsage(db, { user_key_id: key.id, provider: 'p', model: 'm' });
  const pf = writeProvidersFile([{ name: 'p', models: [{ id: 'm' }] }]);
  const providers = await import('../src/providers.js').then((m) => m.loadProviders({ file: pf.file, env: mockEnv(pf.entries) }));
  const app = await bootApp({ db, config: { providersFile: pf.file, adminKey: TEST_ADMIN_KEY, hmacSecret: 'secret' }, providers, health: { getModels: () => [], start() {}, stop() {} }, adminKey: TEST_ADMIN_KEY }); t.after(() => app.close?.());
  db.prepare('UPDATE usage SET provider_key = ?').run('...CRET');
  const r = await app.admin('/admin/usage'); assert.equal(r.status, 200); assert.equal(r.body.by_provider_key[0].key, '...CRET'); assert.doesNotMatch(JSON.stringify(r.body), /sk-/);
});
