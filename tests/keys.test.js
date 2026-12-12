/**
 * tests/keys.test.js — Test Matrix #6–#8 (PLAN §9, fase T2)
 * Kontrak:
 *   generateKey()->{raw,hash,preview} ; hashKey(raw,secret)->hex HMAC('gw2:'+raw)
 *   previewOf(raw)->'sk-xxxx…abcd' (6+…+4)
 *   createKey(db,{secret,name,quota_usd,models?,expires_at?})->{id,key,key_preview,...}
 *   bulkCreate(db,{secret, keys:[{name,quota_usd,key?}]} | {secret,prefix,count,quota_usd})->{created,failed}
 *   verifyKey(db,{secret,raw})->{valid:true,key}|{valid:false,reason,http}
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { generateKey, hashKey, previewOf, createKey, bulkCreate, verifyKey } from '../src/keys.js';
import { tempDb, seedKey, TEST_HMAC_SECRET, testHashKey } from './helpers.js';
import { get, all } from './helpers.js';

const BASE64URL_RE = /^sk-azezmen-[A-Za-z0-9_-]{32}$/;

describe('T2 keys', () => {
  test('#6 keys/generate — format sk-+43 base64url, random, unik', async () => {
    const k = generateKey();
    assert.match(k.raw, BASE64URL_RE, `raw harus sk- + 43 char base64url, dapat "${k.raw}"`);
    assert.equal(k.raw.length, 43);
    const seen = new Set();
    for (let i = 0; i < 200; i++) {
      const g = generateKey();
      assert.match(g.raw, BASE64URL_RE);
      assert.ok(!seen.has(g.raw), 'key harus unik (randomBytes)');
      seen.add(g.raw);
    }
  });

  test('#7 keys/hash — DB hanya hash+preview, verify benar/salah/disabled/expired', async () => {
    const { db } = tempDb();
    const created = await createKey(db, { secret: TEST_HMAC_SECRET, name: 'u1', quota_usd: 5 });
    assert.match(created.key, BASE64URL_RE, 'createKey mengembalikan full key SEKALI');
    const row = get(db, 'SELECT * FROM api_keys WHERE id = ?', created.id);
    assert.ok(row, 'baris key harus ada');
    assert.equal(row.key_hash, testHashKey(created.key), 'key_hash = HMAC-SHA256(secret, "gw2:"+raw) hex');
    assert.equal(row.key_hash, hashKey(created.key, TEST_HMAC_SECRET));
    assert.ok(!JSON.stringify(row).includes(created.key), 'RAW KEY tidak boleh tersimpan di DB (deviasi anti-9router)');
    assert.equal(row.key_preview, created.key.slice(0, 6) + '…' + created.key.slice(-4));
    assert.equal(row.key_preview, previewOf(created.key));
    assert.equal(row.key_preview.length, 11, 'preview = 6 + … + 4');
    // verify: benar
    const okV = await verifyKey(db, { secret: TEST_HMAC_SECRET, raw: created.key });
    assert.equal(okV.valid, true);
    assert.equal(okV.key.id, created.id);
    // verify: salah
    const badV = await verifyKey(db, { secret: TEST_HMAC_SECRET, raw: 'sk-totally-wrong-key-xxxxxxxxxxxxxxxxxxxxxxxx' });
    assert.equal(badV.valid, false);
    assert.equal(badV.http ?? 401, 401, 'key salah -> 401 invalid_key');
    // verify: disabled -> 403 forbidden (KEPUTUSAN A, lihat helpers.js)
    const off = seedKey(db, { status: 'disabled' });
    const offV = await verifyKey(db, { secret: TEST_HMAC_SECRET, raw: off.raw });
    assert.equal(offV.valid, false);
    assert.equal(offV.http ?? 403, 403, 'key disabled -> 403');
    // verify: expired -> 403 forbidden (KEPUTUSAN A)
    const exp = seedKey(db, { expires_at: Math.floor(Date.now() / 1000) - 10 });
    const expV = await verifyKey(db, { secret: TEST_HMAC_SECRET, raw: exp.raw });
    assert.equal(expV.valid, false);
    assert.equal(expV.http ?? 403, 403, 'key expired -> 403');
    // key tanpa expires_at & active tetap valid
    const live = seedKey(db, {});
    assert.equal((await verifyKey(db, { secret: TEST_HMAC_SECRET, raw: live.raw })).valid, true);
  });

  test('#8 keys/bulk — paste N row; generate 100 <1s semua unik; failed utk duplikat', async () => {
    const { db } = tempDb();
    // (a) paste list key literal
    const pasted = ['sk-pastedAAA', 'sk-pastedBBB', 'sk-pastedCCC'].map((raw) => ({ name: `paste-${raw.slice(-3)}`, quota_usd: 3, key: raw }));
    const b1 = await bulkCreate(db, { secret: TEST_HMAC_SECRET, keys: pasted });
    assert.equal(b1.created.length, 3);
    assert.equal(all(db, 'SELECT * FROM api_keys').length, 3);
    // FIX(orchestrator, lihat TEST_CHANGES.md): assertion asli `c.key match /^sk-[A-Za-z0-9_-]{43}$/`
    // KONTRADIKTIF — key PASTE 'sk-pastedAAA' (12 char) mustahil match regex 43 char tanpa
    // transform yang merusak semantik paste. Kontrak yang benar: key yang dipaste di-echo persis.
    assert.deepEqual(b1.created.map((c) => c.key).sort(), ['sk-pastedAAA', 'sk-pastedBBB', 'sk-pastedCCC']);
    // FIX(orchestrator): nama = `paste-${raw.slice(-3)}` → 'paste-AAA'; query asli 'paste-AA' mustahil ada.
    assert.equal(get(db, 'SELECT remain_usd FROM api_keys WHERE name = ?', 'paste-AAA').remain_usd, 3);
    // bulk generate 100 -> 100 row, semua unik, < 1 detik
    const t0 = performance.now();
    const b2 = await bulkCreate(db, { secret: TEST_HMAC_SECRET, prefix: 'team-a', count: 100, quota_usd: 5 });
    const ms = performance.now() - t0;
    assert.equal(b2.created.length, 100, 'harus 100 key ter-create');
    assert.ok(ms < 1000, `bulk 100 key harus < 1s, dapat ${ms.toFixed(0)}ms`);
    assert.equal(new Set(b2.created.map((c) => c.key)).size, 100, 'semua key unik');
    assert.equal(all(db, 'SELECT * FROM api_keys').length, 103);
    assert.ok(b2.created.every((c) => c.name.startsWith('team-a')), 'nama pakai prefix');
    // (c) nama duplikat dalam satu batch -> masuk failed dengan error, bukan crash
    const b3 = await bulkCreate(db, {
      secret: TEST_HMAC_SECRET,
      keys: [
        { name: 'x', quota_usd: 1 },
        { name: 'x', quota_usd: 1 },
      ],
    });
    assert.equal(b3.created.length, 1, 'duplikat name tidak boleh ikut created');
    assert.equal(b3.failed.length, 1);
    assert.ok(b3.failed[0].error, 'failed item harus punya .error');
  });
});
