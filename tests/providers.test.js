/**
 * tests/providers.test.js — Test Matrix #9–#10 (PLAN §9, fase T3)
 * Kontrak:
 *   loadProviders({file, env})->{list, registry:Map/obj, catalog:Map<modelId,[{provider,...}]>}
 *     -> throw Error dgn pesan jelas bila base_url kosong / file tidak ada
 *   buildCatalog(list)->Map ; seedPricing(db, providers)->jumlah baris ; reload(...)
 *   pickProviders({providers|catalog, model, health?, exclude?, preferAlive?})->rantai failover Array
 *     urutan: provider alive (health) -> priority kecil dulu -> round-robin stabil di angka seri
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadProviders, buildCatalog, seedPricing } from '../src/providers.js';
import { pickProviders } from '../src/router.js';
import { tempDb, writeProvidersFile, mockEnv, get, all } from './helpers.js';

describe('T3 providers', () => {
  test('#9 providers/load — parse providers.json, katalog, seed pricing; base_url kosong -> error', async () => {
    const { file, entries } = writeProvidersFile([
      { name: 'mistral', base_url: 'http://127.0.0.1:9001', api_key_env: 'K_M', priority: 1, models: [{ id: 'mixtral', price_in: 0.7, price_out: 0.7 }, { id: 'large', price_in: 1, price_out: 3 }] },
      { name: 'hcnsec', base_url: 'http://127.0.0.1:9002', api_key_env: 'K_H', priority: 2, models: [{ id: 'large', price_in: 0.5, price_out: 1.5 }] },
      { name: 'mati', base_url: 'http://127.0.0.1:9003', api_key_env: 'K_X', priority: 3, enabled: false, models: [{ id: 'hidden', price_in: 1, price_out: 1 }] },
    ]);
    const env = { ...mockEnv(entries), K_M: 'mk-1', K_H: 'mk-2', K_X: 'mk-3' };
    const P = await loadProviders({ file, env });
    assert.deepEqual([...P.registry.keys ? P.registry.keys() : Object.keys(P.registry)].sort(), ['hcnsec', 'mistral'], 'hanya provider enabled di registry');
    const cat = P.catalog;
    const large = cat.get ? cat.get('large') : cat['large'];
    assert.equal(large.length, 2, 'model "large" dimiliki 2 provider (katalog lintas provider)');
    assert.deepEqual(large.map((e) => e.provider).sort(), ['hcnsec', 'mistral']);
    const hidden = cat.get ? cat.get('hidden') : cat['hidden'];
    assert.ok(!hidden || hidden.length === 0, 'provider enabled:false tidak menyumbang katalog');
    // seed pricing ke tabel (PLAN §6: seed awal dari providers.json field pricing)
    const { db } = tempDb();
    await seedPricing(db, P);
    const row = get(db, 'SELECT * FROM pricing WHERE provider = ? AND model = ?', 'mistral', 'large');
    assert.ok(row, 'pricing harus di-seed dari providers.json');
    assert.equal(row.price_out_usd_per_1m, 3);
    assert.equal(all(db, 'SELECT * FROM pricing').length, 3, '3 model enabled -> 3 baris pricing');
    // base_url kosong -> gagal dengan pesan jelas (PLAN §8 T3 AC)
    const bad = writeProvidersFile([{ name: 'noUrl', base_url: '', api_key_env: 'K', models: [{ id: 'm', price_in: 1, price_out: 1 }] }]);
    await assert.rejects(() => loadProviders({ file: bad.file, env: { K: 'x' } }), /base_url|url/i, 'harus menolak base_url kosong dgn pesan jelas');
  });

  test('#10 providers/failover — alive dulu -> priority -> round-robin seri', async () => {
    const { file, entries } = writeProvidersFile([
      { name: 'a', base_url: 'http://127.0.0.1:9101', api_key_env: 'K', priority: 1, models: [{ id: 'shared', price_in: 1, price_out: 1 }] },
      { name: 'b', base_url: 'http://127.0.0.1:9102', api_key_env: 'K', priority: 1, models: [{ id: 'shared', price_in: 1, price_out: 1 }] },
      { name: 'c', base_url: 'http://127.0.0.1:9103', api_key_env: 'K', priority: 2, models: [{ id: 'shared', price_in: 1, price_out: 1 }] },
    ]);
    const env = mockEnv(entries);
    const P = await loadProviders({ file, env });
    // (a) tanpa health info: priority dulu, lalu round-robin stabil utk priority seri
    const chainPlain = pickProviders({ providers: P, model: 'shared' });
    assert.deepEqual(chainPlain.slice(0, 2).sort(), ['a', 'b'], 'priority 1 (a,b) sebelum priority 2 (c)');
    assert.equal(chainPlain[2], 'c');
    const rr1 = pickProviders({ providers: P, model: 'shared' })[0];
    const rr2 = pickProviders({ providers: P, model: 'shared' })[0];
    assert.ok(['a', 'b'].includes(rr1) && ['a', 'b'].includes(rr2), 'kepala rantai bergantian di antara yang seri (round-robin)');
    // (b) health: c alive, a&b dead -> c di kepala meski priority 2
    const h = {
      isAlive: (name) => name === 'c',
      getStatus: (name) => ({ alive: name === 'c', status: name === 'c' ? 'alive' : 'dead', latency_ms: name === 'c' ? 10 : 9999 }),
    };
    const chainH = pickProviders({ providers: P, model: 'shared', health: h, preferAlive: true });
    assert.equal(chainH[0], 'c', 'provider alive didahulukan walau priority lebih besar');
    // (c) exclude utk langkah failover berikutnya
    const next = pickProviders({ providers: P, model: 'shared', health: h, exclude: ['c'] });
    assert.ok(!next.includes('c'), 'exclude harus mengeluarkan provider yang sudah dicoba');
    assert.equal(next.length, 2);
  });
});
