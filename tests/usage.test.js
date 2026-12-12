/**
 * tests/usage.test.js — Test Matrix #1–#5 (PLAN §9, fase T1)
 * Kontrak (lihat header tests/helpers.js):
 *   estimateTokens(text)->int ; estimateFromChars({promptChars,completionChars})->{prompt_tokens,completion_tokens,total_tokens}
 *   calcCost({prompt_tokens,completion_tokens,cached_tokens,price_in,price_out,usd_idr})->{cost_usd,cost_idr}
 *   recordUsage(db,{user_key_id,request_id,model,provider,prompt_tokens,completion_tokens,cached_tokens,
 *                   total_tokens,cost_usd,cost_idr,latency_ms,stream,status,debit})->{id,debited,clamped,remain_usd}
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { estimateTokens, estimateFromChars, calcCost, recordUsage } from '../src/usage.js';
import { tempDb, seedKey, seedPricing, get, all } from './helpers.js';

describe('T1 usage', () => {
  test('#1 usage/estimator — char/3.5 deterministik, min 1', async () => {
    // PLAN §6.3: prompt_tokens = max(1, round(promptChars / 3.5))
    assert.equal(estimateTokens('x'.repeat(350)), 100); // 350/3.5 = 100
    assert.equal(estimateTokens('x'.repeat(35)), 10);
    assert.equal(estimateTokens('x'.repeat(3)), 1); // 0.857 -> round 1
    assert.equal(estimateTokens('x'.repeat(10)), 3); // 2.857 -> round up 3
    assert.equal(estimateTokens(''), 1, 'kosong -> minimal 1');
    assert.equal(estimateTokens('x'), 1, '1 char tidak boleh 0');
    const est = estimateFromChars({ promptChars: 700, completionChars: 350 });
    assert.deepEqual(
      { p: est.prompt_tokens, c: est.completion_tokens, t: est.total_tokens },
      { p: 200, c: 100, t: 300 },
    );
  });

  test('#2 usage/cost — USD per 1M token + IDR dari rates', async () => {
    // PLAN §6 Cost: cost_usd = (pt/1e6)*price_in + (ct/1e6)*price_out ; cost_idr = cost_usd*usd_idr
    const r = calcCost({
      prompt_tokens: 1000,
      completion_tokens: 500,
      price_in: 1.0, // $1 per 1M prompt
      price_out: 2.0, // $2 per 1M completion
      usd_idr: 16000,
    });
    assert.equal(r.cost_usd, 0.002); // 0.001 + 0.001
    assert.equal(r.cost_idr, 32); // 0.002 * 16000
    const zero = calcCost({ prompt_tokens: 0, completion_tokens: 0, price_in: 1, price_out: 2, usd_idr: 16000 });
    assert.equal(zero.cost_usd, 0);
    assert.equal(zero.cost_idr, 0);
    // storage dibulatkan maks 6 desimal (PLAN §6 Pembulatan)
    const fine = calcCost({ prompt_tokens: 1, completion_tokens: 1, price_in: 0.123456789, price_out: 0, usd_idr: 16000 });
    assert.ok(Math.abs(fine.cost_usd - 1.23457e-7) < 1e-9, `harus dibulatkan 6 desimal, dapat ${fine.cost_usd}`);
  });

  test('#3 usage/record — 1 request = 1 row, request_id UNIQUE menolak double-insert', async () => {
    const { db } = tempDb();
    const key = seedKey(db, { quota_usd: 10, remain_usd: 10 });
    seedPricing(db, { provider: 'mock', model: 'm1', price_in: 1, price_out: 2 });
    const first = await recordUsage(db, {
      user_key_id: key.id,
      request_id: 'req-unique-1',
      model: 'm1',
      provider: 'mock',
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150,
      cost_usd: 0.0002,
      cost_idr: 3.2,
      latency_ms: 42,
      stream: 0,
      status: 'ok',
      debit: 0.0002,
    });
    assert.ok(first?.id, 'recordUsage harus mengembalikan {id,...}');
    assert.equal(all(db, 'SELECT * FROM usage').length, 1);
    const row = get(db, 'SELECT * FROM usage WHERE request_id = ?', 'req-unique-1');
    assert.equal(row.user_key_id, key.id);
    assert.equal(row.total_tokens, 150);
    assert.equal(row.stream, 0);
    // Anti double-count (PLAN §6): request_id sama -> ditolak (throw ATAU recorded:false), TIDAK menambah baris
    let accepted = true;
    try {
      const dup = await recordUsage(db, {
        user_key_id: key.id,
        request_id: 'req-unique-1',
        model: 'm1',
        provider: 'mock',
        prompt_tokens: 100,
        completion_tokens: 50,
        total_tokens: 150,
        cost_usd: 0.0002,
        cost_idr: 3.2,
        latency_ms: 42,
        stream: 0,
        status: 'ok',
        debit: 0.0002,
      });
      accepted = dup?.recorded !== false;
    } catch {
      accepted = false; // throw = ditolak, sah
    }
    assert.equal(accepted, false, 'insert request_id duplikat harus ditolak (UNIQUE)');
    assert.equal(all(db, 'SELECT * FROM usage').length, 1, 'usage tidak boleh double-count');
  });

  test('#4 usage/postDebit — remain berkurang tepat, clamp tidak negatif', async () => {
    const { db } = tempDb();
    const key = seedKey(db, { quota_usd: 10, remain_usd: 1.0 });
    const res = await recordUsage(db, {
      user_key_id: key.id,
      request_id: 'req-debit-1',
      model: 'm1',
      provider: 'mock',
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150,
      cost_usd: 0.4,
      cost_idr: 6400,
      latency_ms: 10,
      stream: 0,
      status: 'ok',
      debit: 0.4,
    });
    let row = get(db, 'SELECT remain_usd FROM api_keys WHERE id = ?', key.id);
    assert.ok(Math.abs(row.remain_usd - 0.6) < 1e-9, `saldo harus 1.0-0.4=0.6, dapat ${row.remain_usd}`);
    assert.equal(res.debited, true);
    // debit melebihi sisa -> clamp ke 0, TIDAK pernah negatif (PLAN §6 Quota)
    await recordUsage(db, {
      user_key_id: key.id,
      request_id: 'req-debit-2',
      model: 'm1',
      provider: 'mock',
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150,
      cost_usd: 5,
      cost_idr: 80000,
      latency_ms: 10,
      stream: 0,
      status: 'ok',
      debit: 5,
    });
    row = get(db, 'SELECT remain_usd FROM api_keys WHERE id = ?', key.id);
    assert.equal(row.remain_usd, 0, 'clamp ke 0, tidak negatif');
    assert.equal(res.clamped, false);
    assert.ok(get(db, 'SELECT * FROM usage WHERE request_id = ?', 'req-debit-2'), 'usage tetep dicatat walau clamp');
  });

  test('#5 usage/race — 2 request concurrent saldo pas: remain >= 0, total debit <= saldo', async () => {
    // PLAN §3/§6: UPDATE ... WHERE remain_usd >= ? dalam BEGIN IMMEDIATE -> affected=0 => clamp
    const { db } = tempDb();
    const key = seedKey(db, { quota_usd: 2, remain_usd: 1.5 });
    const mk = (rid) =>
      recordUsage(db, {
        user_key_id: key.id,
        request_id: rid,
        model: 'm1',
        provider: 'mock',
        prompt_tokens: 1000,
        completion_tokens: 500,
        total_tokens: 1500,
        cost_usd: 1.0,
        cost_idr: 16000,
        latency_ms: 10,
        stream: 0,
        status: 'ok',
        debit: 1.0,
      });
    const results = await Promise.all([mk('race-a'), mk('race-b')]).catch((e) => {
      throw new Error(`race harus tidak melempar tak tertangkap: ${e.message}`);
    });
    const row = get(db, 'SELECT remain_usd FROM api_keys WHERE id = ?', key.id);
    assert.ok(row.remain_usd >= 0, `remain_usd tidak boleh negatif, dapat ${row.remain_usd}`);
    // saldo awal 1.5, tiap debit 1.0 -> total debit <= 1.5 (exact 1.0 utk salah satu, lainnya clamp)
    const debited = results.filter((r) => r?.debited === true && r?.clamped !== true).length;
    assert.ok(debited <= 1, `paling banyak 1 debit penuh, dapat ${debited}`);
    assert.ok(Math.abs(1.5 - row.remain_usd) <= 1.5, 'debit total tidak melebihi saldo awal');
    assert.equal(all(db, 'SELECT * FROM usage').length, 2, 'kedua request tetap tercatat usage-nya');
  });
});
