import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { migrate } from '../src/db.js';
import { tempDb, seedKey, seedUsage, get, all } from './helpers.js';

describe('T7 migration', () => {
  test('T7 migration > v2 migration is idempotent and preserves existing usage and v1 key semantics', () => {
    const { db } = tempDb();
    const key = seedKey(db, { name: 'v1-row', raw: 'sk-v1-preserved' });
    const usageId = seedUsage(db, { user_key_id: key.id, request_id: 'v1-request' });
    assert.equal(migrate(db), 2, 'migration must advance local schema to user_version=2');
    assert.doesNotThrow(() => migrate(db), 'running v2 migration twice must be safe');
    assert.ok(get(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='accounts'"));
    assert.ok(get(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_keys'"));
    assert.ok(get(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='model_settings_meta'"));
    assert.deepEqual({ ...get(db, 'SELECT id,name,key_hash,key_preview,status FROM api_keys WHERE id=?', key.id) },
      { id: key.id, name: 'v1-row', key_hash: key.hash, key_preview: key.preview, status: 'active' });
    assert.equal(get(db, 'SELECT id FROM usage WHERE id=?', usageId).id, usageId);
    assert.equal(all(db, "SELECT name FROM pragma_table_info('api_keys') WHERE name IN ('kind','scope')").length, 2);
  });
});
