/**
 * tests/platform-key.test.js — MODEL SATU KEY PLATFORM (kind='platform') untuk azezmen.
 * FRAMEWORK v2 §2. Menguji:
 *   - migrasi idempoten (dua kali jalan) + kind='platform' diterima
 *   - POST /admin/keys kind/scope (default lama TETAP external)
 *   - kind tak dikenal -> 400
 *   - GET /admin/key/platform (tanpa raw) + POST /admin/key/platform/rotate (atomik + audit)
 *   - mode budget env PLATFORM_BUDGET_SHARED
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { tempDb, seedKey, seedUsage, bootApp, closeAll, get, all, TEST_ADMIN_KEY, TEST_HMAC_SECRET } from './helpers.js';
import { migrate } from '../src/db.js';
import { ensurePlatformSchema, createPlatformKey, activePlatformKey, PLATFORM_KIND } from '../src/platform.js';
import { verifyKey } from '../src/keys.js';
import { recordUsage } from '../src/usage.js';

afterEach(async () => { await closeAll(); });

function deps(db, extra = {}) {
  return {
    db,
    config: { hmacSecret: TEST_HMAC_SECRET, adminKey: TEST_ADMIN_KEY, minRemainUsd: 0.01, identityHeader: 'x-identity-token', ...(extra.config || {}) },
    providers: { list: [], catalog: new Map() },
    health: { getModels: () => [] },
    ...extra,
  };
}
const adminH = { 'x-admin-key': TEST_ADMIN_KEY };

const kindOf = (db, id) => get(db, 'SELECT kind, scope, status FROM api_keys WHERE id = ?', id);

describe('T14 SATU KEY PLATFORM', () => {
  test('migrasi idempoten: ensurePlatformSchema dua kali jalan aman + kind=platform diterima, data lama utuh', () => {
    const { db } = tempDb(); // schema v1 (tanpa kolom kind/scope)
    const legacy = seedKey(db, { name: 'legacy-ext' });
    const usageId = seedUsage(db, { user_key_id: legacy.id, request_id: 'legacy-usage' });

    // Dua kali: aman & idempoten (ALTER kolom + CREATE tabel IF NOT EXISTS).
    assert.doesNotThrow(() => ensurePlatformSchema(db), 'migrasi platform pertama');
    assert.doesNotThrow(() => ensurePlatformSchema(db), 'migrasi platform kedua (idempoten)');
    assert.doesNotThrow(() => migrate(db), 'migrate() dasar tetap aman');

    // kolom kind/scope ada
    assert.equal(all(db, "SELECT name FROM pragma_table_info('api_keys') WHERE name IN ('kind','scope')").length, 2);
    // tabel pointer platform ada
    assert.ok(get(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='platform_key_state'"), 'platform_key_state harus dibuat');

    // data lama UTUH
    assert.equal(kindOf(db, legacy.id).kind, 'external', 'key lama tetap external (default lama)');
    assert.equal(get(db, 'SELECT id FROM usage WHERE id = ?', usageId).id, usageId, 'riwayat usage lama utuh');

    // kind='platform' benar-benar bisa ditulis (schema permisif)
    assert.doesNotThrow(() => {
      db.prepare("INSERT INTO api_keys(name,key_hash,key_preview,quota_usd,remain_usd,models,status,kind,scope) VALUES('p','h-platform','sk-p','1','1','*','active','platform','platform')").run();
    });
    // account_keys menerima kind='platform'
    db.exec("INSERT INTO accounts(issuer,external_subject) VALUES('iss','sub')");
    const accId = get(db, 'SELECT id FROM accounts LIMIT 1').id;
    assert.doesNotThrow(() => db.prepare("INSERT INTO account_keys(account_id,api_key_id,kind,scope) VALUES(?,?, 'platform','platform')").run(accId, get(db, "SELECT id FROM api_keys WHERE kind='platform'").id));
  });

  test('migrasi DB ber-CHECK lama (user|external) -> dibangun ulang untuk izinkan platform, data utuh, idempoten', () => {
    const { db } = tempDb();
    // Simulasi DB lama: api_keys + account_keys DENGAN CHECK ketat (Sebelum platform).
    db.exec('DROP TABLE api_keys');
    db.exec(`CREATE TABLE api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
      key_preview TEXT NOT NULL, quota_usd REAL NOT NULL DEFAULT 10.0, remain_usd REAL NOT NULL DEFAULT 10.0,
      models TEXT NOT NULL DEFAULT '*', status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL DEFAULT (unixepoch()), expires_at INTEGER,
      kind TEXT NOT NULL DEFAULT 'external' CHECK(kind IN ('user','external')),
      scope TEXT NOT NULL DEFAULT 'external')`);
    const raw = 'sk-legacy-check-key';
    db.prepare("INSERT INTO api_keys(name,key_hash,key_preview,quota_usd,remain_usd,models,status,kind,scope) VALUES('legacy','h-legacy','sk-l','3','3','*','active','external','external')").run();
    const legacyId = get(db, "SELECT id FROM api_keys WHERE name='legacy'").id;
    // usage menunjuk key lama (FK reference)
    seedUsage(db, { user_key_id: legacyId, request_id: 'legacy-check-usage' });

    assert.doesNotThrow(() => ensurePlatformSchema(db), 'rebuild dari CHECK lama');
    assert.doesNotThrow(() => ensurePlatformSchema(db), 'rebuild idempoten (kedua kali)');

    const keySql = get(db, "SELECT sql FROM sqlite_master WHERE type='table' AND name='api_keys'").sql;
    assert.match(keySql, /'platform'/i, 'CHECK api_keys sekarang mengizinkan platform');
    const akSql = get(db, "SELECT sql FROM sqlite_master WHERE type='table' AND name='account_keys'").sql;
    assert.match(akSql, /'platform'/i, 'CHECK account_keys sekarang mengizinkan platform');

    // data lama utuh setelah rebuild
    assert.equal(get(db, 'SELECT remain_usd FROM api_keys WHERE id=?', legacyId).remain_usd, 3, 'baris lama tersalin utuh');
    assert.equal(get(db, 'SELECT id FROM usage WHERE request_id=?', 'legacy-check-usage').id > 0, true, 'usage FK tetap valid');
    assert.equal(all(db, "SELECT COUNT(*) n FROM api_keys")[0].n, 1, 'tepat 1 baris (tidak ada phantom)');

    // platform boleh, kind asing tetap ditolak CHECK
    assert.doesNotThrow(() => db.prepare("INSERT INTO api_keys(name,key_hash,key_preview,quota_usd,remain_usd,models,status,kind,scope) VALUES('p2','h2','sk-p2','1','1','*','active','platform','platform')").run());
    assert.throws(() => db.prepare("INSERT INTO api_keys(name,key_hash,key_preview,quota_usd,remain_usd,models,status,kind,scope) VALUES('b','h3','sk-b','1','1','*','active','bogus','x')").run(), /CHECK/i);
    void raw;
  });

  test('POST /admin/keys kind=platform -> row kind=platform + raw sekali; default lama tetap external', async () => {
    const { db } = tempDb();
    const app = await bootApp(deps(db));
    assert.equal(app.ok, true, app.error);

    const def = await app.admin('/admin/keys', { method: 'POST', body: { name: 'biasa' } });
    assert.equal(def.status, 200, JSON.stringify(def.body));
    assert.equal(def.body.kind, 'external', 'default lama TIDAK berubah (kind=external)');
    assert.equal(def.body.scope, 'external');
    assert.equal(kindOf(db, def.body.id).kind, 'external');

    const plat = await app.admin('/admin/keys', { method: 'POST', body: { name: 'azezmen-platform', kind: 'platform', quota_usd: 25 } });
    assert.equal(plat.status, 200, JSON.stringify(plat.body));
    assert.equal(plat.body.kind, 'platform');
    assert.equal(plat.body.scope, 'platform', 'scope default ikut kind');
    assert.match(plat.body.key, /^sk-[A-Za-z0-9_-]{43}$/, 'raw key hanya di respons create');
    assert.equal(kindOf(db, plat.body.id).kind, 'platform');
    // raw HANYA di respons create: DB cuma hash+preview
    assert.ok(!JSON.stringify(all(db, 'SELECT * FROM api_keys')).includes(plat.body.key), 'raw tidak boleh tersimpan di DB');
    // key platform bisa dipakai (verify)
    const v = await verifyKey(db, { secret: TEST_HMAC_SECRET, raw: plat.body.key });
    assert.equal(v.valid, true);
    assert.equal(v.key.id, plat.body.id);
  });

  test('POST /admin/keys kind tak dikenal -> 400 dan TIDAK menulis DB', async () => {
    const { db } = tempDb();
    const app = await bootApp(deps(db));
    const bad = await app.admin('/admin/keys', { method: 'POST', body: { name: 'x', kind: 'superadmin' } });
    assert.equal(bad.status, 400, JSON.stringify(bad.body));
    assert.equal(bad.body.error.code, 'bad_request');
    assert.equal(all(db, 'SELECT * FROM api_keys').length, 0, 'request invalid tidak boleh menulis DB');
  });

  test('GET /admin/key/platform -> metadata TANPA raw; ada/tidak ada key', async () => {
    const { db } = tempDb();
    const app = await bootApp(deps(db));

    const empty = await app.admin('/admin/key/platform');
    assert.equal(empty.status, 200);
    assert.equal(empty.body.exists, false);
    assert.equal(empty.body.key, null);
    assert.equal(empty.body.budget_shared, true, 'default env = shared');

    const created = await app.admin('/admin/keys', { method: 'POST', body: { name: 'plat', kind: 'platform' } });
    const view = await app.admin('/admin/key/platform');
    assert.equal(view.status, 200);
    assert.equal(view.body.exists, true);
    assert.equal(view.body.key.id, created.body.id);
    assert.equal(view.body.key.kind, 'platform');
    assert.equal(view.body.key.scope, 'platform');
    assert.equal(view.body.key.key_preview, created.body.key_preview);
    assert.ok(!('key' in view.body.key) && !('raw' in view.body.key), 'metadata tidak boleh punya field raw/key');
    assert.ok(!JSON.stringify(view.body).includes(created.body.key), 'raw key tidak boleh muncul di GET');
  });

  test('ROTASI atomik: key lama disabled + usage utuh, pointer berpindah, audit tercatat tanpa raw', async () => {
    const { db } = tempDb();
    const app = await bootApp(deps(db));
    const first = await app.admin('/admin/keys', { method: 'POST', body: { name: 'plat', kind: 'platform', quota_usd: 50 } });
    // beri jejak usage pada key lama agar terbukti utuh
    seedUsage(db, { user_key_id: first.body.id, request_id: 'plat-usage-1' });

    const rot = await app.admin('/admin/key/platform/rotate', { method: 'POST', body: { name: 'plat' } });
    assert.equal(rot.status, 200, JSON.stringify(rot.body));
    assert.equal(rot.body.ok, true);
    assert.equal(rot.body.old_id, first.body.id, 'rotasi menunjuk key lama');
    assert.notEqual(rot.body.id, first.body.id);
    assert.notEqual(rot.body.key, first.body.key, 'raw key baru harus berbeda');
    assert.equal(rot.body.kind, 'platform');

    // atomik: tepat SATU key platform aktif, yang lama disabled
    assert.equal(all(db, "SELECT id FROM api_keys WHERE kind='platform' AND status='active'").length, 1);
    assert.equal(kindOf(db, first.body.id).status, 'disabled', 'key lama dinonaktifkan');
    assert.equal(kindOf(db, rot.body.id).status, 'active');
    // saldo diteruskan (budget bersama tidak ter-reset)
    assert.equal(kindOf(db, rot.body.id).scope, 'platform');

    // key lama tidak valid lagi (403 forbidden), key baru valid
    const oldV = await verifyKey(db, { secret: TEST_HMAC_SECRET, raw: first.body.key });
    assert.equal(oldV.valid, false);
    assert.equal(oldV.http, 403, 'key lama disabled -> 403');
    const newV = await verifyKey(db, { secret: TEST_HMAC_SECRET, raw: rot.body.key });
    assert.equal(newV.valid, true);

    // usage lama utuh (tidak dihapus rotasi)
    assert.equal(get(db, 'SELECT id FROM usage WHERE request_id = ?', 'plat-usage-1').id > 0, true);

    // pointer platform_key_state + lineage
    const state = get(db, 'SELECT api_key_id, rotated_from FROM platform_key_state WHERE id=1');
    assert.equal(state.api_key_id, rot.body.id);
    assert.equal(state.rotated_from, first.body.id);

    // audit: create + rotate tercatat, detail punya old id, dan TIDAK menyimpan raw key
    const audit = await app.admin('/admin/audit?limit=50');
    assert.equal(audit.status, 200);
    const rotateEntries = audit.body.audit.filter((e) => e.action === 'platform_key_rotate');
    assert.equal(rotateEntries.length, 1, 'harus ada tepat 1 audit rotasi');
    assert.equal(rotateEntries[0].detail.rotated_from, first.body.id);
    assert.ok(rotateEntries[0].actor, 'audit menyimpan pelaku');
    assert.ok(!JSON.stringify(audit.body).includes(first.body.key), 'audit tidak boleh menyimpan raw key lama');
    assert.ok(!JSON.stringify(audit.body).includes(rot.body.key), 'audit tidak boleh menyimpan raw key baru');
    const createEntries = audit.body.audit.filter((e) => e.action === 'key_create' && e.detail.kind === 'platform');
    assert.ok(createEntries.length >= 1, 'pembuatan key platform tercatat audit');
  });

  test('ROTASI saat belum ada key platform -> membuat baru (old_id null), tetap atomik', async () => {
    const { db } = tempDb();
    const app = await bootApp(deps(db));
    const rot = await app.admin('/admin/key/platform/rotate', { method: 'POST', body: { name: 'plat-baru', quota_usd: 7 } });
    assert.equal(rot.status, 200, JSON.stringify(rot.body));
    assert.equal(rot.body.old_id, null);
    assert.equal(rot.body.kind, 'platform');
    assert.equal(kindOf(db, rot.body.id).status, 'active');
    assert.equal(all(db, "SELECT id FROM api_keys WHERE kind='platform' AND status='active'").length, 1);
    const state = get(db, 'SELECT api_key_id, rotated_from FROM platform_key_state WHERE id=1');
    assert.equal(state.api_key_id, rot.body.id);
    assert.equal(state.rotated_from, null);
  });

  test('mode budget env PLATFORM_BUDGET_SHARED: false -> saldo tidak dipotong; true -> dipotong', async () => {
    const { db } = tempDb();
    ensurePlatformSchema(db);
    const plat = await createPlatformKey(db, { secret: TEST_HMAC_SECRET, name: 'plat', quota_usd: 5 });
    const external = seedKey(db, { name: 'ext', quota_usd: 5, remain_usd: 5 });

    const run = (keyId, cfg, reqId) =>
      recordUsage(db, {
        user_key_id: keyId,
        request_id: reqId,
        model: 'm',
        provider: 'p',
        prompt_tokens: 10,
        completion_tokens: 10,
        total_tokens: 20,
        cost_usd: 0.5,
        debit: 0.5,
        config: cfg,
      });

    // PLATFORM_BUDGET_SHARED=false -> key platform TIDAK memotong saldo, usage tetap dicatat
    const off = await run(plat.id, { platformBudgetShared: false }, 'plug-off');
    assert.equal(off.debited, false, 'mode false: tidak debit');
    assert.equal(Number(get(db, 'SELECT remain_usd FROM api_keys WHERE id=?', plat.id).remain_usd), 5, 'saldo platform utuh');
    assert.ok(get(db, 'SELECT id FROM usage WHERE request_id=?', 'plug-off').id > 0, 'usage tetap tertulis');

    // true (default) -> dipotong normal
    const on = await run(plat.id, { platformBudgetShared: true }, 'plug-on');
    assert.equal(on.debited, true, 'mode true: debit');
    assert.ok(Number(get(db, 'SELECT remain_usd FROM api_keys WHERE id=?', plat.id).remain_usd) < 5, 'saldo platform berkurang');

    // key NON-platform TIDAK terpengaruh mode (tetap debit walau shared=false)
    const ext = await run(external.id, { platformBudgetShared: false }, 'plug-ext');
    assert.equal(ext.debited, true, 'key external tetap didebit (mode hanya untuk platform)');
    assert.ok(Number(get(db, 'SELECT remain_usd FROM api_keys WHERE id=?', external.id).remain_usd) < 5);

    // default dari process.env (tanpa config): tanpa env -> shared (true)
    const prev = process.env.PLATFORM_BUDGET_SHARED;
    try {
      delete process.env.PLATFORM_BUDGET_SHARED;
      const dflt = await recordUsage(db, { user_key_id: plat.id, request_id: 'plug-env-default', model: 'm', provider: 'p', cost_usd: 0.1, debit: 0.1 });
      assert.equal(dflt.debited, true, 'tanpa env -> default shared=true (debit)');
      process.env.PLATFORM_BUDGET_SHARED = 'false';
      const envOff = await recordUsage(db, { user_key_id: plat.id, request_id: 'plug-env-false', model: 'm', provider: 'p', cost_usd: 0.1, debit: 0.1 });
      assert.equal(envOff.debited, false, 'env false -> tidak debit');
    } finally {
      if (prev === undefined) delete process.env.PLATFORM_BUDGET_SHARED; else process.env.PLATFORM_BUDGET_SHARED = prev;
    }
  });
});