/**
 * tests/provider-delete.test.js — HAPUS PERMANEN provider + ON/OFF per-provider (KEPUTUSAN PEMILIK).
 *
 * Kontrak yang dibuktikan:
 *   DELETE /admin/providers/:name  -> hard delete (tulis ulang providers.json) + backup .bak-<epoch>
 *                                     + pengaman (confirm = nama provider, last_provider, version)
 *                                     + laporan hidden_models/affected_models + audit 'provider_purge'
 *   PUT    /admin/providers/toggle -> ON/OFF per-provider (tanpa hapus) + pengaman last_provider
 *                                     + audit 'provider_toggle'
 *   GET    /admin/providers/state  -> { ok, version, providers:[{name, enabled, models_total}] }
 *
 * Prinsip: 2 provider (pA & pB) yang sama-sama melayani 'shared-model', masing-masing punya
 * model eksklusif ('only-a' / 'only-b') supaya bisa menguji multi-provider + last_provider.
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  tempDb,
  seedKey,
  seedPricing,
  seedRate,
  writeProvidersFile,
  mockEnv,
  bootApp,
  closeAll,
  all,
  TEST_HMAC_SECRET,
  TEST_ADMIN_KEY,
} from './helpers.js';

afterEach(async () => { await closeAll(); });

const codeOf = (body) => body?.error?.code ?? body?.error?.type ?? body?.error;

/** Dua provider: 'shared-model' dilayani keduanya; 'only-a'/'-b' eksklusif. */
const TWO_PROVIDERS = [
  { name: 'pA', api_key_env: 'K_A', priority: 1, models: [{ id: 'shared-model', price_in: 1, price_out: 2 }, { id: 'only-a', price_in: 1, price_out: 2 }] },
  { name: 'pB', api_key_env: 'K_B', priority: 2, models: [{ id: 'shared-model', price_in: 1, price_out: 2 }, { id: 'only-b', price_in: 1, price_out: 2 }] },
];

/**
 * boot() — jalankan app dengan provider file temp + health cache yang BENAR-BENAR ikut `sync`
 * (meniru produksi: provider OFF/hapus hilang dari snapshot -> hilang dari GET /v1/models).
 */
async function boot() {
  const { db } = tempDb();
  seedRate(db, 16000);
  const pf = writeProvidersFile(TWO_PROVIDERS);
  const env = mockEnv(pf.entries);
  const providers = await import('../src/providers.js').then((m) => m.loadProviders({ file: pf.file, env }));
  for (const p of pf.entries)
    for (const mdl of p.models) seedPricing(db, { provider: p.name, model: mdl.id, price_in: mdl.price_in, price_out: mdl.price_out });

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
    port: 0,
    adminKey: TEST_ADMIN_KEY,
    hmacSecret: TEST_HMAC_SECRET,
    providersFile: pf.file,
    healthIntervalMs: 10_000_000,
    healthTimeoutMs: 500,
    circuitFailures: 2,
    allowSelfRegister: false,
    minRemainUsd: 0.01,
    usdIdr: 16000,
  };
  const app = await bootApp({ db, config, providers, health, adminKey: TEST_ADMIN_KEY });
  const key = seedKey(db, { name: 'models-reader' }); // buat GET /v1/models
  const models = async () => {
    const r = await app.asKey(key.raw)('/v1/models');
    return (r.body?.data ?? []).map((m) => `${m.provider}/${m.id}`);
  };
  const version = async () => (await app.admin('/admin/providers/state')).body?.version;
  const providerNames = async () => ((await app.admin('/admin/providers')).body?.providers ?? []).map((p) => p.name);
  return { db, app, key, config, health, file: pf.file, models, version, providerNames };
}

const auditActions = (db) => all(db, 'SELECT action, target FROM audit_log').map((r) => `${r.action}:${r.target}`);

describe('provider hard-delete + on/off', () => {
  test('1) hapus provider permanen: hilang dari providers.json DAN dari GET /admin/providers', async () => {
    const ctx = await boot();
    assert.ok(ctx.app.ok, ctx.app.error);
    assert.deepEqual((await ctx.providerNames()).sort(), ['pA', 'pB']);

    const del = await ctx.app.admin('/admin/providers/pA', { method: 'DELETE', body: { expected_version: await ctx.version(), confirm: 'pA' } });
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal(del.body?.ok, true);
    assert.equal(del.body?.removed, true);
    assert.equal(del.body?.provider, 'pA');

    // (a) file benar-benar ditulis ulang (baca dari disk, bukan dari memori)
    const onDisk = JSON.parse(readFileSync(ctx.file, 'utf8'));
    assert.deepEqual(onDisk.map((p) => p.name), ['pB'], 'pA hilang permanen dari providers.json');
    // (b) hilang dari endpoint admin
    assert.deepEqual(await ctx.providerNames(), ['pB']);
  });

  test('2) hapus provider: model eksklusifnya hilang dari GET /v1/models, model bersama tetap ada', async () => {
    const ctx = await boot();
    const before = await ctx.models();
    assert.ok(before.includes('pA/only-a'), 'prasyarat: only-a ada sebelum hapus');
    assert.ok(before.includes('pB/shared-model'));

    await ctx.app.admin('/admin/providers/pA', { method: 'DELETE', body: { expected_version: await ctx.version(), confirm: 'pA' } });

    const after = await ctx.models();
    assert.ok(!after.some((m) => m.includes('only-a')), 'only-a (eksklusif pA) hilang');
    assert.ok(!after.some((m) => m.startsWith('pA/')), 'tidak ada model pA tersisa');
    assert.ok(after.includes('pB/shared-model'), 'shared-model tetap dilayani pB');
  });

  test('3) hapus provider: backup file .bak-* benar-benar terbentuk', async () => {
    const ctx = await boot();
    const del = await ctx.app.admin('/admin/providers/pA', { method: 'DELETE', body: { expected_version: await ctx.version(), confirm: 'pA' } });
    assert.equal(del.status, 200);
    assert.match(String(del.body?.backup_path ?? ''), /\.bak-\d+$/, 'respons memuat backup_path');

    const dir = dirname(ctx.file);
    const backups = readdirSync(dir).filter((f) => f.startsWith('providers.json.bak-'));
    assert.equal(backups.length, 1, 'tepat satu file backup terbentuk');
    const saved = JSON.parse(readFileSync(`${dir}/${backups[0]}`, 'utf8'));
    assert.deepEqual(saved.map((p) => p.name).sort(), ['pA', 'pB'], 'backup memuat state SEBELUM hapus');
  });

  test('4) tolak hapus provider hidup terakhir -> 409 last_provider', async () => {
    const ctx = await boot();
    // hapus pB dulu (pA masih hidup) -> sah.
    const okDel = await ctx.app.admin('/admin/providers/pB', { method: 'DELETE', body: { expected_version: await ctx.version(), confirm: 'pB' } });
    assert.equal(okDel.status, 200, JSON.stringify(okDel.body));
    // sekarang pA satu-satunya provider hidup -> hapus harus ditolak.
    const deny = await ctx.app.admin('/admin/providers/pA', { method: 'DELETE', body: { expected_version: await ctx.version(), confirm: 'pA' } });
    assert.equal(deny.status, 409, JSON.stringify(deny.body));
    assert.match(String(codeOf(deny.body)), /last_provider/);
    // state tidak berubah (masih ada)
    assert.deepEqual(await ctx.providerNames(), ['pA']);
  });

  test('5) wajib confirm = nama provider -> 400 confirm_required', async () => {
    const ctx = await boot();
    const v = await ctx.version();
    for (const confirm of [undefined, '', 'salah', 'pB']) {
      const r = await ctx.app.admin('/admin/providers/pA', { method: 'DELETE', body: { expected_version: v, confirm } });
      assert.equal(r.status, 400, `confirm=${JSON.stringify(confirm)} harus 400, dapat ${r.status}`);
      assert.match(String(codeOf(r.body)), /confirm_required/);
    }
    // case-insensitive diterima: 'pa' untuk 'pA'
    const ok = await ctx.app.admin('/admin/providers/pA', { method: 'DELETE', body: { expected_version: v, confirm: 'pa' } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });

  test('6) expected_version hilang / bukan integer -> 400 bad_request', async () => {
    const ctx = await boot();
    for (const ev of [undefined, null, 'abc', 1.5, {}]) {
      const r = await ctx.app.admin('/admin/providers/pA', { method: 'DELETE', body: { expected_version: ev, confirm: 'pA' } });
      assert.equal(r.status, 400, `expected_version=${JSON.stringify(ev)} harus 400, dapat ${r.status}`);
      assert.match(String(codeOf(r.body)), /bad_request/);
    }
  });

  test('6b) expected_version usang -> 409 provider_version_conflict', async () => {
    const ctx = await boot();
    const r = await ctx.app.admin('/admin/providers/pA', { method: 'DELETE', body: { expected_version: 99999999, confirm: 'pA' } });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(String(codeOf(r.body)), /provider_version_conflict/);
    assert.deepEqual((await ctx.providerNames()).sort(), ['pA', 'pB'], 'state tidak berubah');
  });

  test('7) audit_log memuat action provider_purge', async () => {
    const ctx = await boot();
    await ctx.app.admin('/admin/providers/pA', { method: 'DELETE', body: { expected_version: await ctx.version(), confirm: 'pA' } });
    assert.ok(auditActions(ctx.db).includes('provider_purge:pA'), 'audit provider_purge tercatat');
  });

  test('8) toggle OFF provider: model eksklusif hilang, model multi-provider TETAP ada', async () => {
    const ctx = await boot();
    const off = await ctx.app.admin('/admin/providers/toggle', { method: 'PUT', body: { provider: 'pA', enabled: false, expected_version: await ctx.version() } });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal(off.body?.enabled, false);
    assert.ok((off.body?.hidden_models ?? []).includes('only-a'), 'laporan hidden_models memuat only-a');

    const models = await ctx.models();
    assert.ok(!models.some((m) => m.includes('only-a')), 'only-a hilang setelah pA di-OFF');
    assert.ok(models.includes('pB/shared-model'), 'shared-model tetap ada lewat pB');
    assert.ok(!models.some((m) => m.startsWith('pA/')), 'tidak ada model pA aktif');
    // provider TIDAK dihapus dari konfigurasi (masih ada, dengan enabled:false)
    const names = await ctx.providerNames();
    assert.deepEqual(names.sort(), ['pA', 'pB']);
    assert.equal((await ctx.app.admin('/admin/providers/state')).body.providers.find((p) => p.name === 'pA').enabled, false);

    // ON lagi -> model kembali
    const on = await ctx.app.admin('/admin/providers/toggle', { method: 'PUT', body: { provider: 'pA', enabled: true, expected_version: await ctx.version() } });
    assert.equal(on.status, 200);
    assert.ok((await ctx.models()).includes('pA/only-a'), 'only-a kembali setelah ON');
  });

  test('9) toggle OFF provider ON terakhir -> 409 last_provider', async () => {
    const ctx = await boot();
    const offB = await ctx.app.admin('/admin/providers/toggle', { method: 'PUT', body: { provider: 'pB', enabled: false, expected_version: await ctx.version() } });
    assert.equal(offB.status, 200, JSON.stringify(offB.body));
    const offA = await ctx.app.admin('/admin/providers/toggle', { method: 'PUT', body: { provider: 'pA', enabled: false, expected_version: await ctx.version() } });
    assert.equal(offA.status, 409, JSON.stringify(offA.body));
    assert.match(String(codeOf(offA.body)), /last_provider/);
  });

  test('10) toggle enabled non-boolean (string/undefined) -> 400', async () => {
    const ctx = await boot();
    const v = await ctx.version();
    for (const enabled of ['true', 'false', undefined, 1, 0, null]) {
      const r = await ctx.app.admin('/admin/providers/toggle', { method: 'PUT', body: { provider: 'pA', enabled, expected_version: v } });
      assert.equal(r.status, 400, `enabled=${JSON.stringify(enabled)} harus 400, dapat ${r.status}`);
      assert.match(String(codeOf(r.body)), /bad_request/);
    }
    // provider tak dikenal -> 404
    const nf = await ctx.app.admin('/admin/providers/toggle', { method: 'PUT', body: { provider: 'ghost', enabled: false, expected_version: v } });
    assert.equal(nf.status, 404);
    assert.match(String(codeOf(nf.body)), /not_found/);
  });

  test('11) toggle tercatat di audit_log (provider_toggle)', async () => {
    const ctx = await boot();
    await ctx.app.admin('/admin/providers/toggle', { method: 'PUT', body: { provider: 'pA', enabled: false, expected_version: await ctx.version() } });
    assert.ok(auditActions(ctx.db).includes('provider_toggle:pA'), 'audit provider_toggle tercatat');
  });

  test('12) GET /admin/providers/state memuat enabled tiap provider', async () => {
    const ctx = await boot();
    const r = await ctx.app.admin('/admin/providers/state');
    assert.equal(r.status, 200);
    assert.equal(r.body?.ok, true);
    assert.ok(Number.isInteger(r.body?.version), 'version integer');
    const byName = new Map((r.body?.providers ?? []).map((p) => [p.name, p]));
    assert.equal(byName.size, 2);
    for (const name of ['pA', 'pB']) {
      assert.ok(byName.has(name), `state memuat ${name}`);
      assert.equal(typeof byName.get(name).enabled, 'boolean', `${name}.enabled boolean`);
      assert.equal(byName.get(name).models_total, 2, `${name}.models_total`);
    }
    assert.ok(!JSON.stringify(r.body).match(/api_key|sk-|bearer/i), 'tanpa kunci rahasia');
  });
});