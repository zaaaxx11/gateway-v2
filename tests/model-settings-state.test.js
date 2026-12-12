/**
 * tests/model-settings-state.test.js — REGRESI on/off model + PG-compat.
 *
 * Mengunci 3 bug yang pernah bikin model TIDAK BISA di-disable:
 *   1. INSERT ke tabel tanpa kolom `id` (pricing/model_settings_state) dulu di-append
 *      `RETURNING id` karena regex target tabel menelan daftar kolom
 *      (`pricing(provider,...`) => PG: column "id" does not exist.
 *   2. writeModelState dulu BEGIN IMMEDIATE manual lewat pool => tiap statement beda
 *      koneksi, koneksi balik ke pool dalam state transaksi (25P02).
 *   3. Toggle ON ulang dulu dibangun dari katalog yang SUDAH terfilter, sehingga varian
 *      model OFF tak pernah bisa dipulihkan (row overlay nyangkut enabled=0).
 *
 * Tes murni selalu jalan. Tes PG di-skip tanpa DATABASE_URL:
 *   set -a; . ~/.gw2-storage.env; set +a; node --test tests/model-settings-state.test.js
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildDisplayModels } from '../src/model-registry.js';

const DATABASE_URL = process.env.DATABASE_URL || '';
const ENABLED = Boolean(DATABASE_URL);
const SKIP_MSG = 'DATABASE_URL tidak di-set — skip tes PG';
const SCHEMA = `gw2_ms_${process.pid}_${Date.now()}`;

let db;
let mod = null;

before(async () => {
  if (!ENABLED) return;
  mod = await import('../src/model-settings.js');
  const { openPgCompat } = await import('../src/store/pg/compat.js');
  const { initPgSchema } = await import('../src/store/pg/ddl.js');
  db = await openPgCompat({ connectionString: DATABASE_URL, searchPath: SCHEMA });
  const c = await db._pool.connect();
  try {
    await c.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
  } finally {
    c.release();
  }
  await initPgSchema(db._pool, SCHEMA);
});

after(async () => {
  if (!ENABLED || !db) return;
  const c = await db._pool.connect();
  try {
    await c.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  } catch {
    /* best-effort */
  } finally {
    c.release();
  }
  db.close();
});

// ── murni (tanpa DB) ────────────────────────────────────────────────────────

test('toggle ON memulihkan SEMUA varian canonical (prefix / :free)', () => {
  const catalog = new Map([
    ['m1', [{ provider: 'p1' }]],
    ['m1:free', [{ provider: 'p1' }]],
    ['prov/m1', [{ provider: 'p2' }]],
  ]);
  const overlay = new Map([
    ['m1', { enabled: false }],
    ['m1:free', { enabled: false }],
    ['prov/m1', { enabled: false }],
  ]);
  const next = buildDisplayModels({ catalog, overlay, toggles: new Map([['m1', true]]) });
  assert.equal(next.length, 3);
  for (const m of next) assert.equal(m.enabled, true, `${m.id} harus ikut ON`);
});

test('toggle OFF mematikan SEMUA varian canonical', () => {
  const catalog = new Map([
    ['m1', [{ provider: 'p1' }]],
    ['m1:free', [{ provider: 'p1' }]],
    ['prov/m1', [{ provider: 'p2' }]],
  ]);
  const next = buildDisplayModels({ catalog, overlay: new Map(), toggles: new Map([['m1', false]]) });
  for (const m of next) assert.equal(m.enabled, false, `${m.id} harus ikut OFF`);
});

// ── PG compat (skip tanpa DATABASE_URL) ─────────────────────────────────────

test('INSERT ke tabel tanpa kolom id tidak di-append RETURNING id', { skip: ENABLED ? false : SKIP_MSG }, async () => {
  await db
    .prepare(
      'INSERT INTO pricing(provider,model,price_in_usd_per_1m,price_out_usd_per_1m,updated_at) VALUES(?,?,?,?,unixepoch())',
    )
    .run('p1', 'm1', 1, 2);
  const row = await db.prepare('SELECT count(*)::int AS n FROM pricing').get();
  assert.equal(row.n, 1);
});

test('writeModelState atomik: OFF tersimpan + pricing ikut transaksi', { skip: ENABLED ? false : SKIP_MSG }, async () => {
  const res = await mod.writeModelState(db, {
    expectedVersion: 1,
    source: 'test',
    models: [
      { id: 'm-off', enabled: false, providers: ['p1'], price_in: 0, price_out: 0 },
      { id: 'm-on', enabled: true, providers: ['p1'], price_in: 0, price_out: 0 },
    ],
    enabled: ['m-on'],
    disabled: ['m-off'],
    mutate: async (tx) => {
      await tx.prepare('DELETE FROM pricing').run();
      await tx
        .prepare(
          'INSERT INTO pricing(provider,model,price_in_usd_per_1m,price_out_usd_per_1m,updated_at) VALUES(?,?,?,?,unixepoch())',
        )
        .run('p1', 'm-on', 0, 0);
    },
  });
  assert.equal(res.conflict, false);
  assert.equal(res.version, 2);
  assert.deepEqual(res.disabled, ['m-off']);

  const state = await mod.readModelState(db);
  assert.equal(state.version, 2);
  assert.equal(state.overlay.get('m-off').enabled, false);
  assert.equal(state.overlay.get('m-on').enabled, true);

  const pricing = await db.prepare('SELECT model FROM pricing ORDER BY model').all();
  assert.deepEqual(pricing.map((r) => r.model), ['m-on'], 'pricing ditulis ulang di tx yang sama');
});

test('applyModelState membuang model OFF dari provider list (jalur restart)', { skip: ENABLED ? false : SKIP_MSG }, async () => {
  const state = await mod.readModelState(db);
  const list = mod.applyModelState(
    [{ name: 'p1', enabled: true, models: [{ id: 'm-off' }, { id: 'm-on' }] }],
    state.overlay,
  );
  assert.deepEqual(list[0].models.map((m) => m.id), ['m-on']);
});

test("raw BEGIN lewat db.exec() ditolak (cegah koneksi pool nyangkut)", { skip: ENABLED ? false : SKIP_MSG }, async () => {
  await assert.rejects(() => db.exec('BEGIN IMMEDIATE'), /transaction\(db, fn\)/);
  const c = await db._pool.connect();
  try {
    const r = await c.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE state LIKE 'idle in transaction%' AND pid <> pg_backend_pid()",
    );
    assert.equal(r.rows[0].n, 0, 'tidak boleh ada koneksi idle-in-transaction');
  } finally {
    c.release();
  }
});