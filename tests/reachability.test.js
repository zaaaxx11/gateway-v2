/**
 * tests/reachability.test.js — model-status.js (PLAN models-realtime §2).
 *   aggregateModelStatus({health}) : health.getModels() (row per provider-model, field `alive`)
 *     -> per-model ModelStatus {reachable, latency_ms, providers[], last_error}.
 *   persistModelStatus / loadModelStatus : round-trip tabel model_reachability (persist lifetime).
 *   health.onChange -> dipanggil setelah runOnce (wired di server.js).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { aggregateModelStatus, persistModelStatus, loadModelStatus } from '../src/model-status.js';
import { createHealthChecker } from '../src/health.js';
import { tempDb, closeAll } from './helpers.js';

/** health.getModels() = row per (provider, model). pA alive, pB dead. */
function fixtureHealth() {
  return {
    getModels: () => [
      { id: 'm1', provider: 'pA', alive: true, status: 'alive', latency_ms: 120, last_error: null, last_check_at: 0 },
      { id: 'm1', provider: 'pB', alive: false, status: 'dead', latency_ms: null, last_error: 'http_500', last_check_at: 0 },
      { id: 'm2', provider: 'pA', alive: true, status: 'alive', latency_ms: 130, last_error: null, last_check_at: 0 },
      { id: 'm3', provider: 'pB', alive: false, status: 'dead', latency_ms: null, last_error: 'http_500', last_check_at: 0 },
    ],
    stateFor: () => ({ status: 'unknown', latency_ms: null, last_error: null }),
  };
}

describe('aggregateModelStatus', () => {
  test('m1 reachable (pA up), m2 reachable (pA up), m3 tak reachable (pB down + last_error)', () => {
    const out = aggregateModelStatus({ health: fixtureHealth() });
    const byId = Object.fromEntries(out.map((m) => [m.id, m]));
    assert.ok(byId.m1, 'm1 hilang');
    assert.equal(byId.m1.reachable, true);
    assert.equal(byId.m1.status, 'alive');
    assert.equal(byId.m1.latency_ms, 120);
    assert.equal(byId.m1.last_error, null);
    assert.deepEqual(byId.m1.providers.sort(), ['pA', 'pB']);

    assert.equal(byId.m2.reachable, true);
    assert.deepEqual(byId.m2.providers, ['pA']);

    assert.equal(byId.m3.reachable, false);
    assert.equal(byId.m3.status, 'dead');
    assert.equal(byId.m3.last_error, 'http_500');
    assert.equal(byId.m3.latency_ms, null);
  });

  test('model tanpa provider manapun -> last_error "unknown route"', () => {
    const h = { getModels: () => [{ id: 'x', provider: 'pZ', alive: false, status: 'dead', latency_ms: null, last_error: null, last_check_at: 0 }] };
    const m = aggregateModelStatus({ health: h })[0];
    assert.equal(m.reachable, false);
    assert.equal(m.last_error, 'unknown route');
  });
});

describe('persistModelStatus / loadModelStatus round-trip', () => {
  test('persist -> load identik (status, latency, last_error, providers_serving)', async () => {
    const { db } = tempDb();
    db.exec(`CREATE TABLE IF NOT EXISTS model_reachability (
      model TEXT PRIMARY KEY, status TEXT NOT NULL, latency_ms INTEGER,
      last_error TEXT, providers_serving TEXT NOT NULL DEFAULT '[]',
      last_check_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0
    )`);
    const statuses = aggregateModelStatus({ health: fixtureHealth() });
    await persistModelStatus(db, statuses);
    const loaded = await loadModelStatus(db);
    assert.equal(loaded.length, statuses.length);
    for (const s of statuses) {
      const row = loaded.find((l) => l.model === s.id);
      assert.ok(row, `row ${s.id} hilang`);
      assert.equal(row.status, s.status);
      assert.equal(row.latency_ms, s.latency_ms);
      assert.equal(row.last_error, s.last_error);
      assert.deepEqual(JSON.parse(row.providers_serving || '[]').sort(), [...s.providers].sort());
    }
    // idempotent: persist lagi -> tetap sama jumlah
    await persistModelStatus(db, statuses);
    assert.equal((await loadModelStatus(db)).length, statuses.length);
  });
});

describe('health.onChange (wiring)', () => {
  test('createHealthChecker({onChange}) memanggil onChange setelah runOnce', async () => {
    const seen = [];
    const health = createHealthChecker({
      providers: { list: [{ id: 'pA', base_url: 'http://127.0.0.1:1' }] },
      probeFn: async () => ({ ok: false, latency_ms: 0 }),
      onChange: () => seen.push(1),
      intervalMs: 10_000_000,
      timeoutMs: 50,
    });
    await health.runOnce();
    assert.ok(seen.length >= 1, 'onChange tidak dipanggil setelah runOnce');
  });
});

describe('teardown', () => {
  test('closeAll', async (t) => { await closeAll(); });
});
