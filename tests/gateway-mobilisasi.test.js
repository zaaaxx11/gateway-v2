/**
 * tests/gateway-mobilisasi.test.js — RED fail-closed utk MOBILISASI GATEWAY (2-tab admin).
 *
 * 4 area (PLAN §tester):
 *  (1) canonical dedup same-model lintas provider — version STRICT (v4 != v4.1),
 *      toleransi HANYA prefix `TBH/` + case + suffix `:free`/`-free`.
 *  (2) smart-routing per model per provider per apikey — round_robin key rotation
 *      + failover provider.
 *  (3) parsing mismatch GET /v1/models upstream vs katalog (raw per-provider).
 *  (4) kontrak admin baru utk UI 2-tab {Provider|MyProvider} (raw/unified/display/groups).
 *
 * Prinsip fail-closed: endpoint BARU yang belum ada WAJIB dibuktikan gagal (404)
 * sebelum builder menulis implementasi. Test unit atas logic lama (resolveEntries,
 * pickProviderKey) boleh hijau — itu baseline, bukan klaim baru.
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  tempDb, tempDir, seedKey, seedPricing, seedRate, writeProvidersFile, mockEnv,
  bootApp, closeAll, TEST_HMAC_SECRET, TEST_ADMIN_KEY,
} from './helpers.js';
import { canonicalOf, resolveEntries } from '../src/model-alias.js';
import { buildCatalog } from '../src/providers.js';
import { pickProviders } from '../src/router.js';
import { pickProviderKey, __resetKeyState } from '../src/keys.js';

afterEach(async () => { await closeAll(); });

/* Provider fiktif ala kasus Raja: provider-x + provider-x same-model deepseek-v4.1. */
const MOBIL_PROVIDERS = [
  {
    name: 'provider-x', api_key_env: 'K_KIOS', priority: 10, strategy: 'round_robin',
    models: [{ id: 'deepseek-v4.1-flash-free', price_in: 0, price_out: 0 }],
  },
  {
    name: 'provider-x', api_key_env: 'K_TBH', priority: 5, strategy: 'failover',
    models: [{ id: 'TBH/deepseek-v4.1-flash:free', price_in: 0, price_out: 0 }],
  },
];

/** boot app ala provider-delete.test.js (health cache ikut sync). */
async function bootMobil(entries = MOBIL_PROVIDERS) {
  const { db } = tempDb();
  seedRate(db, 16000);
  const pf = writeProvidersFile(entries);
  const env = mockEnv(pf.entries);
  const providers = await import('../src/providers.js').then((m) => m.loadProviders({ file: pf.file, env }));
  for (const p of pf.entries)
    for (const mdl of p.models) seedPricing(db, { provider: p.name, model: mdl.id, price_in: mdl.price_in, price_out: mdl.price_out });
  // Isolasi tulis mobilisasi: alias/group test-only (jangan sentuh config/ produksi).
  const mobilDir = tempDir();
  const aliasesFile = join(mobilDir, 'model-aliases.json');
  const groupsFile = join(mobilDir, 'channel-groups.json');
  writeFileSync(aliasesFile, JSON.stringify({ version: 1, description: 'test', models: {}, display_order: [], hide_legacy: false }, null, 2));
  writeFileSync(groupsFile, JSON.stringify({ version: 1, description: 'test', groups: {} }, null, 2));
  const health = {
    cache: [],
    getModels() { return this.cache.map((m) => ({ ...m })); },
    getStatus(id) { return this.cache.find((m) => m.id === id) ?? { status: 'unknown', alive: false }; },
    stateFor(name) { return { status: 'alive', name, latency_ms: 10 }; },
    sync(src) {
      const list = src?.list ?? src ?? [];
      this.cache = [];
      for (const p of list) {
        if (p.enabled === false) continue;
        for (const m of p.models ?? []) this.cache.push({ id: m.id, provider: p.name, status: 'alive', alive: true, latency_ms: 10, last_check_at: 0 });
      }
    },
    start() {}, stop() {}, runOnce: async () => {},
  };
  health.sync(providers);
  const config = {
    port: 0, adminKey: TEST_ADMIN_KEY, hmacSecret: TEST_HMAC_SECRET,
    providersFile: pf.file, aliasesFile, groupsFile,
    healthIntervalMs: 10_000_000, healthTimeoutMs: 500,
    circuitFailures: 2, allowSelfRegister: false, minRemainUsd: 0.01, usdIdr: 16000,
  };
  const app = await bootApp({ db, config, providers, health, adminKey: TEST_ADMIN_KEY });
  const key = seedKey(db, { name: 'mobil-reader' });
  return { db, app, key, config, health, file: pf.file };
}

describe('MOBILISASI (1) canonical dedup same-model lintas provider', () => {
  test('1a. provider-x deepseek-v4.1-* + provider-x TBH/deepseek-v4.1-*:free = 1 canonical multi-route', () => {
    const catalog = buildCatalog([
      { name: 'provider-x', enabled: true, priority: 10, api_keys: ['k1'], models: [{ id: 'deepseek-v4.1-flash-free' }] },
      { name: 'provider-x', enabled: true, priority: 5, api_keys: ['t1'], models: [{ id: 'TBH/deepseek-v4.1-flash:free' }] },
    ]);
    const r = resolveEntries(catalog, 'deepseek-v4.1-flash');
    assert.equal(r.length, 2, `expect 2 routes, got ${r.length}`);
    assert.ok(r.every((e) => e.canonical === 'deepseek-v4.1-flash'));
    assert.deepEqual(new Set(r.map((e) => e.provider)), new Set(['provider-x', 'provider-x']));
  });

  test('1b. STRICT: v4 != v4.1 — deepseek-v4-flash TIDAK ikut canonical v4.1', () => {
    assert.notEqual(canonicalOf('deepseek-v4-flash-free'), 'deepseek-v4.1-flash');
    assert.notEqual(canonicalOf('TBH/deepseek-v4-flash:free'), 'deepseek-v4.1-flash');
    assert.equal(canonicalOf('TBH/deepseek-v4-flash:free'), 'deepseek-v4-flash');
  });

  test('1c. toleransi HANYA prefix TBH/ + case + :free/-free (bukan rewrite versi)', () => {
    // prefix + case ditoleransi
    assert.equal(canonicalOf('TBH/DeepSeek-V4.1-Flash'), 'deepseek-v4.1-flash');
    // varian tak dikenal = passthrough (fail-closed: jangan tebak-tebak)
    assert.equal(canonicalOf('TBH/deepseek-v4.2-flash:free'), 'TBH/deepseek-v4.2-flash:free');
  });
});

describe('MOBILISASI (2) smart-routing per model per provider per apikey', () => {
  test('2a. round_robin: key rotation maju per panggilan dalam 1 provider', () => {
    __resetKeyState();
    const p = { name: 'rr-prov', strategy: 'round_robin', api_keys: ['k1', 'k2', 'k3'] };
    const a = pickProviderKey(p, {});
    const b = pickProviderKey(p, {});
    const c = pickProviderKey(p, {});
    const seq = [a.index, b.index, c.index];
    assert.deepEqual(seq, [0, 1, 2], `round robin harus 0,1,2 — dapat ${seq}`);
  });

  test('2b. failover provider: pickProviders alive-first lalu priority', () => {
    const catalog = buildCatalog([
      { name: 'pA', enabled: true, priority: 20, api_keys: ['a'], models: [{ id: 'm-shared' }] },
      { name: 'pB', enabled: true, priority: 5, api_keys: ['b'], models: [{ id: 'm-shared' }] },
    ]);
    const health = { isAlive: (n) => n === 'pB' };
    const chain = pickProviders({ catalog, model: 'm-shared', health });
    assert.ok(chain.includes('pA') && chain.includes('pB'));
    assert.equal(chain[0], 'pB', 'provider alive harus di depan');
  });

  test('2c. failover strategy: pickProviderKey selalu pos 0 (primary dulu)', () => {
    __resetKeyState();
    const p = { name: 'fo-prov', strategy: 'failover', api_keys: ['k1', 'k2'] };
    assert.equal(pickProviderKey(p, {}).index, 0);
    assert.equal(pickProviderKey(p, {}).index, 0);
  });
});

describe('MOBILISASI (3) mismatch GET /v1/models upstream vs katalog', () => {
  test('3a. RED: GET /v1/models?raw=1 mentah per-provider (tanpa filterDisplay)', async () => {
    const ctx = await bootMobil();
    assert.ok(ctx.app.ok, ctx.app.error);
    const r = await ctx.app.asKey(ctx.key.raw)('/v1/models?raw=1');
    assert.equal(r.status, 200, `raw models harus 200 — dapat ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);
    const rows = r.body?.data ?? [];
    // mentah = 1 row per (provider,model) upstream persis: provider-x + provider-x = 2 id berbeda
    const ids = new Set(rows.map((m) => `${m.provider}/${m.id}`));
    assert.ok(ids.has('provider-x/deepseek-v4.1-flash-free'), `provider-x row hilang: ${[...ids]}`);
    assert.ok(ids.has('provider-x/TBH/deepseek-v4.1-flash:free'), `provider-x row hilang: ${[...ids]}`);
    assert.ok(rows.every((m) => m.provider), 'raw row WAJIB ada field provider');
  });

  test('3b. RED: GET /admin/models/raw per-provider + badge mismatch', async () => {
    const ctx = await bootMobil();
    assert.ok(ctx.app.ok, ctx.app.error);
    const r = await ctx.app.admin('/admin/models/raw');
    assert.equal(r.status, 200, `admin raw harus 200 — dapat ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);
    assert.ok(Array.isArray(r.body?.providers), 'body.providers harus array');
    const kios = r.body.providers.find((p) => p.name === 'provider-x');
    assert.ok(kios, 'provider-x harus ada');
    assert.equal(kios.model_count, 1);
  });
});

describe('MOBILISASI (4) kontrak admin baru utk UI 2-tab', () => {
  test('4a. RED: GET /admin/models/unified sorted persamaan terbanyak', async () => {
    const ctx = await bootMobil([
      ...MOBIL_PROVIDERS,
      {
        name: 'hcnsec', api_key_env: 'K_HC', priority: 8, strategy: 'round_robin',
        models: [
          { id: 'DeepSeek-V4.1-Flash', price_in: 0, price_out: 0 },
          { id: 'only-hcnsec-model', price_in: 1, price_out: 2 },
        ],
      },
    ]);
    assert.ok(ctx.app.ok, ctx.app.error);
    const r = await ctx.app.admin('/admin/models/unified?sort=providers');
    assert.equal(r.status, 200, `unified harus 200 — dapat ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);
    const rows = r.body?.models ?? [];
    assert.ok(rows.length >= 2, 'minimal canonical v4.1 + only-hcnsec-model');
    const top = rows[0];
    assert.ok((top.providers?.length ?? 0) >= (rows[1]?.providers?.length ?? 0), 'urut persamaan terbanyak dulu');
    const v41 = rows.find((m) => m.canonical === 'deepseek-v4.1-flash' || m.id === 'deepseek-v4.1-flash');
    assert.ok(v41, 'canonical deepseek-v4.1-flash harus ada');
    assert.equal(v41.providers?.length, 3, 'v4.1 dilayani 3 provider');
  });

  test('4b. RED: PUT /admin/models/display on/off + rename + reorder (optimistic-lock 409)', async () => {
    const ctx = await bootMobil();
    assert.ok(ctx.app.ok, ctx.app.error);
    const g0 = await ctx.app.admin('/admin/models/unified');
    assert.equal(g0.status, 200, `prasyarat unified 200 — dapat ${g0.status}`);
    const v = Number(g0.body?.version ?? 1);
    // stale version → 409 fail-closed
    const stale = await ctx.app.admin('/admin/models/display', {
      method: 'PUT',
      body: { expected_version: v - 1 >= 0 ? v - 1 : 999999, models: [] },
    });
    assert.equal(stale.status, 409, `stale version harus 409 — dapat ${stale.status}`);
    // fresh version → 200 + OFF model hilang dari /v1/models
    const put = await ctx.app.admin('/admin/models/display', {
      method: 'PUT',
      body: { expected_version: v, models: [{ id: 'deepseek-v4.1-flash', enabled: false }] },
    });
    assert.equal(put.status, 200, `display PUT harus 200 — dapat ${put.status}: ${JSON.stringify(put.body).slice(0, 200)}`);
    const ml = await ctx.app.asKey(ctx.key.raw)('/v1/models');
    const ids = (ml.body?.data ?? []).map((m) => m.id);
    assert.ok(!ids.includes('deepseek-v4.1-flash'), 'model OFF harus hilang dari /v1/models');
  });

  test('4c. RED: CRUD /admin/groups (group claude: haiku+sonnet+opus, drag reorder)', async () => {
    const ctx = await bootMobil();
    assert.ok(ctx.app.ok, ctx.app.error);
    const g0 = await ctx.app.admin('/admin/groups');
    assert.equal(g0.status, 200, `list groups 200 — dapat ${g0.status}`);
    const create = await ctx.app.admin('/admin/groups', {
      method: 'POST',
      body: { name: 'claude-test', display_name: 'Claude Test', models: ['claude-haiku', 'claude-sonnet', 'claude-opus'] },
    });
    assert.equal(create.status, 200, `create group 200 — dapat ${create.status}: ${JSON.stringify(create.body).slice(0, 200)}`);
    const g1 = await ctx.app.admin('/admin/groups');
    const grp = g1.body?.groups?.['claude-test'] ?? g1.body?.groups?.find?.((x) => x.name === 'claude-test');
    assert.ok(grp, 'group claude-test harus ada setelah create');
    const del = await ctx.app.admin('/admin/groups/claude-test', { method: 'DELETE', body: { expected_version: Number(g1.body?.version ?? 1) } });
    assert.equal(del.status, 200, `delete group 200 — dapat ${del.status}`);
  });
});
