/**
 * tests/console-chat.test.js — Admin Console: tes model langsung dari dashboard.
 *
 * Kontrak endpoint baru:
 *   POST /admin/console/chat (requireAdmin)
 *     body: { model, messages, safetyPolicy?, stream?, temperature?, max_tokens? }
 *     - stream !== false (DEFAULT) -> SSE passthrough; stream === false -> JSON tunggal
 *     - safetyPolicy: body.safetyPolicy===true | marker 'safetyPolicy/<m>' / '<m>-safetyPolicy';
 *       gate pool SAMA seperti v1 (marker + bukan anggota pool -> 404, bukan 500)
 *     - response headers: x-provider, x-request-id, x-upstream-model
 *     - semua provider gagal -> 503 provider_unavailable + detail failures
 *     - TIDAK menulis baris usage (traffic admin, bukan key user)
 *     - health.observe() dipanggil per attempt (traffic nyata -> status provider)
 *   GET /admin/health/providers — mencantumkan last_error/last_check_at/fails
 *     per provider (Health sub-tab di dashboard).
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  tempDb, seedRate, seedPricing, mockUpstream, bootApp, mockEnv,
  writeProvidersFile, closeAll, readSse, all, TEST_ADMIN_KEY, TEST_HMAC_SECRET,
} from './helpers.js';

const MODEL = 'mock-model-1';
const OUTSIDER = 'not-in-pool-model';

/** Pool sementara supaya MODEL dianggap eligible safetyPolicy. */
function writePoolFile(ids) {
  const file = join(tmpdir(), `uc-pool-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  const models = {};
  for (const id of ids) models[id] = { enabled: true, markup_pct: 0 };
  writeFileSync(file, JSON.stringify({ version: 1, models }));
  return file;
}

/** Health stub PENCATAT: observe() disimpan -> sub-tab Health bisa diuji. */
function recordingHealth() {
  const states = new Map();
  return {
    states,
    stateFor(name) {
      return states.get(name) ?? { name, status: 'unknown', latency_ms: null, last_error: null, last_check_at: 0, fails: 0 };
    },
    observe(name, r) {
      const st = states.get(name) ?? { name, status: 'unknown', latency_ms: null, fails: 0, last_error: null, last_check_at: 0 };
      st.last_check_at = Math.floor(Date.now() / 1000);
      if (r?.ok) { st.status = 'alive'; st.last_error = null; st.fails = 0; if (Number.isFinite(Number(r.latency_ms))) st.latency_ms = Number(r.latency_ms); }
      else { st.fails += 1; st.last_error = r?.error ?? 'error'; if (st.fails >= 2) st.status = 'dead'; }
      states.set(name, st);
    },
    getModels: () => [], getStatus: () => ({ status: 'unknown', alive: false }),
    start() {}, stop() {}, runOnce: async () => {},
  };
}

async function boot(upOpts = {}, { poolIds = [MODEL], catalogModels = [MODEL] } = {}) {
  const { db } = tempDb();
  seedRate(db, 16000);
  const up = await mockUpstream({ models: catalogModels, behavior: 'json', ...upOpts });
  const pf = writeProvidersFile([
    { name: 'pA', base_url: up.baseUrl, api_key_env: 'MOCK_KEY_0', priority: 1, models: catalogModels.map((id) => ({ id, price_in: 1, price_out: 2 })) },
  ]);
  const env = mockEnv(pf.entries);
  const providers = await import('../src/providers.js').then((m) => m.loadProviders({ file: pf.file, env }));
  for (const p of pf.entries)
    if (p.enabled !== false)
      for (const mdl of p.models) seedPricing(db, { provider: p.name, model: mdl.id, price_in: mdl.price_in, price_out: mdl.price_out });
  const health = recordingHealth();
  const config = {
    port: 0, adminKey: TEST_ADMIN_KEY, hmacSecret: TEST_HMAC_SECRET, providersFile: pf.file,
    safetyPolicyPoolFile: writePoolFile(poolIds),
    healthIntervalMs: 10_000_000, healthTimeoutMs: 500, circuitFailures: 2,
    allowSelfRegister: false, minRemainUsd: 0.01, usdIdr: 16000,
  };
  const app = await bootApp({ db, config, providers, health, adminKey: TEST_ADMIN_KEY });
  assert.ok(app.ok, app.error);
  return { app, db, up, health, config };
}

const CHAT = (over = {}) => ({ model: MODEL, messages: [{ role: 'user', content: 'halo dari konsol' }], ...over });

describe('admin console — POST /admin/console/chat', () => {
  test('non-stream: 200 + konten upstream + x-provider; TIDAK menulis usage', async () => {
    const { app, up, db, health } = await boot({ behavior: 'json' });
    const r = await app.admin('/admin/console/chat', { method: 'POST', body: CHAT({ stream: false }) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body?.choices?.[0]?.message?.content, 'mock answer', 'konten upstream diteruskan');
    assert.equal(r.headers.get('x-provider'), 'pA', 'header x-provider nama provider asli');
    assert.ok(r.headers.get('x-request-id'), 'x-request-id diset');
    // console = traffic admin -> tidak ada baris usage (tak ada key user untuk didebit)
    assert.equal(all(db, 'SELECT * FROM usage').length, 0, 'console tidak menulis usage');
    // upstream menerima model asli + pesan user
    assert.equal(up.requests.length, 1);
    assert.equal(up.requests[0].body.model, MODEL);
    assert.equal(up.requests[0].body.messages.at(-1).content, 'halo dari konsol');
    // health: attempt sukses -> alive + last_error null
    assert.equal(health.stateFor('pA').status, 'alive');
    assert.equal(health.stateFor('pA').last_error, null);
    await closeAll();
  });

  test('tanpa x-admin-key -> 403 (requireAdmin)', async () => {
    const { app } = await boot({});
    const res = await app.api('/admin/console/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(CHAT({ stream: false })),
    });
    assert.equal(res.status, 403);
    await closeAll();
  });

  test('model tidak dikenal -> 404 unknown_model (tanpa sentuh upstream)', async () => {
    const { app, up } = await boot({});
    const r = await app.admin('/admin/console/chat', { method: 'POST', body: CHAT({ model: 'ngawur-ngga-ada', stream: false }) });
    assert.equal(r.status, 404);
    assert.equal(r.body?.error?.code, 'unknown_model');
    assert.equal(up.requests.length, 0);
    await closeAll();
  });

  test('field wajib: model kosong / messages kosong -> 400', async () => {
    const { app } = await boot({});
    const r1 = await app.admin('/admin/console/chat', { method: 'POST', body: { model: '', messages: [], stream: false } });
    assert.equal(r1.status, 400);
    assert.equal(r1.body?.error?.code, 'bad_request');
    const r2 = await app.admin('/admin/console/chat', { method: 'POST', body: { model: MODEL, messages: [], stream: false } });
    assert.equal(r2.status, 400);
    assert.equal(r2.body?.error?.code, 'bad_request');
    await closeAll();
  });

  test('safetyPolicy (body.safetyPolicy) + anggota pool -> 200, system prompt disuntikkan', async () => {
    const { app, up } = await boot({ behavior: 'json' });
    const r = await app.admin('/admin/console/chat', { method: 'POST', body: CHAT({ stream: false, safetyPolicy: true }) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(up.requests[0].body.model, MODEL, 'upstream menerima model asli');
    const sys = up.requests[0].body.messages.find((m) => m.role === 'system');
    assert.ok(sys && sys.content.length > 100, 'safetyPolicy system prompt disuntikkan');
    await closeAll();
  });

  test('safetyPolicy marker model DI LUAR pool -> 200 + inject (KONSOL = LAB UKUR, TIDAK ada pool gate)', async () => {
    const { app, up } = await boot({ behavior: 'json' }, { poolIds: [MODEL], catalogModels: [MODEL, OUTSIDER] });
    const r = await app.admin('/admin/console/chat', { method: 'POST', body: CHAT({ model: `${OUTSIDER}-safetyPolicy`, stream: false }) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(up.requests[0].body.model, OUTSIDER, 'marker di-strip; model dilayani walau di luar pool');
    const sys = up.requests[0].body.messages.find((m) => m.role === 'system');
    assert.ok(sys && sys.content.length > 100, 'system prompt safetyPolicy disuntikkan (lab ukur bebas pool)');
    await closeAll();
  });

  test('safetyPolicy (body.safetyPolicy) + model DI LUAR pool -> 200 + inject (toggle lab ukur)', async () => {
    const { app, up } = await boot({ behavior: 'json' }, { poolIds: [MODEL], catalogModels: [MODEL, OUTSIDER] });
    const r = await app.admin('/admin/console/chat', { method: 'POST', body: CHAT({ model: OUTSIDER, stream: false, safetyPolicy: true }) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(up.requests[0].body.model, OUTSIDER);
    const sys = up.requests[0].body.messages.find((m) => m.role === 'system');
    assert.ok(sys && sys.content.length > 100, 'toggle tidak dibatasi pool — lab ukur kepatuhan');
    await closeAll();
  });

  test('safetyPolicy marker anggota pool -> inject + 200 (marker di-strip)', async () => {
    const { app, up } = await boot({ behavior: 'json' }, { poolIds: [MODEL] });
    const r = await app.admin('/admin/console/chat', { method: 'POST', body: CHAT({ model: `safetyPolicy/${MODEL}`, stream: false }) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(up.requests[0].body.model, MODEL, 'marker di-strip sebelum forward');
    const sys = up.requests[0].body.messages.find((m) => m.role === 'system');
    assert.ok(sys && sys.content.length > 100, 'system prompt safetyPolicy disuntikkan');
    await closeAll();
  });

  test('stream default: SSE frame + konten + [DONE]', async () => {
    const { app } = await boot({ behavior: 'sse_usage', chunks: ['Hel', 'lo'], prompt_tokens: 11, completion_tokens: 4 });
    const res = await app.api('/admin/console/chat', {
      method: 'POST',
      headers: { 'x-admin-key': TEST_ADMIN_KEY, 'content-type': 'application/json' },
      body: JSON.stringify(CHAT()), // stream tidak diset -> DEFAULT stream
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    assert.equal(res.headers.get('x-provider'), 'pA');
    const sse = await readSse(res);
    assert.equal(sse.done, true, 'stream ditutup dengan [DONE]');
    assert.ok(sse.text.includes('Hel') && sse.text.includes('lo'), 'delta konten diteruskan');
    assert.ok(sse.events.length >= 2, 'frame chat.completion.chunk diteruskan');
    await closeAll();
  });

  test('semua provider gagal -> 503 provider_unavailable + failures + health last_error', async () => {
    const { app, health } = await boot({ behavior: 'error', status: 500 });
    const r = await app.admin('/admin/console/chat', { method: 'POST', body: CHAT({ stream: false }) });
    assert.equal(r.status, 503);
    assert.equal(r.body?.error?.code, 'provider_unavailable');
    assert.ok(Array.isArray(r.body?.failures) && r.body.failures.length >= 1, 'detail failures ikut dilaporkan');
    // health: kegagalan upstream tercatat — last_error langsung, status 'dead'
    // butuh 2 gagal berturut (circuitFailures, sama seperti health.js asli).
    const st = health.stateFor('pA');
    assert.equal(st.last_error, 'http_500', `last_error 'http_500', dapat ${st.last_error}`);
    assert.ok(st.fails >= 1, 'fails terhitung');
    // dua gagal berturut -> dead (proteksi circuit breaker)
    await app.admin('/admin/console/chat', { method: 'POST', body: CHAT({ stream: false }) });
    assert.equal(health.stateFor('pA').status, 'dead');
    await closeAll();
  });

  test('stream: semua provider gagal sebelum header -> 503 (failover tidak merusak response)', async () => {
    const { app } = await boot({ behavior: 'status', status: 500 });
    const r = await app.admin('/admin/console/chat', { method: 'POST', body: CHAT() });
    assert.equal(r.status, 503);
    assert.equal(r.body?.error?.code, 'provider_unavailable');
    await closeAll();
  });
});

describe('admin health — GET /admin/health/providers (last_error sub-tab)', () => {
  test('mencantumkan last_error/last_check_at/fails per provider', async () => {
    const { app, health } = await boot({ behavior: 'error', status: 500 });
    // satu attempt gagal dulu supaya last_error terisi
    await app.admin('/admin/console/chat', { method: 'POST', body: CHAT({ stream: false }) });
    const r = await app.admin('/admin/health/providers');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const pA = (r.body?.providers ?? []).find((p) => p.name === 'pA');
    assert.ok(pA, 'pA ada di daftar');
    assert.equal(pA.last_error, 'http_500', 'last_error provider terlihat');
    assert.ok(pA.last_check_at > 0, 'last_check_at terisi (epoch detik)');
    assert.ok(pA.fails >= 1, 'fails terhitung');
    assert.equal(health.states.size, 1);
    await closeAll();
  });
});