/**
 * tests/group-key-scope.test.js — GROUP → APIKEY scope + SEARCH all-field (MOBILISASI A+B).
 *
 * KONTRAK:
 *  A. matchesSearch(parts,id,provider,display_name,q): token AND, substring
 *     case-insensitive ke salah satu field (id, canonical, display_name,
 *     nama_model, version_model, keterangan_model[], provider, upstream_ids).
 *     ?q= di /admin/models/unified, /admin/models/raw, /v1/models.
 *  B. POST /admin/keys {group} / {models:"group:X"} -> models="group:<canonical>",
 *     group tak dikenal -> 400 group_not_found; GET /admin/keys ada
 *     resolved_models/scope_group; GET /v1/models terfilter per key;
 *     POST /v1/chat/completions non-anggota -> 403 model_forbidden,
 *     anggota -> 200 (mock upstream), '*' tetap full, OFF 404 prioritas.
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  tempDb, tempDir, seedKey, seedRate, writeProvidersFile, mockEnv,
  bootApp, mockUpstream, closeAll, TEST_HMAC_SECRET, TEST_ADMIN_KEY,
} from './helpers.js';
import { matchesSearch, parseModelParts } from '../src/model-unified.js';
import { keyAllowsModel, parseKeyScope } from '../src/key-scope.js';

afterEach(async () => { await closeAll(); });

const ENTRIES = [
  {
    name: 'provider-x', api_key_env: 'K_KIOS', priority: 10, strategy: 'round_robin',
    models: [
      { id: 'deepseek-v4.1-flash-free', price_in: 0, price_out: 0 },
      { id: 'muse-spark-1.3-contributor', price_in: 0, price_out: 0 },
    ],
  },
  {
    name: 'provider-x', api_key_env: 'K_TBH', priority: 5, strategy: 'failover',
    models: [{ id: 'TBH/deepseek-v4.1-flash:free', price_in: 0, price_out: 0 }],
  },
];

async function bootScope() {
  const { db } = tempDb();
  seedRate(db, 16000);
  const pf = writeProvidersFile(ENTRIES);
  const env = mockEnv(pf.entries);
  const providers = await import('../src/providers.js').then((m) => m.loadProviders({ file: pf.file, env }));
  const dir = tempDir();
  const aliasesFile = join(dir, 'model-aliases.json');
  const groupsFile = join(dir, 'channel-groups.json');
  writeFileSync(aliasesFile, JSON.stringify({ version: 1, description: 'test', models: {}, display_order: [], hide_legacy: false }, null, 2));
  writeFileSync(groupsFile, JSON.stringify({
    version: 1, description: 'test',
    groups: { deepseek: { display_name: 'DeepSeek', description: 'semua deepseek', models: ['deepseek-v4.1-flash-free', 'TBH/deepseek-v4.1-flash:free'] } },
  }, null, 2));
  const health = {
    cache: [], getModels() { return this.cache.map((m) => ({ ...m })); },
    stateFor(name) { return { status: 'alive', name, latency_ms: 10 }; },
    sync(src) {
      this.cache = [];
      for (const p of (src?.list ?? src ?? [])) {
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
  return { db, app, config, health };
}

describe('SEARCH all-field (A)', () => {
  test('unit: token AND, substring case-insensitive lintas field', () => {
    const parts = parseModelParts('TBH/DeepSeek-V4.1-Flash:free');
    const ok = (q) => matchesSearch(parts, 'deepseek-v4.1-flash', 'provider-x provider-x', 'DeepSeek V4.1 Flash', q,
      { canonical: 'deepseek-v4.1-flash', upstream_ids: { providerX: 'deepseek-v4.1-flash-free', providerX: 'TBH/deepseek-v4.1-flash:free' } });
    assert.equal(ok('free'), true, 'q=free harus cocok (keterangan)');
    assert.equal(ok('deepseek v4.1'), true, 'q=deepseek v4.1 harus cocok (nama+versi AND)');
    assert.equal(ok('DEEPSEEK'), true, 'case-insensitive');
    assert.equal(ok('provider-x'), true, 'provider ikut kriteria');
    assert.equal(ok('TBH/deepseek'), true, 'upstream_ids ikut kriteria');
    assert.equal(ok('deepseek v9'), false, 'AND: v9 tidak ada -> false');
    assert.equal(ok(''), true, 'kosong = tanpa filter');
    assert.equal(ok('   '), true, 'spasi saja = tanpa filter');
  });

  test('GET /admin/models/unified?q=deepseek v4.1 -> hanya canonical deepseek', async () => {
    const ctx = await bootScope();
    assert.ok(ctx.app.ok, ctx.app.error);
    const full = await ctx.app.admin('/admin/models/unified');
    assert.equal(full.status, 200);
    assert.ok((full.body?.models?.length ?? 0) >= 2, 'prasyarat: >=2 canonical');
    const f = await ctx.app.admin('/admin/models/unified?q=deepseek%20v4.1');
    assert.equal(f.status, 200);
    assert.ok(f.body.models.length >= 1, 'hasil search tak kosong');
    assert.ok(f.body.models.every((m) => JSON.stringify(m).toLowerCase().includes('deepseek')),
      `semua hasil harus deepseek: ${f.body.models.map((m) => m.id)}`);
    assert.ok(f.body.models.every((m) => JSON.stringify(m).toLowerCase().includes('v4.1')));
  });

  test('GET /admin/models/unified?q=free -> semua hasil bawa free', async () => {
    const ctx = await bootScope();
    assert.ok(ctx.app.ok, ctx.app.error);
    const f = await ctx.app.admin('/admin/models/unified?q=free');
    assert.equal(f.status, 200);
    assert.ok(f.body.models.length >= 1);
    assert.ok(f.body.models.every((m) => JSON.stringify(m).toLowerCase().includes('free')));
  });

  test('GET /admin/models/raw?q=nomatch-xyz -> provider tetap tampil models:[] + match_count 0', async () => {
    const ctx = await bootScope();
    assert.ok(ctx.app.ok, ctx.app.error);
    const f = await ctx.app.admin('/admin/models/raw?q=nomatch-xyz');
    assert.equal(f.status, 200);
    assert.ok(Array.isArray(f.body.providers) && f.body.providers.length >= 2, 'provider tetap tampil');
    assert.ok(f.body.providers.every((p) => Array.isArray(p.models) && p.models.length === 0), 'models kosong semua');
    assert.ok(f.body.providers.every((p) => p.match_count === 0), 'match_count 0 semua');
  });

  test('GET /v1/models?q=provider-x (raw) -> hanya baris provider-x', async () => {
    const ctx = await bootScope();
    assert.ok(ctx.app.ok, ctx.app.error);
    const key = seedKey(ctx.db, { name: 'reader' });
    const r = await ctx.app.asKey(key.raw)('/v1/models?raw=1&q=provider-x');
    assert.equal(r.status, 200);
    assert.ok(r.body.data.length >= 1, 'hasil tak kosong');
    assert.ok(r.body.data.every((m) => m.provider === 'provider-x'), `hanya providerX: ${r.body.data.map((m) => m.provider)}`);
  });
});

describe('GROUP → APIKEY scope (B)', () => {
  test('unit keyAllowsModel: * / group / list / versi STRICT / group hilang', () => {
    const groupsDoc = { groups: { deepseek: { models: ['deepseek-v4.1-flash-free'] } } };
    assert.equal(keyAllowsModel('*', 'anything-at-all', {}), true);
    assert.equal(keyAllowsModel('group:deepseek', 'deepseek-v4.1-flash', { groupsDoc }), true);
    assert.equal(keyAllowsModel('group:DEEPSEEK', 'TBH/deepseek-v4.1-flash:free', { groupsDoc }), true, 'nama group case-insensitive + toleransi free');
    assert.equal(keyAllowsModel('group:deepseek', 'claude-haiku', { groupsDoc }), false);
    assert.equal(keyAllowsModel('group:deepseek', 'deepseek-v4-flash', { groupsDoc }), false, 'versi STRICT: v4 != v4.1');
    assert.equal(keyAllowsModel('group:takada', 'deepseek-v4.1-flash', { groupsDoc }), false, 'group hilang -> tolak');
    assert.equal(keyAllowsModel('deepseek-v4.1-flash', 'deepseek-v4.1-flash-free', { groupsDoc }), true, 'list toleransi free');
    assert.equal(keyAllowsModel(['claude-haiku', 'deepseek-v4.1-flash'], 'deepseek-v4.1-flash', { groupsDoc }), true, 'list array');
    assert.equal(parseKeyScope('*').kind, 'all');
    assert.equal(parseKeyScope('group:DeepSeek').kind, 'group');
  });

  test('POST /admin/keys {group} -> models=group:deepseek; group tak dikenal -> 400 group_not_found', async () => {
    const ctx = await bootScope();
    assert.ok(ctx.app.ok, ctx.app.error);
    const ok = await ctx.app.admin('/admin/keys', { method: 'POST', body: { name: 'key-deepseek', group: 'DeepSeek' } });
    assert.equal(ok.status, 200, `create group key 200 — dapat ${ok.status}: ${JSON.stringify(ok.body).slice(0, 300)}`);
    assert.equal(ok.body.models, 'group:deepseek');
    assert.equal(ok.body.scope_group, 'deepseek');
    assert.ok(ok.body.key, 'raw key hanya di respons create');
    const bad = await ctx.app.admin('/admin/keys', { method: 'POST', body: { name: 'key-bad', group: 'takada' } });
    assert.equal(bad.status, 400, `group tak dikenal 400 — dapat ${bad.status}`);
    assert.equal(bad.body?.error?.code, 'group_not_found');
    const viaModels = await ctx.app.admin('/admin/keys', { method: 'POST', body: { name: 'key-via-models', models: 'group:deepseek' } });
    assert.equal(viaModels.status, 200);
    assert.equal(viaModels.body.models, 'group:deepseek');
    // '*' tetap default lama
    const star = await ctx.app.admin('/admin/keys', { method: 'POST', body: { name: 'key-star' } });
    assert.equal(star.status, 200);
    assert.equal(star.body.models, '*');
  });

  test('GET /admin/keys sertakan scope_group/resolved_models tanpa raw key', async () => {
    const ctx = await bootScope();
    assert.ok(ctx.app.ok, ctx.app.error);
    const c = await ctx.app.admin('/admin/keys', { method: 'POST', body: { name: 'key-g', group: 'deepseek' } });
    assert.equal(c.status, 200);
    const raw = c.body.key;
    const list = await ctx.app.admin('/admin/keys');
    assert.equal(list.status, 200);
    const row = list.body.keys.find((k) => k.name === 'key-g');
    assert.ok(row, 'key group ada di list');
    assert.equal(row.scope_group, 'deepseek');
    assert.ok(Array.isArray(row.resolved_models) && row.resolved_models.length >= 1, 'resolved_models terisi');
    assert.ok(!JSON.stringify(list.body).includes(raw), 'raw key TIDAK bocor di list');
  });

  test('GET /v1/models key group deepseek -> hanya deepseek; key * tetap full', async () => {
    const ctx = await bootScope();
    assert.ok(ctx.app.ok, ctx.app.error);
    const g = await ctx.app.admin('/admin/keys', { method: 'POST', body: { name: 'key-g2', group: 'deepseek' } });
    assert.equal(g.status, 200);
    const s = await ctx.app.admin('/admin/keys', { method: 'POST', body: { name: 'key-s' } });
    assert.equal(s.status, 200);
    const scoped = await ctx.app.asKey(g.body.key)('/v1/models?raw=1');
    assert.equal(scoped.status, 200);
    assert.ok(scoped.body.data.length >= 1, 'scoped tak kosong');
    assert.ok(scoped.body.data.every((m) => String(m.id).toLowerCase().includes('deepseek')),
      `hanya deepseek: ${scoped.body.data.map((m) => m.id)}`);
    const full = await ctx.app.asKey(s.body.key)('/v1/models?raw=1');
    assert.equal(full.status, 200);
    assert.ok(full.body.data.length > scoped.body.data.length, `full (${full.body.data.length}) > scoped (${scoped.body.data.length})`);
  });

  test('chat anggota -> 200 (mock upstream); non-anggota -> 403 model_forbidden; OFF 404 prioritas', async () => {
    const ctx = await bootScope();
    assert.ok(ctx.app.ok, ctx.app.error);
    // upstream mock: arahkan provider ke mock server
    const up = await mockUpstream({ behavior: 'json' });
    const { loadProviders } = await import('../src/providers.js');
    const pf = { file: ctx.config.providersFile };
    void pf;
    // patch deps.providers list base_url -> mock (langsung via boot config ulang tidak bisa;
    // gunakan providers file yang sama: tulis ulang dengan base_url mock)
    const { writeFileSync: wfs, readFileSync: rfs } = await import('node:fs');
    const list = JSON.parse(rfs(ctx.config.providersFile, 'utf8'));
    for (const p of list) p.base_url = up.baseUrl;
    wfs(ctx.config.providersFile, JSON.stringify(list, null, 2));
    const reloaded = await loadProviders({ file: ctx.config.providersFile, env: mockEnv(list) });
    // reload deps providers + health sync: paling sederhana — boot ulang app dgn providers baru
    // (db/config/health sama, aliases/groups temp sama).
    const app2 = await bootApp({ db: ctx.db, config: ctx.config, providers: reloaded, health: ctx.health, adminKey: TEST_ADMIN_KEY });
    ctx.health.sync(reloaded);
    assert.ok(app2.ok, app2.error);
    const g = await app2.admin('/admin/keys', { method: 'POST', body: { name: 'key-chat', group: 'deepseek' } });
    assert.equal(g.status, 200);
    const asG = app2.asKey(g.body.key);
    const member = await asG('/v1/chat/completions', { method: 'POST', body: { model: 'deepseek-v4.1-flash-free', messages: [{ role: 'user', content: 'hi' }] } });
    assert.equal(member.status, 200, `anggota harus 200 — dapat ${member.status}: ${JSON.stringify(member.body).slice(0, 300)}`);
    const non = await asG('/v1/chat/completions', { method: 'POST', body: { model: 'muse-spark-1.3-contributor', messages: [{ role: 'user', content: 'hi' }] } });
    assert.equal(non.status, 403, `non-anggota harus 403 — dapat ${non.status}`);
    assert.equal(non.body?.error?.code, 'model_forbidden');
    assert.match(non.body?.error?.message ?? '', /di luar scope key \(group: deepseek\)/);
    const unknown = await asG('/v1/chat/completions', { method: 'POST', body: { model: 'model-tak-ada-xyz', messages: [{ role: 'user', content: 'hi' }] } });
    assert.equal(unknown.status, 404, 'OFF/unknown tetap 404 (prioritas atas 403)');
  });
});
