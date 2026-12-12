import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { pickProviders } from '../src/router.js';
import { loadProviders } from '../src/providers.js';
import { writeProvidersFile, mockEnv, closeAll } from './helpers.js';

/**
 * ROUTING SADAR-KONTEKS + SEMANTIK PRIORITY
 *
 * Dua aturan pemilik yang diuji di sini:
 *  1. Provider yang BATAS KONTEKSNYA lebih kecil dari perkiraan prompt DILEWATI
 *     (kalau semua tidak muat, filter dibatalkan — jangan tolak request).
 *  2. Priority HANYA punya arti kalau satu model dilayani >1 provider (model shared).
 *     Model eksklusif → kandidatnya satu, urutan priority tak berpengaruh.
 */

afterEach(async () => { await closeAll(); });

describe('routing sadar-konteks', () => {
  test('provider dgn max_context_tokens lebih kecil dari prompt dilewati', async () => {
    const { file, entries } = writeProvidersFile([
      { name: 'kecil', priority: 1, max_context_tokens: 100000 },
      { name: 'besar', priority: 2, max_context_tokens: 400000 },
    ]);
    const p = await loadProviders({ file, env: mockEnv(entries) });

    // tanpa info prompt: urutan priority apa adanya
    assert.deepEqual(pickProviders({ providers: p, model: 'mock-model-1' }), ['kecil', 'besar']);

    // prompt 150k token: 'kecil' (100k) tak mungkin melayani -> dilewati
    assert.deepEqual(
      pickProviders({ providers: p, model: 'mock-model-1', promptTokens: 150000 }),
      ['besar'],
    );

    // prompt 50k token: keduanya muat -> priority tetap berlaku
    assert.deepEqual(
      pickProviders({ providers: p, model: 'mock-model-1', promptTokens: 50000 }),
      ['kecil', 'besar'],
    );
  });

  test('kalau SEMUA kandidat tidak muat, filter DIBATALKAN (jangan tolak request)', async () => {
    const { file, entries } = writeProvidersFile([
      { name: 'a', priority: 1, max_context_tokens: 100000 },
      { name: 'b', priority: 2, max_context_tokens: 120000 },
    ]);
    const p = await loadProviders({ file, env: mockEnv(entries) });
    assert.deepEqual(
      pickProviders({ providers: p, model: 'mock-model-1', promptTokens: 900000 }),
      ['a', 'b'],
    );
  });

  test('provider tanpa max_context_tokens = tak dibatasi: yang berbatas kecil dibuang', async () => {
    // SEMANTIK: begitu ADA kandidat yang muat, kandidat yang TIDAK muat dibuang.
    // Pengaman "filter dibatalkan" hanya berlaku kalau TIDAK ADA satu pun yang muat
    // (lihat test sebelumnya) — supaya request tidak pernah ditolak sendiri.
    const { file, entries } = writeProvidersFile([
      { name: 'tanpa-batas', priority: 1 },
      { name: 'kecil', priority: 2, max_context_tokens: 1000 },
    ]);
    const p = await loadProviders({ file, env: mockEnv(entries) });
    assert.deepEqual(
      pickProviders({ providers: p, model: 'mock-model-1', promptTokens: 500000 }),
      ['tanpa-batas'],
    );
  });

  test('provider TANPA batas + provider tidak muat: yang tidak muat dibuang', async () => {
    const { file, entries } = writeProvidersFile([
      { name: 'batas-kecil', priority: 1, max_context_tokens: 50000 },
      { name: 'tak-terbatas', priority: 2 },
    ]);
    const p = await loadProviders({ file, env: mockEnv(entries) });
    // Ada yang muat (tak-terbatas) -> yang tidak muat DIBUANG.
    assert.deepEqual(
      pickProviders({ providers: p, model: 'mock-model-1', promptTokens: 200000 }),
      ['tak-terbatas'],
    );
  });

  test('max_context_tokens diteruskan providers.json -> katalog & registry', async () => {
    const { file, entries } = writeProvidersFile([
      { name: 'mf', priority: 1, max_context_tokens: 150000 },
    ]);
    const p = await loadProviders({ file, env: mockEnv(entries) });
    const entry = p.catalog.get('mock-model-1').find((e) => e.provider === 'mf');
    assert.equal(entry.max_context_tokens, 150000);
    assert.equal(p.registry.get('mf').max_context_tokens, 150000);
  });

  test('provider tanpa field max_context_tokens -> null (bukan 0)', async () => {
    const { file, entries } = writeProvidersFile([{ name: 'polos', priority: 1 }]);
    const p = await loadProviders({ file, env: mockEnv(entries) });
    assert.equal(p.registry.get('polos').max_context_tokens, null);
    assert.equal(p.catalog.get('mock-model-1')[0].max_context_tokens, null);
  });

  test('priority TIDAK berlaku untuk model eksklusif (cuma 1 provider)', async () => {
    const { file, entries } = writeProvidersFile([
      { name: 'exclusive', priority: 99, models: [{ id: 'hanya-disini' }] },
      { name: 'lain', priority: 1, models: [{ id: 'mock-model-1' }] },
    ]);
    const p = await loadProviders({ file, env: mockEnv(entries) });
    // model eksklusif: keluarannya si provider itu saja, walau priority-nya 99 (paling akhir)
    assert.deepEqual(pickProviders({ providers: p, model: 'hanya-disini' }), ['exclusive']);
  });

  test('priority hanya mengurutkan saat model SHARED (>1 provider)', async () => {
    const { file, entries } = writeProvidersFile([
      { name: 'p1', priority: 1, models: [{ id: 'shared' }] },
      { name: 'p2', priority: 2, models: [{ id: 'shared' }] },
      { name: 'p3', priority: 3, models: [{ id: 'shared' }] },
    ]);
    const p = await loadProviders({ file, env: mockEnv(entries) });
    assert.deepEqual(pickProviders({ providers: p, model: 'shared' }), ['p1', 'p2', 'p3']);
  });
});
