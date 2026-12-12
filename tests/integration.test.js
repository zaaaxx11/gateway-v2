/**
 * tests/integration.test.js — Test Matrix #23 (PLAN §9, fase T7 — e2e flow)
 * Alur penuh lewat HTTP, tanpa menyentuh DB langsung untuk jalur production:
 *   POST /admin/keys (buat key) -> 3x POST /v1/chat/completions campur
 *   (non-stream + stream sse_usage + stream tanpa usage) ->
 *   jumlah usage row = 3 = jumlah request; total debit = sum(cost_usd);
 *   remain_usd berkurang TEPAT; /v1/usage/me & /admin/usage konsisten.
 * Kontrak & keputusan: lihat header tests/helpers.js. Helper boot/collect diimpor dari
 * v1.test.js (satu-satunya pengulangan yang diizinkan: fixtures, bukan assertion).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  tempDb,
  seedRate,
  seedPricing,
  writeProvidersFile,
  mockEnv,
  bootApp,
  mockUpstream,
  readSse,
  all,
  get,
  DAY,
  TEST_HMAC_SECRET,
  TEST_ADMIN_KEY,
} from './helpers.js';

const MSGS = [{ role: 'user', content: 'pertanyaan singkat untuk uji integrasi' }];
const est = (chars) => Math.max(1, Math.round(chars / 3.5)); // KEPUTUSAN G

/** Fixture boot (duplicasi sadar dari v1.test.js: hindari cross-import antar file test
 *  supaya `node --test tests/` tidak menjalankan ulang suite lain di proses ini). */
async function bootFlow({ entries, models }) {
  const { db } = tempDb();
  seedRate(db, 16000);
  const pf = writeProvidersFile(entries);
  const env = mockEnv(pf.entries);
  const providers = await import('../src/providers.js').then((m) => m.loadProviders({ file: pf.file, env }));
  for (const p of pf.entries)
    for (const mdl of p.models) seedPricing(db, { provider: p.name, model: mdl.id, price_in: mdl.price_in, price_out: mdl.price_out });
  const cache = models.map((m) => ({ ...m }));
  const health = {
    getModels: () => cache.map((m) => ({ ...m })),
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
    usdIdr: 16000,
  };
  const app = await bootApp({ db, config, providers, health, adminKey: TEST_ADMIN_KEY });
  return { db, app, close: async () => { if (app.ok) await app.close(); } };
}

/** Baca SSE dengan deadline — lihat catatan di v1.test.js. */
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

describe('T7 e2e flow', () => {
  test('#23 e2e — admin create key -> 3 chat campur -> usage 3 row, debit = sum cost, saldo tepat', async () => {
    // upstream tunggal: bisa ganti behavior antar request (json -> sse_usage -> sse)
    const up = await mockUpstream({ behavior: 'json', prompt_tokens: 120, completion_tokens: 30, chunks: ['Integ', 'ritas', '!'] });
    const ctx = await bootFlow({
      entries: [
        { name: 'pA', base_url: up.baseUrl, api_key_env: 'K_A', priority: 1, models: [{ id: 'shared', price_in: 1, price_out: 2 }] },
      ],
      // SENGAJA tanpa key seed: key harus lahir lewat /admin/keys
      models: [{ id: 'shared', provider: 'pA', alive: true, status: 'alive', latency_ms: 10, last_check_at: 1 }],
    });
    const { app, db } = ctx;
    assert.ok(app.ok, app.error);

    // 1) admin membuat key (quota $5 -> minRemain B = max(0.01, 0.05) = 0.05)
    const c = await app.admin('/admin/keys', { method: 'POST', body: { name: 'e2e-user', quota_usd: 5 } });
    assert.equal(c.status, 200);
    const raw = c.body?.key;
    assert.match(String(raw), /^sk-[A-Za-z0-9_-]{43}$/, 'full key sekali tampil');
    const chat = app.asKey(raw);

    // 2a) non-stream -> usage upstream 120/30 ; cost = 120/1e6*1 + 30/1e6*2 = 0.00018
    up.setBehavior({ behavior: 'json' });
    const r1 = await chat('/v1/chat/completions', { method: 'POST', body: { model: 'shared', messages: MSGS } });
    assert.equal(r1.status, 200, `non-stream e2e: ${r1.status} ${JSON.stringify(r1.body)}`);
    assert.equal(r1.body?.usage?.total_tokens, 150);

    // 2b) stream + include_usage -> upstream 120/30 lagi (angka upstream, bukan estimasi)
    up.setBehavior({ behavior: 'sse_usage' });
    const res2 = await chat('/v1/chat/completions', {
      method: 'POST',
      body: { model: 'shared', stream: true, stream_options: { include_usage: true }, messages: MSGS },
    });
    const s2 = await collectSse(res2);
    assert.equal(s2.done, true, 'stream ke-2 menutup dengan [DONE]');
    assert.equal(s2.text, 'Integritas!');

    // 2c) stream TANPA usage -> estimasi char/3.5: completion round(9/3.5)=3, prompt round(chars/3.5)
    up.setBehavior({ behavior: 'sse' });
    const res3 = await chat('/v1/chat/completions', {
      method: 'POST',
      body: { model: 'shared', stream: true, messages: MSGS },
    });
    const s3 = await collectSse(res3);
    assert.equal(s3.done, true);
    const estPrompt = est(JSON.stringify(MSGS).length);
    const estCompletion = est('Integritas!'.length);

    // 3) jumlah baris = jumlah request
    const rows = all(db, 'SELECT * FROM usage ORDER BY id');
    assert.equal(rows.length, 3, 'tepat 3 usage row utk 3 request (anti double-count, UNIQUE request_id)');
    assert.equal(new Set(rows.map((r) => r.request_id)).size, 3, 'request_id beda semua');
    assert.equal(up.requests.length, 3, 'upstream menerima tepat 3 forward');
    const streamFlags = rows.map((r) => r.stream).sort();
    assert.deepEqual(streamFlags, [0, 1, 1], 'flag stream tercatat benar per request');

    // 4) debit = sum(cost_usd) dan saldo berkurang tepat
    const sumCost = rows.reduce((a, r) => a + r.cost_usd, 0);
    assert.ok(sumCost > 0, 'total cost harus positif');
    // cost row 1 & 2 identik (0.00018); row 3 dari estimasi
    assert.ok(Math.abs(rows[0].cost_usd - 0.00018) < 1e-9, `cost non-stream upstream, dapat ${rows[0].cost_usd}`);
    assert.ok(Math.abs(rows[1].cost_usd - 0.00018) < 1e-9, 'cost stream pakai usage upstream');
    assert.ok(Math.abs(rows[2].cost_usd - (estPrompt / 1e6 * 1 + estCompletion / 1e6 * 2)) < 1e-9, 'cost stream terestimasi');
    const k = get(db, 'SELECT * FROM api_keys WHERE id = ?', c.body.id);
    assert.ok(Math.abs(k.remain_usd - (5 - sumCost)) < 1e-9, `remain = 5 - sum(cost): harapkan ${5 - sumCost}, dapat ${k.remain_usd}`);
    assert.ok(k.remain_usd > 4.999, 'debit kecil, saldo masih hampir penuh');

    // 5) tampilan agregat konsisten dgn DB (user & admin sudut pandang sama)
    const me = await chat('/v1/usage/me');
    assert.equal(me.status, 200);
    assert.equal(me.body?.total_requests, 3, '/v1/usage/me melihat 3 request');
    assert.ok(Math.abs((me.body?.remain_usd ?? -1) - k.remain_usd) < 1e-9, 'remain di /usage/me == DB');
    assert.ok(Math.abs((me.body?.used_usd ?? -1) - sumCost) < 1e-9, 'used == sum cost');
    const au = await app.admin('/admin/usage');
    assert.equal(au.body?.totals?.requests, 3, '/admin/usage totals sama');
    assert.ok(Math.abs((au.body?.totals?.cost_usd ?? -1) - sumCost) < 1e-9);

    // 6) kuota habis -> pre-check 402 (KEPUTUSAN B) dan TIDAK menambah usage row
    db.prepare('UPDATE api_keys SET remain_usd = 0 WHERE id = ?').run(c.body.id);
    const broke = await chat('/v1/chat/completions', { method: 'POST', body: { model: 'shared', messages: MSGS } });
    assert.equal(broke.status, 402, 'saldo 0 -> 402 sebelum forward upstream');
    assert.equal(all(db, 'SELECT * FROM usage').length, 3, 'request ditolak 402 tidak menulis usage');
    assert.equal(up.requests.length, 3, 'request 402 tidak diteruskan ke upstream');

    await ctx.close();
    await up.close();
  });

  test('#23 e2e/robustness — failover di jalur penuh + baris tetap 1 per request', async () => {
    const upBad = await mockUpstream({ behavior: 'error' });
    const upGood = await mockUpstream({ behavior: 'json', prompt_tokens: 40, completion_tokens: 10 });
    const ctx = await bootFlow({
      entries: [
        { name: 'pA', base_url: upBad.baseUrl, api_key_env: 'K_A', priority: 1, models: [{ id: 'shared', price_in: 1, price_out: 2 }] },
        { name: 'pB', base_url: upGood.baseUrl, api_key_env: 'K_B', priority: 2, models: [{ id: 'shared', price_in: 1, price_out: 2 }] },
      ],
      models: [
        { id: 'shared', provider: 'pA', alive: true, status: 'alive', latency_ms: 5, last_check_at: 1 },
        { id: 'shared', provider: 'pB', alive: true, status: 'alive', latency_ms: 5, last_check_at: 1 },
      ],
    });
    assert.ok(ctx.app.ok, ctx.app.error);
    const c = await ctx.app.admin('/admin/keys', { method: 'POST', body: { name: 'failover-user', quota_usd: 2 } });
    const chat = ctx.app.asKey(c.body.key);
    const r = await chat('/v1/chat/completions', { method: 'POST', body: { model: 'shared', messages: MSGS } });
    assert.equal(r.status, 200, 'e2e: failover transparan ke pB');
    const rows = all(ctx.db, 'SELECT * FROM usage');
    assert.equal(rows.length, 1, '1 request (walau 2 upstream dicoba) = 1 usage row');
    assert.equal(rows[0].provider, 'pB', 'usage mencatat provider yang melayani');
    // timestamp dalam rentang test (unixepoch UTC, pitfall 11): tidak boleh tahun 1970 / masa depan jauh
    assert.ok(Math.abs(rows[0].created_at - Math.floor(Date.now() / 1000)) < DAY, 'created_at unixepoch wajar');
    await ctx.close();
    await upBad.close();
    await upGood.close();
  });
});
