import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeProvidersFile, mockEnv } from './helpers.js';
import { loadProviders, reload } from '../src/providers.js';

const refreshKeys = Array.from({ length: 120 }, (_, i) => `refresh-secret-${String(i).padStart(3, '0')}`);
const refreshModels = [
  { id: 'mistral-small', price_in: 0.2, price_out: 0.6 },
  { id: 'mistral-large', price_in: 0.8, price_out: 2.4 },
];

test('#PP6 refresh/reload preserves one mistral provider identity and never creates suffixed names', async () => {
  const initial = writeProvidersFile([{
    name: 'mistral',
    base_url: 'https://mistral.example/v1',
    api_key_env: null,
    api_keys: refreshKeys,
    strategy: 'round_robin',
    models: refreshModels,
  }]);
  const nextFile = writeProvidersFile([{
    name: 'mistral',
    base_url: 'https://mistral.example/v1',
    api_key_env: null,
    api_keys: refreshKeys,
    strategy: 'failover',
    models: refreshModels,
  }]);
  const env = mockEnv(initial.entries);
  const previous = await loadProviders({ file: initial.file, env });
  const refreshed = await reload(previous, { file: nextFile.file, env });

  assert.deepEqual(refreshed.added, []);
  assert.deepEqual(refreshed.removed, []);
  assert.equal(refreshed.providers.list.length, 1);
  assert.deepEqual(refreshed.providers.list.map((provider) => provider.name), ['mistral']);
  assert.equal(refreshed.providers.registry.size, 1);
  assert.equal(refreshed.providers.registry.has('mistral'), true);
  assert.equal(refreshed.providers.registry.has('mistral-1'), false);
  assert.equal(refreshed.providers.registry.has('mistral-2'), false);
  assert.equal(refreshed.providers.list[0].api_keys.length, 120);
  assert.deepEqual([...refreshed.providers.catalog.keys()], ['mistral-small', 'mistral-large']);
  assert.equal(refreshed.providers.catalog.get('mistral-small').length, 1);
});
