/**
 * tests/v1.test.js — Test Matrix #14–#19 (PLAN §9, fase T5 — routes v1 + proxy)
 * Kontrak (lihat header tests/helpers.js):
 *   createApp(deps)->app ; deps={db, config, providers, health} ; TIDAK boleh probe saat build (SD<50ms)
 *   GET  /v1/models            -> {data:[{id, provider, alive, latency_ms, last_check_at, status}]}
 *                                 dari CACHE health; ?alive=true / ?provider=x filter; model tanpa probe -> 'unknown'
 *   POST /v1/chat/completions  -> non-stream JSON (usage upstream) ATAU SSE stream + [DONE];
 *                                 failover provider; semua gagal -> 503 provider_unavailable;
 *                                 model tidak dikenal -> 404 unknown_model TANPA usage row
 *   GET  /v1/usage/me          -> {percent, used_usd, remain_usd, quota_usd, models, total_requests, last_7d}
 *   Auth (matrix #19): key salah/unknown -> 401 invalid_key ; disabled -> 403 ; expired -> 403
 *                      (KEPUTUSAN A) ; saldo habis/tipis -> 402 insufficient_quota (KEPUTUSAN B:
 *                      minRemain = max(config.minRemainUsd, quota_usd*0.01)).
 *   Error convention (PLAN §4): body {error:{type, message, code}}.
 *
 * Catatan stream tanpa usage (matrix #16): test memilih status='estimated' (BUKAN 'ok') karena
 * PLAN §6 §3 secara eksplisit men-flag estimasi; builder yang mengimplementasikan 'ok' + flag
 * metadata estimated=true harus sepakat lewat TEST_CHANGES.md.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  tempDb,
  seedKey,
  seedPricing,
  seedRate,
  seedUsage,
  writeProvidersFile,
  mockEnv,
  bootApp,
  mockUpstream,
  readSse,
  all,
  get,
  TEST_HMAC_SECRET,
  TEST_ADMIN_KEY,
} from './helpers.js';

/* ------------------------------------------------------------------ fixtures */
/**
 * boot lengkap utk v1/integration: providers.json temp (enabled:false tidak ada),
 * pricing di-seed manual ke DB (test-side, tidak bergantung src/providers.js),
 * health = fake object murni dari cache yang kita suapkan (matrix #14 menuntut /v1/models
 * baca cache — fake membuktikan jalur baca-cache tanpa menyentuh src/health.js).
 *
 * @param {object} o
 *   entries   : partial utk writeProvidersFile (default: 1 provider 'pA' model 'shared')
 *   models    : isi cache health utk getModels() (default: shared alive)
 *   keyOpts   : seed key default (null = tidak seed); return ctx.key
 *   configExt : override field config (mis. minRemainUsd)
 */
async function bootV1({ entries, models, keyOpts = {}, configExt, rate = 16000 } = {}) {
  const { db } = tempDb();
  seedRate(db, rate);
  const pf = writeProvidersFile(
    entries ?? [
      {
        name: 'pA',
        api_key_env: 'K_A',
        priority: 1,
        models: [
          { id: 'shared', price_in: 1, price_out: 2 },
          { id: 'other', price_in: 1, price_out: 2 },
        ],
      },
    ],
  );
  const env = mockEnv(pf.entries);
  const providers = await import('../src/providers.js').then((m) =>
    m.loadProviders({ file: pf.file, env }),
  );
  // seed pricing deterministik dari definisi katalog (sumber kebenaran = entry yang kita tulis,
  // bukan hasil normalisasi src — menghindari asumsi keputusan D)
  for (const p of pf.entries)
    if (p.enabled !== false)
      for (const mdl of p.models) seedPricing(db, { provider: p.name, model: mdl.id, price_in: mdl.price_in, price_out: mdl.price_out });

  const cache = models ?? [
    { id: 'shared', provider: 'pA', alive: true, status: 'alive', latency_ms: 10, last_check_at: Math.floor(Date.now() / 1000) },
  ];
  let getModelsCalls = 0;
  const health = {
    getModels: () => {
      getModelsCalls++;
      return cache.map((m) => ({ ...m }));
    },
    getStatus: (id) => cache.find((m) => m.id === id) ?? { status: 'unknown', alive: false },
    stateFor: (name) => ({ status: 'alive', name, latency_ms: 10 }),
    start() {},
    stop() {},
    runOnce: async () => {},
  };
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
    usdIdr: rate,
    ...configExt,
  };
  const app = await bootApp({ db, config, providers, health, adminKey: TEST_ADMIN_KEY });
  const key = keyOpts === null ? null : seedKey(db, { name: 'v1-key', quota_usd: 10, remain_usd: 10, ...keyOpts });
  const chat = key ? app.asKey(key.raw) : null;
  return {
    db, app, key, env, config, providers, file: pf.file, cache,
    chat,
    healthCalls: () => getModelsCalls,
    close: async () => { if (app.ok) await app.close(); },
  };
}

const MODEL = 'shared';
const MSGS = [{ role: 'user', content: 'halo dunia singkat' }];
const CHAT = (over = {}) => ({ model: MODEL, messages: MSGS, ...over });
const codeOf = (body) => body?.error?.code ?? body?.error?.type ?? body?.code ?? body?.error;

/**
 * Baca SSE dengan tolerant-error + DEADLINE.
 * - upstream memutus stream di tengah -> reader melempar; tangkap, kembalikan yang terkumpul.
 * - gateway TIDAK pernah menutup stream (mis. ikut hang) -> reject eksplisit "DEADLINE" —
 *   test gagal dengan pesan jelas, bukan menggantung selamanya (PLAN §10 pitfall 9).
 */
async function collectSse(res, timeoutMs = 5000) {
  const done = readSse(res);
  let timer;
  const deadline = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error('DEADLINE: gateway tidak menutup stream')), timeoutMs);
  });
  try {
    return await Promise.race([done, deadline]);
  } catch (err) {
    if (String(err?.message).includes('DEADLINE')) throw err;
    return { events: [], done: false, text: '', raw: '', errored: true };
  } finally {
    clearTimeout(timer);
  }
}

const est = (chars) => Math.max(1, Math.round(chars / 3.5)); // KEPUTUSAN G (char/3.5, round, min 1)
const usageRows = (db) => all(db, 'SELECT * FROM usage ORDER BY id');

/* ------------------------------------------------------------------ tests */
describe('T5 v1 routes', () => {
  test('#14 v1/models — dari cache health; ?alive=true filter; tanpa probe -> unknown', async () => {
    const ctx = await bootV1({
      models: [
        { id: 'shared', provider: 'pA', alive: true, status: 'alive', latency_ms: 12, last_check_at: 1 },
        { id: 'sick', provider: 'pA', alive: false, status: 'dead', latency_ms: 999, last_check_at: 2 },
        // model katalog yang belum pernah diprobe: TIDAK ada di cache fake -> route harus lapor unknown
      ],
    });
    const { app, key } = ctx;
    assert.ok(app.ok, app.error);
    const r = await app.asKey(key.raw)('/v1/models');
    assert.equal(r.status, 200, 'GET /v1/models harus 200');
    assert.equal(r.body?.error, undefined, 'respons tidak boleh error');
    const ids = (r.body?.data ?? []).map((m) => m.id).sort();
    // FIX(orchestrator, TEST_CHANGES.md#3): literal lama ['other','sick','shared'] BUKAN hasil
    // sort alfabet (shared < sick). Set yang dimaksud tetap sama: {other, shared, sick}.
    assert.deepEqual(ids, ['other', 'shared', 'sick'], 'memuat cache + model katalog tanpa probe (status unknown)');
    const sick = r.body.data.find((m) => m.id === 'sick');
    assert.equal(sick.alive, false);
    assert.equal(sick.status, 'dead');
    const never = r.body.data.find((m) => m.id === 'other');
    assert.equal(never.status, 'unknown', 'model tanpa probe = unknown (PLAN §5)');
    assert.equal(never.alive, false);
    // filter
    const alive = await app.asKey(key.raw)('/v1/models?alive=true');
    const aliveIds = (alive.body?.data ?? []).map((m) => m.id);
    assert.deepEqual(aliveIds, ['shared'], '?alive=true hanya yang alive');
    const byProv = await app.asKey(key.raw)('/v1/models?provider=pA');
    for (const m of byProv.body?.data ?? []) assert.equal(m.provider ?? 'pA', 'pA', '?provider filter');
    // baca cache, BUKAN probe: route hanya boleh menyentuh health lewat getModels/getStatus
    assert.ok(ctx.healthCalls() >= 1, '/v1/models harus baca health.getModels() (cache)');
    await ctx.close();
  });

  test('#15 v1/chat non-stream — usage upstream 120/30 dipakai; 1 usage row; cost sesuai pricing seed', async () => {
    const up = await mockUpstream({ behavior: 'json', prompt_tokens: 120, completion_tokens: 30 });
    const ctx = await bootV1({
      entries: [{ name: 'pA', base_url: up.baseUrl, api_key_env: 'K_A', priority: 1, models: [{ id: 'shared', price_in: 1, price_out: 2 }] }],
    });
    const { app, key, db } = ctx;
    assert.ok(app.ok, app.error);
    const r = await app.asKey(key.raw)('/v1/chat/completions', { method: 'POST', body: CHAT() });
    assert.equal(r.status, 200, `chat non-stream harus 200, dapat ${r.status} ${JSON.stringify(r.body)}`);
    assert.equal(r.body?.usage?.prompt_tokens, 120, 'pakai ANGKA UPSTREAM, bukan estimasi char prompt');
    assert.equal(r.body?.usage?.completion_tokens, 30);
    assert.equal(r.body?.usage?.total_tokens, 150);
    assert.ok(r.body?.choices?.[0]?.message?.content, 'choices diteruskan ke client');
    const rows = usageRows(db);
    assert.equal(rows.length, 1, 'tepat 1 baris usage');
    const row = rows[0];
    assert.equal(row.prompt_tokens, 120);
    assert.equal(row.completion_tokens, 30);
    assert.equal(row.stream, 0);
    assert.equal(row.model, MODEL);
    assert.equal(row.status, 'ok');
    // cost: (120/1e6)*1 + (30/1e6)*2 = 0.00018 USD ; IDR dari rates seed
    assert.ok(Math.abs(row.cost_usd - 0.00018) < 1e-9, `cost_usd 0.00018, dapat ${row.cost_usd}`);
    assert.ok(Math.abs(row.cost_idr - 0.00018 * 16000) < 1e-6, `cost_idr dari rates, dapat ${row.cost_idr}`);
    const k = get(db, 'SELECT remain_usd FROM api_keys WHERE id = ?', key.id);
    assert.ok(Math.abs(k.remain_usd - (10 - 0.00018)) < 1e-9, 'debit = cost, saldo berkurang');
    // teruskan ke upstream yang benar + body model utuh
    assert.equal(up.requests.length, 1);
    assert.match(up.requests[0].path, /^\/v1\/chat\/completions/, 'KEPUTUSAN C: base_url + /v1/chat/completions');
    assert.equal(up.requests[0].body.model, MODEL);
    await ctx.close();
    await up.close();
  });

  test('#16 v1/chat stream — delta sampai [DONE]; usage upstream (sse_usage); tanpa usage -> estimasi char/3.5', async () => {
    // (a) stream dengan chunk usage (stream_options.include_usage) -> angka upstream
    const upA = await mockUpstream({ behavior: 'sse_usage', chunks: ['Hello', ' world', '!'], prompt_tokens: 120, completion_tokens: 30 });
    const ctxA = await bootV1({
      entries: [{ name: 'pA', base_url: upA.baseUrl, api_key_env: 'K_A', priority: 1, models: [{ id: 'shared', price_in: 1, price_out: 2 }] }],
    });
    assert.ok(ctxA.app.ok, ctxA.app.error);
    const resA = await ctxA.app.asKey(ctxA.key.raw)('/v1/chat/completions', {
      method: 'POST',
      body: CHAT({ stream: true, stream_options: { include_usage: true } }),
    });
    assert.equal(resA.status, 200);
    assert.match(resA.headers.get('content-type') ?? '', /text\/event-stream/, 'stream harus content-type SSE');
    const sA = await collectSse(resA);
    assert.equal(sA.done, true, 'client harus melihat data: [DONE]');
    assert.equal(sA.text, 'Hello world!', 'semua delta.content mengalir utuh');
    const rowA = usageRows(ctxA.db)[0];
    assert.equal(rowA.prompt_tokens, 120, 'usage dari chunk upstream, bukan estimasi');
    assert.equal(rowA.completion_tokens, 30);
    assert.equal(rowA.stream, 1);
    assert.equal(rowA.status, 'ok');
    await ctxA.close();
    await upA.close();

    // (b) stream TANPA usage -> estimasi char/3.5 dari delta terkumpul.
    //     KEPUTUSAN test: status='estimated' (PLAN §6 flag estimasi). 'ok' + metadata flagged
    //     juga acceptable bila builder dokumentasikan di TEST_CHANGES.md.
    const chunks = ['Hello', ' world', '!']; // 12 char -> round(12/3.5)=3
    const upB = await mockUpstream({ behavior: 'sse', chunks });
    const ctxB = await bootV1({
      entries: [{ name: 'pA', base_url: upB.baseUrl, api_key_env: 'K_A', priority: 1, models: [{ id: 'shared', price_in: 1, price_out: 2 }] }],
    });
    assert.ok(ctxB.app.ok, ctxB.app.error);
    const resB = await ctxB.app.asKey(ctxB.key.raw)('/v1/chat/completions', { method: 'POST', body: CHAT({ stream: true }) });
    const sB = await collectSse(resB);
    assert.equal(sB.done, true);
    assert.equal(sB.text, chunks.join(''));
    const rowB = usageRows(ctxB.db)[0];
    assert.equal(rowB.completion_tokens, est(12), 'completion = round(total chars delta / 3.5)');
    assert.equal(rowB.prompt_tokens, est(JSON.stringify(MSGS).length), 'prompt = round(chars pesan / 3.5)');
    assert.ok(['estimated', 'ok'].includes(rowB.status), `status ok/estimated, dapat ${rowB.status}`);
    assert.equal(rowB.status, 'estimated', "test mengunci 'estimated' (lihat catatan header)");
    await ctxB.close();
    await upB.close();
  });

  test('#17 v1/chat disconnect — upstream close_mid: usage tetap tertulis, status=disconnect, completion dari delta terkumpul', async () => {
    const up = await mockUpstream({ behavior: 'close_mid', chunks: ['AAAA', 'BBBB', 'CCCC', 'DDDD'], closeAfter: 2 });
    const ctx = await bootV1({
      entries: [{ name: 'pA', base_url: up.baseUrl, api_key_env: 'K_A', priority: 1, models: [{ id: 'shared', price_in: 1, price_out: 2 }] }],
    });
    assert.ok(ctx.app.ok, ctx.app.error);
    const res = await ctx.app.asKey(ctx.key.raw)('/v1/chat/completions', { method: 'POST', body: CHAT({ stream: true }) });
    await collectSse(res); // aliran terputus di tengah — toleransi error, yang penting sisi gateway menulis usage
    const rows = usageRows(ctx.db);
    assert.equal(rows.length, 1, 'disconnect TETAP menulis tepat 1 baris usage (PLAN §6.4, jangan buang)');
    const row = rows[0];
    assert.equal(row.status, 'disconnect', "status='disconnect' (KEPUTUSAN I)");
    assert.ok(row.completion_tokens > 0, `completion dari 2 delta terkumpul, bukan 0, dapat ${row.completion_tokens}`);
    assert.equal(row.completion_tokens, est(8), '2 chunk x 4 char = 8 char -> round(8/3.5)=2');
    assert.equal(row.stream, 1);
    await ctx.close();
    await up.close();
  });

  test('#18 v1/chat failover — provider A error 500 -> sukses ke B, usage.provider=B; semua gagal -> 503 provider_unavailable', async () => {
    // (a) A mati, B hidup (katalog sama 'shared'; priority A=1 -> A dicoba duluan)
    const upA = await mockUpstream({ behavior: 'error' }); // selalu 500
    const upB = await mockUpstream({ behavior: 'json', prompt_tokens: 120, completion_tokens: 30 });
    const ctx = await bootV1({
      entries: [
        { name: 'pA', base_url: upA.baseUrl, api_key_env: 'K_A', priority: 1, models: [{ id: 'shared', price_in: 1, price_out: 2 }] },
        { name: 'pB', base_url: upB.baseUrl, api_key_env: 'K_B', priority: 2, models: [{ id: 'shared', price_in: 1, price_out: 2 }] },
      ],
      models: [
        { id: 'shared', provider: 'pA', alive: true, status: 'alive', latency_ms: 5, last_check_at: 1 },
        { id: 'shared', provider: 'pB', alive: true, status: 'alive', latency_ms: 50, last_check_at: 1 },
      ],
    });
    assert.ok(ctx.app.ok, ctx.app.error);
    const r = await ctx.app.asKey(ctx.key.raw)('/v1/chat/completions', { method: 'POST', body: CHAT() });
    assert.equal(r.status, 200, `failover harus transparan utk client, dapat ${r.status} ${JSON.stringify(r.body)}`);
    assert.equal(r.body?.usage?.completion_tokens, 30);
    const row = usageRows(ctx.db)[0];
    assert.equal(row.provider, 'pB', 'usage baris mencatat provider yang MEMANG melayani');
    assert.ok(upA.requests.length >= 1, 'pA sempat dicoba (rantai failover)');
    assert.ok(upB.requests.length >= 1, 'pB menerima forward');
    await ctx.close();
    await upA.close();
    await upB.close();

    // (b) semua provider gagal -> 503 provider_unavailable
    const upC = await mockUpstream({ behavior: 'status', status: 500 });
    const upD = await mockUpstream({ behavior: 'error' });
    const ctx2 = await bootV1({
      entries: [
        { name: 'pA', base_url: upC.baseUrl, api_key_env: 'K_A', priority: 1, models: [{ id: 'shared', price_in: 1, price_out: 2 }] },
        { name: 'pB', base_url: upD.baseUrl, api_key_env: 'K_B', priority: 2, models: [{ id: 'shared', price_in: 1, price_out: 2 }] },
      ],
      models: [
        { id: 'shared', provider: 'pA', alive: true, status: 'alive', latency_ms: 5, last_check_at: 1 },
        { id: 'shared', provider: 'pB', alive: true, status: 'alive', latency_ms: 5, last_check_at: 1 },
      ],
    });
    assert.ok(ctx2.app.ok, ctx2.app.error);
    const r2 = await ctx2.app.asKey(ctx2.key.raw)('/v1/chat/completions', { method: 'POST', body: CHAT() });
    assert.equal(r2.status, 503, 'semua provider gagal -> 503');
    assert.match(String(codeOf(r2.body)), /provider_unavailable/, 'kode error provider_unavailable (PLAN §4)');
    assert.ok(upC.requests.length >= 1 && upD.requests.length >= 1, 'KEDUA provider dicoba sebelum menyerah');
    await ctx2.close();
    await upC.close();
    await upD.close();
  });

  test('#19 v1/auth — 401 key salah/unknown/tanpa Bearer; 403 disabled/expired; 402 saldo habis/tipis', async () => {
    const up = await mockUpstream({ behavior: 'json' });
    const ctx = await bootV1({
      entries: [{ name: 'pA', base_url: up.baseUrl, api_key_env: 'K_A', priority: 1, models: [{ id: 'shared', price_in: 1, price_out: 2 }] }],
    });
    const { app, db } = ctx;
    assert.ok(app.ok, app.error);
    const hit = (raw, over = {}) =>
      (raw ? app.asKey(raw) : (p, i) => app.json(p, i))('/v1/chat/completions', { method: 'POST', body: CHAT(), ...over });

    // 401 — key unknown / header aneh tanpa prefiks 'Bearer ' (PLAN §10 pitfall 6)
    const rUnknown = await hit('sk-' + 'z'.repeat(43));
    assert.equal(rUnknown.status, 401, 'key tidak dikenal -> 401');
    assert.match(String(codeOf(rUnknown.body)), /invalid_key/);
    const noHdr = await app.json('/v1/chat/completions', {
      method: 'POST',
      // FIX(orchestrator, TEST_CHANGES.md#4): app.json TIDAK stringify body (beda dgn asKey) —
      // objek mentah jadi "[object Object]" -> express 400 parse-error SEBELUM auth, salah sasaran.
      body: JSON.stringify(CHAT()),
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(noHdr.status, 401, 'tanpa Authorization -> 401');
    const rawHdr = await app.json('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify(CHAT()),
      headers: { Authorization: ctx.key.raw.replace('Bearer ',''), 'content-type': 'application/json' }, // tanpa prefiks Bearer
    });
    assert.equal(rawHdr.status, 401, "Authorization tanpa prefiks 'Bearer ' harus 401, jangan di-parse longgar");
    assert.equal(up.requests.length, 0, 'request gagal auth TIDAK diteruskan ke upstream');

    // 403 — disabled & expired (KEPUTUSAN A: 403 forbidden, bukan 401)
    const off = seedKey(db, { name: 'off', status: 'disabled' });
    const rOff = await hit(off.raw);
    assert.equal(rOff.status, 403, 'key disabled -> 403 (KEPUTUSAN A)');
    assert.match(String(codeOf(rOff.body)), /forbidden/);
    const exp = seedKey(db, { name: 'exp', expires_at: Math.floor(Date.now() / 1000) - 10 });
    const rExp = await hit(exp.raw);
    assert.equal(rExp.status, 403, 'key expired -> 403 (KEPUTUSAN A)');
    assert.match(String(codeOf(rExp.body)), /forbidden/);

    // 402 — saldo habis & saldo tipis (KEPUTUSAN B: minRemain = max(0.01, 10*0.01=0.1); 0.05 < 0.1)
    const broke = seedKey(db, { name: 'broke', remain_usd: 0 });
    const rBroke = await hit(broke.raw);
    assert.equal(rBroke.status, 402, 'saldo 0 -> 402');
    assert.match(String(codeOf(rBroke.body)), /insufficient_quota/);
    const thin = seedKey(db, { name: 'thin', quota_usd: 10, remain_usd: 0.05 });
    const rThin = await hit(thin.raw);
    assert.equal(rThin.status, 402, 'saldo tipis < minRemain (KEPUTUSAN B) -> 402');
    assert.equal(up.requests.length, 0, 'semua jalur reject auth/quota tidak menyentuh upstream');

    // ADVERSARIAL: key sah tapi model tidak ada di katalog -> 404 unknown_model & TANPA usage row
    const r404 = await hit(ctx.key.raw, { body: { model: 'tidak-ada-di-katalog', messages: MSGS } });
    assert.equal(r404.status, 404, 'model tidak dikenal -> 404');
    assert.match(String(codeOf(r404.body)), /unknown_model/);
    assert.equal(usageRows(db).length, 0, 'request yang tidak pernah sampai upstream TIDAK boleh menulis usage');
    assert.equal(up.requests.length, 0);
    await ctx.close();
    await up.close();
  });

  test('#19 v1/usage/me — percent, last_7d agregat, konsisten dgn saldo DB', async () => {
    const ctx = await bootV1();
    const { app, key, db } = ctx;
    assert.ok(app.ok, app.error);
    const now = Math.floor(Date.now() / 1000);
    seedUsage(db, { user_key_id: key.id, model: MODEL, provider: 'pA', cost_usd: 0.1, cost_idr: 1600, created_at: now });
    db.prepare('UPDATE api_keys SET remain_usd = remain_usd - ? WHERE id = ?').run(0.1, key.id);
    const r = await app.asKey(key.raw)('/v1/usage/me');
    assert.equal(r.status, 200);
    assert.ok(Math.abs((r.body?.used_usd ?? -1) - 0.1) < 1e-9, `used_usd=0.1, dapat ${r.body?.used_usd}`);
    assert.ok(Math.abs((r.body?.remain_usd ?? -1) - 9.9) < 1e-9);
    assert.ok(Math.abs((r.body?.percent ?? -1) - 1) < 1e-6, 'percent = used/quota*100 = 1');
    assert.equal(r.body?.total_requests, 1);
    assert.ok(Array.isArray(r.body?.last_7d), 'last_7d array');
    const sumReq = (r.body.last_7d ?? []).reduce((a, d) => a + (d.requests ?? 0), 0);
    assert.equal(sumReq, 1, 'agregat harian harus konsisten dgn total');
    for (const d of r.body.last_7d) assert.match(String(d.day), /^\d{4}-\d{2}-\d{2}$/, 'day format UTC YYYY-MM-DD (PLAN §10 pitfall 11)');
    await ctx.close();
  });
});
