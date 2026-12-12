/**
 * tests/admin.test.js — Test Matrix #20–#22 (PLAN §9, fase T6 — routes admin)
 * Kontrak (lihat header tests/helpers.js + PLAN §4):
 *   [ADMIN] = header x-admin-key == config.adminKey (timingSafeEqual, KEPUTUSAN J: panjang
 *   berbeda -> 403 tanpa throw). Salah/kosong -> 403 forbidden utk SEMUA /admin/*.
 *   POST /admin/keys          -> {id, name, key_preview, key} — full key HANYA di respons ini
 *   GET  /admin/keys          -> {keys:[{id,name,key_preview,...}]} — tanpa full key
 *   POST /admin/keys/bulk     -> {keys:[{name,quota_usd,key?}]} ATAU {prefix,count,quota_usd}
 *                                -> {created:[{name,key_preview,key,id?}], failed:[{name,error}]}
 *   DELETE /admin/keys/:id    -> soft delete: status='disabled', usage history UTUH
 *   GET  /admin/status        -> {providers:[{name,base_url,alive,latency_ms,last_check_at,model_count,models}],
 *                                 total_models, db:{usage_rows,keys}, rate:{usd_idr,updated_at}}
 *   GET  /admin/usage         -> {totals:{requests,cost_usd,cost_idr,tokens}, by_model, daily, top_keys}
 *   POST /admin/providers/reload -> baca ulang config.providersFile tanpa restart -> {ok, providers, removed}
 *   POST /admin/rates {usd_idr}  -> {ok:true, usd_idr} — DB rates (id=1) ikut berubah
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import {
  tempDb,
  seedKey,
  seedPricing,
  seedRate,
  seedUsage,
  writeProvidersFile,
  mockEnv,
  bootApp,
  all,
  get,
  TEST_HMAC_SECRET,
  TEST_ADMIN_KEY,
} from './helpers.js';

const BASE64URL_RE = /^sk-[A-Za-z0-9_-]{43}$/;

/** Boot app utk jalur admin: 1 provider 'pA' + cache health fake + key seed opsional. */
async function bootAdmin({ entries, models, configExt, withKey = false } = {}) {
  const { db } = tempDb();
  seedRate(db, 16000);
  const pf = writeProvidersFile(
    entries ?? [
      {
        name: 'pA',
        api_key_env: 'K_A',
        priority: 1,
        models: [
          { id: 'm1', price_in: 1, price_out: 2 },
          { id: 'm2', price_in: 1, price_out: 2 },
        ],
      },
    ],
  );
  const env = mockEnv(pf.entries);
  const providers = await import('../src/providers.js').then((m) => m.loadProviders({ file: pf.file, env }));
  for (const p of pf.entries)
    for (const mdl of p.models) seedPricing(db, { provider: p.name, model: mdl.id, price_in: mdl.price_in, price_out: mdl.price_out });
  const cache =
    models ??
    pf.entries.filter((p) => p.enabled !== false).flatMap((p) => p.models.map((mdl) => ({
      id: mdl.id, provider: p.name, alive: true, status: 'alive', latency_ms: 10, last_check_at: Math.floor(Date.now() / 1000),
    })));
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
    ...configExt,
  };
  const app = await bootApp({ db, config, providers, health, adminKey: TEST_ADMIN_KEY });
  const key = withKey ? seedKey(db, { name: 'admin-test-key' }) : null;
  return {
    db, app, key, config, providers, file: pf.file, cache,
    close: async () => { if (app.ok) await app.close(); },
  };
}

const codeOf = (body) => body?.error?.code ?? body?.error?.type ?? body?.error;

describe('T6 admin routes', () => {
  test('#20 admin/keys auth — x-admin-key salah/kosong -> 403 di semua endpoint', async () => {
    const ctx = await bootAdmin();
    const { app } = ctx;
    assert.ok(app.ok, app.error);
    for (const path of ['/admin/status', '/admin/keys', '/admin/usage']) {
      const wrong = await app.json(path, { headers: { 'x-admin-key': 'wrong-admin-key-value-not-32-chars!!' } });
      assert.equal(wrong.status, 403, `GET ${path} dgn admin key salah -> 403`);
      assert.match(String(codeOf(wrong.body)), /forbidden/);
      const none = await app.json(path);
      assert.equal(none.status, 403, `GET ${path} tanpa x-admin-key -> 403`);
    }
    // POST body juga dijaga (bukan hanya GET)
    const badPost = await fetch(app.baseUrl + '/admin/keys', {
      method: 'POST',
      headers: { 'x-admin-key': 'nope', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x' }),
    });
    assert.equal(badPost.status, 403, 'create key dgn admin key salah -> 403');
    assert.equal(all(ctx.db, 'SELECT * FROM api_keys').length, 0, 'request 403 tidak boleh menulis DB');
    await ctx.close();
  });

  test('#20 admin/keys CRUD — create full key sekali tampil; list hanya preview; DELETE soft', async () => {
    const ctx = await bootAdmin();
    const { app, db } = ctx;
    assert.ok(app.ok, app.error);

    // CREATE single
    const c = await app.admin('/admin/keys', { method: 'POST', body: { name: 'user-1', quota_usd: 5 } });
    assert.equal(c.status, 200, `create key harus 200, dapat ${c.status} ${JSON.stringify(c.body)}`);
    assert.match(String(c.body?.key), BASE64URL_RE, 'respons create memuat full key SEKALI');
    assert.ok(c.body?.id, '{id,...}');
    assert.equal(c.body.key_preview, String(c.body.key).slice(0, 6) + '…' + String(c.body.key).slice(-4));
    const row = get(db, 'SELECT * FROM api_keys WHERE id = ?', c.body.id);
    assert.ok(row, 'baris DB ada');
    assert.equal(row.quota_usd, 5);
    assert.ok(!JSON.stringify(row).includes(c.body.key), 'DB hanya hash+preview (raw tidak tersimpan)');

    // LIST: hanya preview — full key TIDAK boleh muncul lagi
    const l = await app.admin('/admin/keys');
    assert.equal(l.status, 200);
    const listed = (l.body?.keys ?? []).find((k) => k.id === c.body.id);
    assert.ok(listed, 'key ada di list');
    assert.equal(listed.key_preview, c.body.key_preview);
    assert.ok(!JSON.stringify(l.body).includes(c.body.key), 'full key tidak pernah tampil lagi di list');

    // DELETE -> soft: status='disabled', usage history UTUH
    seedUsage(db, { user_key_id: c.body.id, model: 'm1', provider: 'pA', cost_usd: 0.5, cost_idr: 8000 });
    const before = all(db, 'SELECT * FROM usage WHERE user_key_id = ?', c.body.id).length;
    const d = await app.admin(`/admin/keys/${c.body.id}`, { method: 'DELETE' });
    assert.ok(d.status === 200 || d.status === 204, `delete harus 200/204, dapat ${d.status}`);
    assert.equal(get(db, 'SELECT status FROM api_keys WHERE id = ?', c.body.id).status, 'disabled', 'soft delete (PLAN §4)');
    assert.equal(all(db, 'SELECT * FROM usage WHERE user_key_id = ?', c.body.id).length, before, 'usage history tidak dihapus');

    // key yang baru dibuat masih bisa dipakai auth sampai disabled? (setelah delete -> 401/403 lntas /v1)
    await ctx.close();
  });

  test('#20 admin/keys bulk — generate count=100 <2s semua unik; paste key duplikat -> failed benar', async () => {
    const ctx = await bootAdmin();
    const { app, db } = ctx;
    assert.ok(app.ok, app.error);

    // (a) generate N
    const t0 = Date.now();
    const g = await app.admin('/admin/keys/bulk', { method: 'POST', body: { prefix: 'team-a', count: 100, quota_usd: 5 } });
    const dt = Date.now() - t0;
    assert.equal(g.status, 200, `bulk generate harus 200, dapat ${g.status} ${JSON.stringify(g.body)}`);
    assert.equal(g.body?.created?.length, 100, 'created = 100');
    assert.equal(g.body?.failed?.length ?? 0, 0, 'tidak ada yang gagal');
    const raws = new Set((g.body.created ?? []).map((k) => k.key));
    assert.equal(raws.size, 100, 'semua full key unik');
    for (const k of g.body.created.slice(0, 5)) assert.match(String(k.key), BASE64URL_RE);
    assert.ok(dt < 2000, `bulk 100 key harus <2s (target PLAN §1 <1s), makan ${dt}ms`);
    assert.equal(all(db, "SELECT * FROM api_keys WHERE name LIKE 'team-a%'").length, 100, '100 baris DB');

    // (b) paste list: 1 baru + 1 duplikat (raw key sudah terdaftar) -> failed benar
    const existing = seedKey(db, { name: 'sudah-ada' });
    const fresh = 'sk-' + 'A'.repeat(20) + 'B'.repeat(23); // 43 char base64url, belum terdaftar
    const p = await app.admin('/admin/keys/bulk', {
      method: 'POST',
      body: {
        keys: [
          { name: 'paste-ok', key: fresh, quota_usd: 2 },
          { name: 'paste-dupe', key: existing.raw },
        ],
      },
    });
    assert.equal(p.status, 200);
    assert.equal(p.body?.created?.length, 1, '1 key baru -> created');
    assert.equal(p.body?.created?.[0]?.name, 'paste-ok');
    assert.equal(p.body?.failed?.length, 1, '1 key duplikat -> failed');
    assert.equal(p.body?.failed?.[0]?.name, 'paste-dupe');
    assert.match(String(p.body?.failed?.[0]?.error), /exist|dup/i, 'pesan failed menyebut duplikat');
    assert.ok(get(db, 'SELECT * FROM api_keys WHERE name = ?', 'paste-ok'), 'paste created masuk DB');
    await ctx.close();
  });

  test('#20 admin/status — shape PLAN §4 (providers, total_models, db, rate)', async () => {
    // FIX(orchestrator, TEST_CHANGES.md#5): assertion `db.keys === 2` butuh 2 baris api_keys,
    // tapi bootAdmin() default TIDAK seed key (withKey=false) -> hanya seedKey('s1') = 1 baris.
    // Niat test jelas (expect 2): aktifkan withKey sesuai intent, assertion dipertahankan.
    const ctx = await bootAdmin({ withKey: true });
    const { app, db } = ctx;
    assert.ok(app.ok, app.error);
    seedKey(db, { name: 's1' });
    seedUsage(db, { user_key_id: 1, model: 'm1', provider: 'pA' });
    const r = await app.admin('/admin/status');
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.body?.providers), 'providers array');
    const pA = (r.body.providers ?? []).find((p) => p.name === 'pA');
    assert.ok(pA, 'pA muncul di status');
    for (const f of ['base_url', 'alive', 'latency_ms', 'last_check_at', 'model_count', 'models'])
      assert.ok(f in pA, `providers[].${f} wajib ada (PLAN §4)`);
    assert.equal(pA.model_count, (pA.models ?? []).length);
    assert.ok((r.body.total_models ?? 0) >= 2, 'total_models dari katalog');
    assert.equal(r.body?.db?.keys, 2, 'db.keys = jumlah baris api_keys');
    assert.equal(r.body?.db?.usage_rows, 1, 'db.usage_rows = jumlah baris usage');
    assert.equal(r.body?.rate?.usd_idr, 16000, 'rate dari tabel rates id=1');
    await ctx.close();
  });

  test('#21 admin/usage — totals, by_model, daily, top_keys', async () => {
    const ctx = await bootAdmin();
    const { app, db } = ctx;
    assert.ok(app.ok, app.error);
    const k1 = seedKey(db, { name: 'pemakai-besar' });
    const k2 = seedKey(db, { name: 'pemakai-kecil' });
    const now = Math.floor(Date.now() / 1000);
    const day = new Date(now * 1000).toISOString().slice(0, 10);
    seedUsage(db, { user_key_id: k1.id, model: 'm1', provider: 'pA', prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, cost_usd: 0.3, cost_idr: 4800, created_at: now });
    seedUsage(db, { user_key_id: k1.id, model: 'm1', provider: 'pA', prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, cost_usd: 0.2, cost_idr: 3200, created_at: now });
    seedUsage(db, { user_key_id: k2.id, model: 'm2', provider: 'pA', prompt_tokens: 20, completion_tokens: 10, total_tokens: 30, cost_usd: 0.05, cost_idr: 800, created_at: now });
    const r = await app.admin('/admin/usage');
    assert.equal(r.status, 200);
    assert.equal(r.body?.totals?.requests, 3, 'totals.requests = jumlah usage row');
    assert.ok(Math.abs((r.body?.totals?.cost_usd ?? -1) - 0.55) < 1e-9, `totals.cost_usd 0.55, dapat ${r.body?.totals?.cost_usd}`);
    assert.ok(Math.abs((r.body?.totals?.cost_idr ?? -1) - 8800) < 1e-6, 'totals.cost_idr');
    assert.equal(r.body?.totals?.tokens, 330, 'totals.tokens = sum total_tokens');
    const byM1 = (r.body?.by_model ?? []).find((x) => x.model === 'm1');
    assert.ok(byM1, 'by_model memuat m1');
    assert.equal(byM1.requests, 2);
    assert.ok((r.body?.by_model ?? []).find((x) => x.model === 'm2')?.requests === 1);
    const dailyToday = (r.body?.daily ?? []).find((d) => d.day === day);
    assert.ok(dailyToday, `daily memuat hari UTC ${day} (format YYYY-MM-DD, pitfall 11)`);
    assert.equal(dailyToday.requests, 3);
    const top = r.body?.top_keys ?? [];
    assert.ok(top.length >= 2, 'top_keys terisi');
    assert.equal(top[0]?.name ?? get(db, 'SELECT name FROM api_keys WHERE id = ?', top[0]?.id).name, 'pemakai-besar', 'top_keys urut cost desc');
    assert.ok(JSON.stringify(r.body).match(/key_preview|name|id/) && !JSON.stringify(r.body).includes(k1.raw), 'top_keys tanpa raw key');
    await ctx.close();
  });

  test('#22 admin/providers/reload — ubah providers.json -> reload -> katalog baru tanpa restart', async () => {
    const ctx = await bootAdmin();
    const { app } = ctx;
    assert.ok(app.ok, app.error);
    // mutate FILE yang sama (bukan bikin file baru) -> gateway harus baca ulang config.providersFile
    writeFileSync(
      ctx.file,
      JSON.stringify(
        [
          { name: 'pA', base_url: 'http://127.0.0.1:9001', api_key_env: 'K_A', priority: 1, enabled: true, models: [{ id: 'm1', price_in: 1, price_out: 2 }] },
          { name: 'pZ', base_url: 'http://127.0.0.1:9009', api_key_env: 'K_Z', priority: 2, enabled: true, models: [{ id: 'm-new', price_in: 3, price_out: 4 }] },
        ],
        null,
        2,
      ),
    );
    const r = await app.admin('/admin/providers/reload', { method: 'POST', body: {} });
    assert.equal(r.status, 200, `reload harus 200, dapat ${r.status} ${JSON.stringify(r.body)}`);
    assert.equal(r.body?.ok, true);
    const names = (r.body?.providers ?? []).map((p) => p.name ?? p);
    assert.ok(names.includes('pZ'), 'provider baru masuk katalog hasil reload');
    // katalog lama yang hilang dilaporkan (removed) — bentuk longgar: array nama atau kosong sah
    assert.ok(Array.isArray(r.body?.removed ?? []), 'respons memuat removed[]');
    // efek terlihat tanpa restart: /admin/status kini menyebut pZ
    const st = await app.admin('/admin/status');
    assert.ok((st.body?.providers ?? []).some((p) => p.name === 'pZ'), 'status memakai katalog hasil reload (proses sama, tanpa restart)');
    await ctx.close();
  });

  test('#22 admin/rates — POST kurs -> DB rates & /admin/status ikut update', async () => {
    const ctx = await bootAdmin();
    const { app, db } = ctx;
    assert.ok(app.ok, app.error);
    const r = await app.admin('/admin/rates', { method: 'POST', body: { usd_idr: 16200 } });
    assert.equal(r.status, 200);
    assert.equal(r.body?.ok, true);
    assert.equal(r.body?.usd_idr, 16200);
    assert.equal(get(db, 'SELECT usd_idr FROM rates WHERE id = 1').usd_idr, 16200, 'singleton rates id=1 ter-update');
    const st = await app.admin('/admin/status');
    assert.equal(st.body?.rate?.usd_idr, 16200, '/admin/status rate refleksi DB');
    // validasi: kurs non-numerik / <=0 -> 400 bad_request
    const bad = await app.admin('/admin/rates', { method: 'POST', body: { usd_idr: -5 } });
    assert.equal(bad.status, 400, 'usd_idr <= 0 -> 400');
    assert.match(String(codeOf(bad.body)), /bad_request/);
    await ctx.close();
  });
});
