/**
 * tests/health-sync.test.js — RED contract: health checker harus bisa di-SYNC ulang
 * saat providers.json berubah (admin reload) tanpa restart proses.
 *
 * Skenario nyata (bug produksi 2026-09-30):
 *   providers.json diubah 23 provider -> 5 provider (19 mistral di-collapse jadi 1),
 *   admin /providers/reload sukses menukar deps.providers, TAPI states di health checker
 *   masih menyimpan provider LAMA -> GET /v1/models tetap menampilkan mistral-1..mistral-19
 *   (925 entri) padahal katalog baru hanya 258 model unik.
 *
 * Kontrak yang diuji:
 *   health.sync(providers) -> mengganti daftar provider di states:
 *     - provider BARU masuk (muncul di getModels())
 *     - provider yang HILANG dibuang (tidak lagi muncul di getModels())
 *     - provider yang namanya SAMA -> status/latency dipertahankan (tidak reset ke unknown)
 *     - sync(file-shape {file,env}) dan sync(array) dan sync({list}) sama-sama didukung
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHealthChecker } from '../src/health.js';

const P = (name, models) => ({
  name,
  base_url: `https://${name}.example.com`,
  api_key: 'k',
  api_keys: ['k'],
  enabled: true,
  models: models.map((id) => ({ id, price_in: 0, price_out: 0 })),
});

const noProbe = async () => ({ ok: true, latency_ms: 1 });

test('sync: provider baru muncul, provider hilang dibuang dari getModels()', () => {
  const health = createHealthChecker({ providers: [P('old-provider', ['m-old'])], probeFn: noProbe });

  let ids = health.getModels().map((m) => `${m.provider}/${m.id}`);
  assert.deepEqual(ids, ['old-provider/m-old'], 'state awal');

  health.sync([P('new-provider', ['m-new'])]);

  ids = health.getModels().map((m) => `${m.provider}/${m.id}`);
  assert.deepEqual(ids, ['new-provider/m-new'], 'setelah sync: provider lama harus dibuang');
  assert.equal(health.stateFor('old-provider'), null, 'state provider lama harus hilang');
  assert.ok(health.stateFor('new-provider'), 'state provider baru harus ada');
});

test('sync: provider yang namanya sama -> status & latency dipertahankan', () => {
  const health = createHealthChecker({ providers: [P('keep', ['m1'])], probeFn: noProbe });
  health.observe('keep', { ok: true, latency_ms: 123 });
  const before = health.stateFor('keep');
  assert.equal(before.status, 'alive');
  assert.equal(before.latency_ms, 123);

  // katalog berubah (model ditambah) tapi nama provider sama
  health.sync([P('keep', ['m1', 'm2'])]);

  const after = health.stateFor('keep');
  assert.equal(after.status, 'alive', 'status alive harus dipertahankan');
  assert.equal(after.latency_ms, 123, 'latency harus dipertahankan');
  assert.equal(after.provider.models.length, 2, 'katalog model harus ikut ter-update');
  assert.deepEqual(
    health.getModels().map((m) => m.id).sort(),
    ['m1', 'm2'],
    'model baru harus muncul',
  );
});

test('sync: collapse 19 provider base_url sama -> 1 provider (regresi bug 925 entri)', () => {
  const mists = Array.from({ length: 19 }, (_, i) => P(`mistral-${i + 1}`, ['codestral-latest']));
  const health = createHealthChecker({ providers: mists, probeFn: noProbe });
  assert.equal(health.getModels().length, 19, 'state awal: 19 entri duplikat');

  health.sync([P('mistral', ['codestral-latest', 'mistral-medium-latest'])]);

  const models = health.getModels();
  assert.equal(models.length, 2, 'setelah collapse harus 2 entri, bukan 38');
  assert.deepEqual([...new Set(models.map((m) => m.provider))], ['mistral']);
});

test('sync: menerima bentuk {list} dan {registry} juga', () => {
  const health = createHealthChecker({ providers: [P('a', ['m'])], probeFn: noProbe });
  health.sync({ list: [P('b', ['m'])] });
  assert.deepEqual(health.getModels().map((m) => m.provider), ['b']);

  const registry = new Map([['c', P('c', ['m'])]]
    .map(([k, v]) => [k, v]));
  health.sync({ registry });
  assert.deepEqual(health.getModels().map((m) => m.provider), ['c']);
});

test('sync: provider disabled tidak masuk states', () => {
  const health = createHealthChecker({ providers: [P('a', ['m'])], probeFn: noProbe });
  const off = P('off', ['m']);
  off.enabled = false;
  health.sync([P('on', ['m']), off]);
  assert.deepEqual(health.getModels().map((m) => m.provider), ['on']);
  assert.equal(health.stateFor('off'), null);
});