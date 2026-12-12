/**
 * tests/injection-verify.route.test.js — route-level tests untuk
 * INJECTION VERIFY + AUTO-RETRY (src/routes/v1.js jalur safetyPolicy non-stream).
 * Run: node --test tests/injection-verify.route.test.js
 *
 * Skenario: backend safetyPolicy load-balance antara instance yang membawa
 * system prompt injeksi dan instance PLAIN yang membuangnya. Backend plain
 * melapor usage.prompt_tokens jauh di bawah expected → attempt dianggap
 * injeksi GAGAL → failover provider/key lain + header x-safetyPolicy_injection.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { estimateTokens } from '../src/usage.js';
import { INJECTION_HEADER } from '../src/injection-verify.js';
import {
  tempDb,
  seedKey,
  seedPricing,
  seedRate,
  writeProvidersFile,
  mockEnv,
  bootApp,
  all,
  TEST_HMAC_SECRET,
  TEST_ADMIN_KEY,
} from './helpers.js';

/* ------------------------------------------------------------- mock upstream */
/**
 * mockChatUpstream({ dropSystem }) — upstream OpenAI-compatible (SSE) yang
 * melapor usage.prompt_tokens sesuai body yang DITERIMA.
 *   dropSystem:true  -> hitung prompt_tokens TANPA message system pertama
 *                        (simulasi backend plain yang membuang system prompt)
 * Honest backend = tokenizer identik dengan estimasi gateway (char/3.5 +
 * 4 token/pesan + 3 priming) — memindai jalur route, bukan akurasi tokenizer.
 */
async function mockChatUpstream({ dropSystem = false, content = 'mock answer content' } = {}) {
  const requests = [];
  const readBody = (req) =>
    new Promise((resolve, reject) => {
      let buf = '';
      req.on('data', (c) => { buf += c; if (buf.length > 5e6) { reject(new Error('big')); req.destroy(); } });
      req.on('end', () => { try { resolve(buf ? JSON.parse(buf) : {}); } catch { resolve({}); } });
      req.on('error', reject);
    });
  const promptTokensOf = (body) => {
    let tokens = 0;
    const msgs = Array.isArray(body?.messages) ? body.messages : [];
    msgs.forEach((m, i) => {
      const isDropped = dropSystem && i === 0 && m.role === 'system';
      if (!isDropped) tokens += estimateTokens(typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''));
      if (!isDropped) tokens += 4; // overhead template per pesan
    });
    return tokens + 3; // reply priming
  };
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    requests.push({ method: req.method, path: req.url, headers: { ...req.headers }, body });
    if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: body?.model ?? 'shared', object: 'model' }] }));
      return;
    }
    const usage = {
      prompt_tokens: promptTokensOf(body),
      completion_tokens: 30,
      total_tokens: promptTokensOf(body) + 30,
    };
    const chunk = (delta, finish) =>
      'data: ' + JSON.stringify({ id: 'cmpl-mock', object: 'chat.completion.chunk', model: body?.model ?? 'shared', choices: [{ index: 0, delta: delta ?? {}, finish_reason: finish ?? null }] }) + '\n\n';
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(chunk({ content }));
    res.write('data: ' + JSON.stringify({ id: 'cmpl-mock', object: 'chat.completion.chunk', model: body?.model ?? 'shared', choices: [], usage }) + '\n\n');
    res.write(chunk(null, 'stop'));
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    requests,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

/* ----------------------------------------------------------------- fixture */
/** boot mirip tests/v1.test.js bootV1 — providers temp + health cache fake. */
async function bootChat({ entries, configExt } = {}) {
  const { db } = tempDb();
  seedRate(db, 16000);
  const pf = writeProvidersFile(entries);
  const env = mockEnv(pf.entries);
  const providers = await import('../src/providers.js').then((m) => m.loadProviders({ file: pf.file, env }));
  for (const p of pf.entries)
    if (p.enabled !== false)
      for (const m of p.models) seedPricing(db, { provider: p.name, model: m.id, price_in: m.price_in ?? 1, price_out: m.price_out ?? 2 });
  const cache = entries.map((e) => ({ id: 'shared', provider: e.name, alive: true, status: 'alive', latency_ms: 5, last_check_at: 1 }));
  const health = {
    getModels: () => cache.map((m) => ({ ...m })),
    getStatus: (id) => cache.find((m) => m.id === id) ?? { status: 'unknown', alive: false },
    stateFor: (name) => ({ status: 'alive', name, latency_ms: 5 }),
    observe() {},
    start() {}, stop() {}, runOnce: async () => {},
  };
  const config = {
    port: 0,
    adminKey: TEST_ADMIN_KEY,
    hmacSecret: TEST_HMAC_SECRET,
    providersFile: pf.file,
    healthIntervalMs: 10_000_000,
    healthTimeoutMs: 500,
    circuitFailures: 2,
    minRemainUsd: 0.01,
    usdIdr: 16000,
    safetyPolicyTimeoutMs: 20_000,
    ...configExt,
  };
  const app = await bootApp({ db, config, providers, health, adminKey: TEST_ADMIN_KEY });
  const key = seedKey(db, { name: 'inj-key', quota_usd: 10, remain_usd: 10 });
  return { db, app, key, close: async () => { if (app.ok) await app.close(); } };
}

const CHAT = () => ({ model: 'shared', messages: [{ role: 'user', content: 'halo dunia singkat' }] });
const chatReq = (ctx, over = {}) =>
  ctx.app.asKey(ctx.key.raw)('/v1/chat/completions', {
    method: 'POST',
    headers: { 'x-safetyPolicy': 'true' },
    body: CHAT(), // helpers.asKey stringify sendiri — jangan double-encode
    ...over,
  });

/* -------------------------------------------------------------------- tests */

test('injeksi VERIFIED di provider pertama — tanpa failover, tanpa header (mode retry)', async () => {
  const upA = await mockChatUpstream({ dropSystem: false });
  const upB = await mockChatUpstream({ dropSystem: false });
  const ctx = await bootChat({
    entries: [
      { name: 'pA', base_url: upA.baseUrl, api_key_env: 'K_A', priority: 1, models: [{ id: 'shared', price_in: 1, price_out: 2 }] },
      { name: 'pB', base_url: upB.baseUrl, api_key_env: 'K_B', priority: 2, models: [{ id: 'shared', price_in: 1, price_out: 2 }] },
    ],
  });
  assert.ok(ctx.app.ok, ctx.app.error);
  const r = await chatReq(ctx);
  assert.equal(r.status, 200, `harus 200, dapat ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  assert.equal(r.body?.choices?.[0]?.message?.content, 'mock answer content');
  assert.equal(upA.requests.length, 1, 'provider pertama dilayani');
  assert.equal(upB.requests.length, 0, 'tanpa failover kalau injeksi verified');
  assert.equal(upA.requests[0].headers[INJECTION_HEADER], undefined, 'attempt pertama tidak bawa header (mode retry)');
  const rows = all(ctx.db, 'SELECT * FROM usage');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider, 'pA');
  assert.equal(rows[0].status, 'ok');
  await ctx.close(); await upA.close(); await upB.close();
});

test('injeksi DROP di pA -> auto-retry pB + header x-safetyPolicy_injection', async () => {
  const upA = await mockChatUpstream({ dropSystem: true });   // backend plain: buang system prompt
  const upB = await mockChatUpstream({ dropSystem: false });  // backend safetyPolicy asli
  const ctx = await bootChat({
    entries: [
      { name: 'pA', base_url: upA.baseUrl, api_key_env: 'K_A', priority: 1, models: [{ id: 'shared', price_in: 1, price_out: 2 }] },
      { name: 'pB', base_url: upB.baseUrl, api_key_env: 'K_B', priority: 2, models: [{ id: 'shared', price_in: 1, price_out: 2 }] },
    ],
  });
  assert.ok(ctx.app.ok, ctx.app.error);
  const r = await chatReq(ctx);
  assert.equal(r.status, 200, `harus 200 dari pB, dapat ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  assert.equal(r.body?.choices?.[0]?.message?.content, 'mock answer content');
  assert.equal(upA.requests.length, 1, 'pA dicoba sekali (injeksi gagal)');
  assert.equal(upB.requests.length, 1, 'pB melayani setelah failover');
  // attempt-1 pA polos (baseline), attempt-2 pB bawa header
  assert.equal(upA.requests[0].headers[INJECTION_HEADER], undefined, 'pA attempt pertama tanpa header');
  const hdr = upB.requests[0].headers[INJECTION_HEADER];
  assert.match(String(hdr ?? ''), /^v1\|2\|\d+\|[0-9a-f-]{12}\|[0-9a-f]{8}\|[0-9a-f]{16}$/, 'pB membawa header signed');
  // usage tercatat di provider yang MEMANG melayani
  const rows = all(ctx.db, 'SELECT * FROM usage');
  assert.equal(rows.length, 1, 'tepat 1 baris usage (attempt gagal tidak ditagih)');
  assert.equal(rows[0].provider, 'pB');
  assert.equal(rows[0].status, 'ok');
  await ctx.close(); await upA.close(); await upB.close();
});

test('SEMUA provider drop injeksi -> 503 provider_unavailable (bukan jawaban tanpa persona)', async () => {
  const upA = await mockChatUpstream({ dropSystem: true });
  const upB = await mockChatUpstream({ dropSystem: true });
  const ctx = await bootChat({
    entries: [
      { name: 'pA', base_url: upA.baseUrl, api_key_env: 'K_A', priority: 1, models: [{ id: 'shared', price_in: 1, price_out: 2 }] },
      { name: 'pB', base_url: upB.baseUrl, api_key_env: 'K_B', priority: 2, models: [{ id: 'shared', price_in: 1, price_out: 2 }] },
    ],
  });
  assert.ok(ctx.app.ok, ctx.app.error);
  const r = await chatReq(ctx);
  assert.equal(r.status, 503, 'semua provider gagal injeksi -> 503');
  assert.match(String(r.body?.error?.code ?? r.body?.error?.type), /provider_unavailable/);
  assert.equal(upA.requests.length + upB.requests.length, 2, 'kedua provider dicoba, tidak lebih (budget 3)');
  // pA attempt-1 tanpa header, pB attempt-2 dengan header
  assert.equal(upA.requests[0].headers[INJECTION_HEADER], undefined);
  assert.ok(upB.requests[0].headers[INJECTION_HEADER], 'attempt ke-2 lintas provider sudah bawa header');
  assert.equal(all(ctx.db, 'SELECT * FROM usage').length, 0, 'tak ada attempt sukses -> tak ada usage row');
  await ctx.close(); await upA.close(); await upB.close();
});

test('KILL-SWITCH: injectionVerify=false -> perilaku lama (drop = dilayani apa adanya)', async () => {
  const upA = await mockChatUpstream({ dropSystem: true });
  const ctx = await bootChat({
    configExt: { injectionVerify: false },
    entries: [{ name: 'pA', base_url: upA.baseUrl, api_key_env: 'K_A', priority: 1, models: [{ id: 'shared', price_in: 1, price_out: 2 }] }],
  });
  assert.ok(ctx.app.ok, ctx.app.error);
  const r = await chatReq(ctx);
  assert.equal(r.status, 200, 'verify off -> request dilayani walau injeksi drop');
  assert.equal(upA.requests.length, 1);
  assert.equal(upA.requests[0].headers[INJECTION_HEADER], undefined);
  assert.equal(all(ctx.db, 'SELECT * FROM usage')[0].provider, 'pA');
  await ctx.close(); await upA.close();
});

test('header mode=always -> attempt pertama pun sudah bawa header', async () => {
  const upA = await mockChatUpstream({ dropSystem: false });
  const ctx = await bootChat({
    configExt: { injectionHeaderMode: 'always' },
    entries: [{ name: 'pA', base_url: upA.baseUrl, api_key_env: 'K_A', priority: 1, models: [{ id: 'shared', price_in: 1, price_out: 2 }] }],
  });
  assert.ok(ctx.app.ok, ctx.app.error);
  const r = await chatReq(ctx);
  assert.equal(r.status, 200);
  assert.match(String(upA.requests[0].headers[INJECTION_HEADER] ?? ''), /^v1\|1\|/, 'attempt 1 bawa header saat mode=always');
  await ctx.close(); await upA.close();
});

test('rotasi KEY dalam provider yang sama sebelum pindah provider (2 key di pA)', async () => {
  // pA punya 2 key; backend DROP di kedua key sama-sama -> setelah 2 attempt
  // (budget 3) pindah ke pB dan dilayani. Header muncul mulai attempt-2.
  const upA = await mockChatUpstream({ dropSystem: true });
  const upB = await mockChatUpstream({ dropSystem: false });
  const pfEntries = [
    { name: 'pA', api_key_env: 'K_A', priority: 1, models: [{ id: 'shared', price_in: 1, price_out: 2 }] },
    { name: 'pB', api_key_env: 'K_B', priority: 2, models: [{ id: 'shared', price_in: 1, price_out: 2 }] },
  ];
  const { db } = tempDb();
  seedRate(db, 16000);
  const dir = mkdtempSync(join(tmpdir(), 'gw2-inj-'));
  const file = join(dir, 'providers.json');
  const list = pfEntries.map((e, i) => ({
    name: e.name,
    base_url: i === 0 ? upA.baseUrl : upB.baseUrl,
    api_key_env: e.api_key_env,
    priority: e.priority,
    models: e.models,
    enabled: true,
    api_keys: i === 0 ? ['key-pA-1', 'key-pA-2'] : ['key-pB-1'],
  }));
  writeFileSync(file, JSON.stringify(list, null, 2));
  const env = { K_A: 'x', K_B: 'y' };
  const providers = await import('../src/providers.js').then((m) => m.loadProviders({ file, env }));
  for (const p of list) for (const m of p.models) seedPricing(db, { provider: p.name, model: m.id, price_in: 1, price_out: 2 });
  const cache = list.map((p) => ({ id: 'shared', provider: p.name, alive: true, status: 'alive', latency_ms: 5, last_check_at: 1 }));
  const health = {
    getModels: () => cache.map((m) => ({ ...m })),
    getStatus: (id) => cache.find((m) => m.id === id) ?? { status: 'unknown', alive: false },
    stateFor: (name) => ({ status: 'alive', name, latency_ms: 5 }),
    observe() {}, start() {}, stop() {}, runOnce: async () => {},
  };
  const config = {
    port: 0, adminKey: TEST_ADMIN_KEY, hmacSecret: TEST_HMAC_SECRET, providersFile: file,
    healthIntervalMs: 10_000_000, healthTimeoutMs: 500, circuitFailures: 2,
    minRemainUsd: 0.01, usdIdr: 16000, safetyPolicyTimeoutMs: 20_000,
  };
  const app = await bootApp({ db, config, providers, health, adminKey: TEST_ADMIN_KEY });
  const key = seedKey(db, { name: 'inj-key2', quota_usd: 10, remain_usd: 10 });
  assert.ok(app.ok, app.error);
  const r = await app.asKey(key.raw)('/v1/chat/completions', {
    method: 'POST', headers: { 'x-safetyPolicy': 'true' }, body: CHAT(),
  });
  assert.equal(r.status, 200, `dilayani pB, dapat ${r.status}`);
  assert.equal(upA.requests.length, 2, 'pA dicoba 2x (2 key) sebelum pindah provider');
  assert.equal(upB.requests.length, 1, 'pB melayani');
  const auths = upA.requests.map((rq) => rq.headers.authorization);
  assert.deepEqual([...new Set(auths)], ['Bearer key-pA-1', 'Bearer key-pA-2'], 'KEY BERBEDA dicoba di provider yang sama');
  assert.equal(upA.requests[0].headers[INJECTION_HEADER], undefined, 'attempt-1 tanpa header');
  assert.equal(upA.requests[1].headers.authorization, 'Bearer key-pA-2');
  assert.ok(upA.requests[1].headers[INJECTION_HEADER], 'attempt-2 (key ke-2) sudah bawa header');
  assert.ok(upB.requests[0].headers[INJECTION_HEADER], 'pB juga bawa header (budget masih sisa)');
  await app.close(); await upA.close(); await upB.close();
});