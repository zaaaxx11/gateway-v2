import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { pickProviders } from '../src/router.js';
import { loadProviders } from '../src/providers.js';
import { tempDb, writeProvidersFile, mockEnv, seedKey, bootApp, mockUpstream, closeAll, all, TEST_HMAC_SECRET } from './helpers.js';

afterEach(async () => { await closeAll(); });
describe('T8 routing', () => {
  test('T8 routing > candidate order is priority then health preference and excludes disabled providers', async () => {
    const { file, entries } = writeProvidersFile([{ name: 'a', priority: 1 }, { name: 'b', priority: 2, enabled: false }, { name: 'c', priority: 3 }]); const p = await loadProviders({ file, env: mockEnv(entries) });
    assert.deepEqual(pickProviders({ providers: p, model: 'mock-model-1' }), ['a', 'c']); assert.deepEqual(pickProviders({ providers: p, model: 'mock-model-1', health: { isAlive: (x) => x === 'c' }, preferAlive: true }), ['c', 'a']);
  });
  test('T8 routing > provider failure before headers fails over without usage/debit for failed attempt', async () => {
    const bad = await mockUpstream({ behavior: 'status', status: 500 }); const good = await mockUpstream({ behavior: 'json' }); const { db } = tempDb(); const key = seedKey(db); const providers = await loadProviders({ file: writeProvidersFile([{ name: 'bad', base_url: bad.baseUrl }, { name: 'good', base_url: good.baseUrl, priority: 2 }]).file, env: {} });
    const app = await bootApp({ db, config: { hmacSecret: TEST_HMAC_SECRET, upstreamTimeoutMs: 1000 }, providers, health: { getModels: () => [] } }); const out = await app.json('/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${key.raw}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'mock-model-1', messages: [{ role: 'user', content: 'x' }] }) }); assert.equal(out.status, 200); assert.equal(all(db, 'SELECT COUNT(*) AS n FROM usage').at(0).n, 1); assert.equal(all(db, 'SELECT provider FROM usage').at(0).provider, 'good');
  });
  test('T8 routing > once SSE headers are sent no second provider is attempted', async () => {
    const one = await mockUpstream({ behavior: 'sse', chunks: ['a'] }); const two = await mockUpstream({ behavior: 'json' }); const { db } = tempDb(); const key = seedKey(db); const providers = await loadProviders({ file: writeProvidersFile([{ name: 'one', base_url: one.baseUrl }, { name: 'two', base_url: two.baseUrl, priority: 2 }]).file, env: {} }); const app = await bootApp({ db, config: { hmacSecret: TEST_HMAC_SECRET, upstreamTimeoutMs: 1000 }, providers, health: { getModels: () => [] } }); const out = await app.api('/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${key.raw}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'mock-model-1', stream: true, messages: [] }) }); await out.text(); assert.equal(one.requests.filter((r) => r.path.includes('chat')).length, 1); assert.equal(two.requests.filter((r) => r.path.includes('chat')).length, 0); assert.equal(all(db, 'SELECT COUNT(*) AS n FROM usage').at(0).n, 1);
  });
});
