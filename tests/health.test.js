/**
 * tests/health.test.js — Test Matrix #11–#13 (PLAN §9, fase T4)
 * Kontrak:
 *   createHealthChecker({providers, probeFn, timeoutMs=5000, intervalMs, circuitFailures=2,
 *                        ewmaAlpha=0.3})->
 *     { start(), stop(), runOnce(), getStatus(modelId), getModels(), stateFor(providerName),
 *       observe(providerName, {ok, latency_ms})  // test hook: satu siklus probe manual
 *     }
 *   probeFn(provider, {signal, timeoutMs}) -> Promise<{ok, models?:string[], latency_ms?:number}>
 *   getModels() membaca CACHE Map (PLAN §5: tidak probe per request)
 *   Circuit breaker (PLAN §5): >=2 gagal berturut -> 'dead'; 1 sukses -> 'alive' + reset counter
 *   EWMA (PLAN §5 + KEPUTUSAN F): lat = new jika belum ada; selain itu 0.7*prev + 0.3*new
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHealthChecker } from '../src/health.js';
import { writeProvidersFile, mockEnv, sleep } from './helpers.js';

async function makeProviders() {
  const { file, entries } = writeProvidersFile([
    { name: 'alpha', base_url: 'http://127.0.0.1:9201', api_key_env: 'K', models: [{ id: 'm-alpha', price_in: 1, price_out: 1 }] },
    { name: 'beta', base_url: 'http://127.0.0.1:9202', api_key_env: 'K', models: [{ id: 'm-beta', price_in: 1, price_out: 1 }] },
  ]);
  const env = mockEnv(entries);
  return { file, env, list: entries };
}

describe('T4 health', () => {
  test('#11 health/probe — probeFn dipanggil per provider; timeout -> dianggap gagal', async () => {
    const { file, env } = await makeProviders();
    const calls = [];
    const probeFn = async (provider, { signal } = {}) => {
      calls.push(provider.name ?? provider);
      return { ok: true, models: ['m-alpha', 'm-beta'], latency_ms: 12 };
    };
    const hc = createHealthChecker({ providers: { file, env }, probeFn, timeoutMs: 50, intervalMs: 10_000_000 });
    await hc.runOnce();
    assert.deepEqual(calls.sort(), ['alpha', 'beta'], 'probeFn dipanggil utk SETIAP provider enabled');
    // probe yang HANG harus dipotong oleh timeout -> siklus tidak mengunci & provider dihitung gagal
    let timedOut = false;
    const hangProbe = (provider) =>
      new Promise((resolve, reject) => {
        if (provider.name === 'beta') return; // beta tidak pernah resolve
        resolve({ ok: true, models: [], latency_ms: 5 });
      });
    const hc2 = createHealthChecker({ providers: { file, env }, probeFn: hangProbe, timeoutMs: 60, intervalMs: 10_000_000 });
    const t0 = Date.now();
    await hc2.runOnce().catch(() => {
      timedOut = true;
    });
    const dt = Date.now() - t0;
    assert.ok(dt < 3000, `runOnce harus memotong probe hang oleh timeout, makan ${dt}ms`);
    assert.notEqual(hc2.stateFor?.('beta')?.status ?? hc2.getStatusFor?.('beta'), 'alive', 'provider hang tidak boleh berstatus alive');
  });

  test('#12 health/circuit — 2 gagal berturut -> dead; 1 sukses -> alive', async () => {
    const { file, env } = await makeProviders();
    let ok = true;
    const probeFn = async (provider) => {
      if (provider.name !== 'alpha') return { ok: true, models: ['m-beta'], latency_ms: 10 };
      return ok ? { ok: true, models: ['m-alpha'], latency_ms: 10 } : { ok: false, error: 'boom' };
    };
    const hc = createHealthChecker({ providers: { file, env }, probeFn, timeoutMs: 50, intervalMs: 10_000_000, circuitFailures: 2 });
    const statusAlpha = () => hc.stateFor('alpha').status;
    assert.equal(statusAlpha(), 'unknown', 'sebelum siklus pertama: unknown');
    ok = false;
    await hc.runOnce();
    assert.equal(statusAlpha(), 'unknown', '1 gagal berturut: belum dead (<2)');
    await hc.runOnce();
    assert.equal(statusAlpha(), 'dead', '2 gagal berturut -> dead (PLAN §5)');
    ok = true;
    await hc.runOnce();
    assert.equal(statusAlpha(), 'alive', '1 sukses -> alive, counter reset');
    // model yang tidak muncul di hasil probe -> unknown
    const s = hc.getStatus('m-beta');
    assert.ok(s);
    assert.ok(['alive', 'unknown'].includes(s.status ?? s), 'getStatus(modelId) mengembalikan status/alive');
  });

  test('#13 health/ewma — α=0.3; cache getModels() dipakai /v1/models', async () => {
    const { file, env } = await makeProviders();
    const samples = [100, 200, 300];
    let i = 0;
    const probeFn = async (provider) => {
      // FIX(orchestrator, lihat TEST_CHANGES.md): i++ harus HANYA utk sampel alpha —
      // sebelumnya beta ikut increment sehingga alpha melompat ke samples[2] di siklus ke-2.
      const lat = provider.name === 'alpha' ? samples[Math.min(i++, samples.length - 1)] : 20;
      return { ok: true, models: ['m-alpha', 'm-beta'], latency_ms: lat };
    };
    const hc = createHealthChecker({ providers: { file, env }, probeFn, timeoutMs: 50, intervalMs: 10_000_000, ewmaAlpha: 0.3 });
    await hc.runOnce();
    let a = hc.stateFor('alpha');
    assert.equal(a.latency_ms, 100, 'sampel pertama menginisialisasi EWMA (KEPUTUSAN F)');
    await hc.runOnce();
    a = hc.stateFor('alpha');
    assert.equal(a.latency_ms, 130, '0.7*100 + 0.3*200 = 130');
    await hc.runOnce();
    a = hc.stateFor('alpha');
    assert.equal(a.latency_ms, 181, '0.7*130 + 0.3*300 = 181');
    // cache: getModels() dari memori, bukan probe (jumlah probe tidak bertambah saat getModels)
    const before = i;
    const models = hc.getModels();
    assert.equal(i, before, 'getModels() HARAM memicu probe (baca cache)');
    const m = models.find((x) => x.id === 'm-alpha');
    assert.ok(m, 'cache memuat model dari katalog');
    assert.equal(m.alive, true);
    assert.equal(m.latency_ms, 181);
    assert.ok(m.last_check_at > 0, 'last_check_at terisi (unixepoch UTC)');
  });
});
