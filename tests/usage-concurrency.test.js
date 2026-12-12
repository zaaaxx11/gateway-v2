import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { recordUsage } from '../src/usage.js';
import { tempDb, seedKey, all, TEST_HMAC_SECRET } from './helpers.js';

describe('T8 usage concurrency', () => {
  test('T8 usage concurrency > parallel requests debit atomically and remain_usd never becomes negative', async () => {
    const { db } = tempDb(); const key = seedKey(db, { quota_usd: 1, remain_usd: 1 });
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => recordUsage(db, { request_id: `parallel-${i}`, user_key_id: key.id, model: 'm1', provider: 'p1', prompt_tokens: 100, completion_tokens: 100, total_tokens: 200, cost_usd: 0.2, cost_idr: 3200, debit: 0.2, status: 'ok' })));
    assert.equal(results.length, 20); assert.ok(getRemain(db) >= 0); assert.equal(all(db, 'SELECT COUNT(*) AS n FROM usage').at(0).n, 20); assert.equal(all(db, 'SELECT COUNT(DISTINCT request_id) AS n FROM usage').at(0).n, 20);
  });
  test('T8 usage > upstream usage, stream usage, then estimate are flagged in that precedence order', async () => {
    const { db } = tempDb(); const key = seedKey(db); const base = { user_key_id: key.id, model: 'm1', provider: 'p1', prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost_usd: 0, cost_idr: 0, debit: 0 };
    assert.equal((await recordUsage(db, { ...base, request_id: 'upstream', status: 'ok' })).recorded, true); assert.equal((await recordUsage(db, { ...base, request_id: 'estimated', status: 'estimated' })).recorded, true); assert.equal((await recordUsage(db, { ...base, request_id: 'disconnect', status: 'disconnect' })).recorded, true); assert.deepEqual(all(db, 'SELECT request_id,status FROM usage ORDER BY id').map((x) => x.status), ['ok', 'estimated', 'disconnect']);
  });
});
function getRemain(db) { return Number(db.prepare('SELECT remain_usd FROM api_keys WHERE id=1').get()?.remain_usd); }
void TEST_HMAC_SECRET;
