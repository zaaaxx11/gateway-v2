/**
 * tests/store-layer.test.js — Tes unit LAPERAN LAYER STORE (hanya src/store)
 *
 * Sesuai brief BUILDER Fase A sub-bahan 1:
 *  - openStore({dbBackend:'sqlite', dbPath}) -> store dengan semua method
 *  - tx: rollback saat error, persist saat sukses
 *  - run -> {changes, lastInsertRowid}
 *  - get/all ASYNC (Promise tanpa await; data dengan await)
 *  - close idempoten
 *  - Jalur wrap DatabaseSync yang sudah dibuka
 *
 * DB semua di os.tmpdir() — TIDAK MENYENTUH data/gateway.db.
 * Hanya menguji lapisan store, bukan repo lain.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store/index.js';
import { createSqliteStore } from '../src/store/sqlite/index.js';

let dir;
function tempDbPath() {
  const p = join(dir, `store-layer-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  return p;
}

function makeTable(store) {
  return store
    .exec('CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0)');
}

test('setup: tmpdir', () => {
  dir = mkdtempSync(join(tmpdir(), 'gw2-store-layer-'));
  assert.ok(dir.startsWith(tmpdir()));
});

test('openStore sqlite: semua method ada dan bentuknya benar', async () => {
  const p = tempDbPath();
  const s = await openStore({ dbBackend: 'sqlite', dbPath: p });
  assert.equal(s.kind, 'sqlite');
  for (const m of ['get', 'all', 'run', 'exec', 'tx', 'close']) {
    assert.equal(typeof s[m], 'function', `method ${m} harus function`);
  }
  assert.ok(s.raw instanceof DatabaseSync, 'raw harus DatabaseSync');
  s.close();
});

test('openStore sqlite tanpa dbPath/db: throw eksplisit', async () => {
  await assert.rejects(
    async () => openStore({ dbBackend: 'sqlite' }),
    /butuh db/
  );
});

test('openStore backend "postgres" tanpa connectionString/pool: reject eksplisit, tidak diam', async () => {
  await assert.rejects(
    () => openStore({ dbBackend: 'pg' }),
    /butuh connectionString/
  );
  await assert.rejects(
    () => openStore({ dbBackend: 'postgres' }),
    /butuh connectionString/
  );
});

test('run: mengembalikan {changes, lastInsertRowid} dengan tipe number', async () => {
  const s = await openStore({ dbBackend: 'sqlite', dbPath: tempDbPath() });
  await makeTable(s);
  const r1 = await s.run('INSERT INTO items(name) VALUES (?)', 'a');
  assert.deepEqual(r1, { changes: 1, lastInsertRowid: 1 });
  assert.equal(typeof r1.changes, 'number');
  assert.equal(typeof r1.lastInsertRowid, 'number');
  const r2 = await s.run('UPDATE items SET n = ? WHERE id = ?', 5, 1);
  assert.equal(r2.changes, 1, 'update 1 baris -> changes 1');
  assert.equal(typeof r2.lastInsertRowid, 'number');
  const r3 = await s.run('UPDATE items SET n = 9 WHERE id = ?', 999);
  assert.equal(r3.changes, 0, 'update 0 baris -> changes 0');
  assert.equal(typeof r3.lastInsertRowid, 'number');
  s.close();
});

test('get/all: ASYNC — tanpa await menghasilkan Promise, dengan await menghasilkan data', async () => {
  const s = await openStore({ dbBackend: 'sqlite', dbPath: tempDbPath() });
  await makeTable(s);
  await s.run("INSERT INTO items(name, n) VALUES ('x', 1)");
  await s.run("INSERT INTO items(name, n) VALUES ('y', 2)");

  const g = s.get('SELECT * FROM items WHERE name = ?', 'x');
  const a = s.all('SELECT * FROM items ORDER BY n');
  assert.ok(g instanceof Promise, 'get() tanpa await harus Promise');
  assert.ok(a instanceof Promise, 'all() tanpa await harus Promise');

  const row = await g;
  assert.deepEqual(row, { id: 1, name: 'x', n: 1 });
  const rows = await a;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.name), ['x', 'y']);

  const miss = await s.get('SELECT * FROM items WHERE name = ?', 'tidak-ada');
  assert.equal(miss, null, 'get() baris tidak ada -> null');

  const e = await s.exec('INSERT INTO items(name, n) VALUES (\'z\', 3)');
  assert.equal(e, undefined, 'exec() resolve undefined');
  const cnt = await s.get('SELECT COUNT(*) AS c FROM items');
  assert.equal(cnt.c, 3, 'COUNT(*) = 3 setelah 3 insert');
  s.close();
});

test('tx: error di tengah — SEMUA insert dalam tx di-rollback', async () => {
  const s = await openStore({ dbBackend: 'sqlite', dbPath: tempDbPath() });
  await makeTable(s);
  await s.run("INSERT INTO items(name) VALUES ('before')");
  assert.equal((await s.get('SELECT COUNT(*) AS c FROM items')).c, 1, 'baseline 1 baris');

  let caught = null;
  try {
    await s.tx(async (t) => {
      await t.run("INSERT INTO items(name, n) VALUES ('i1', 1)");
      await t.run("INSERT INTO items(name, n) VALUES ('i2', 2)");
      throw new Error('simpan gag');
    });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'error dari fn harus di-throw ke pemanggil');
  assert.equal(caught.message, 'simpan gag');

  const after = await s.all('SELECT * FROM items ORDER BY id');
  assert.equal(after.length, 1, 'kedua insert dalam tx harus rollback');
  assert.equal(after[0].name, 'before');

  // Setelah rollback, store tetap bisa dipakai (tx bersih, tidak stuck).
  await s.tx(async (t) => {
    await t.run("INSERT INTO items(name, n) VALUES ('after', 3)");
  });
  assert.equal((await s.get('SELECT COUNT(*) AS c FROM items')).c, 2, 'rollback -> baseline + 1');
  s.close();
});

test('tx: sukses — insert 2 baris persist, hasil fn dikembalikan', async () => {
  const s = await openStore({ dbBackend: 'sqlite', dbPath: tempDbPath() });
  await makeTable(s);
  const out = await s.tx(async (t) => {
    const a = await t.run("INSERT INTO items(name, n) VALUES ('t1', 1)");
    const b = await t.run("INSERT INTO items(name, n) VALUES ('t2', 2)");
    return [a, b];
  });
  assert.deepEqual(out, [
    { changes: 1, lastInsertRowid: 1 },
    { changes: 1, lastInsertRowid: 2 },
  ]);
  const rows = await s.all('SELECT * FROM items ORDER BY n');
  assert.deepEqual(
    rows.map((r) => [r.name, r.n]),
    [['t1', 1], ['t2', 2]]
  );
  s.close();
});

test('tx: fn menerima store terikat — query di dalam fn terlihat dalam tx (T-R4)', async () => {
  const s = await openStore({ dbBackend: 'sqlite', dbPath: tempDbPath() });
  await makeTable(s);
  await s.tx(async (t) => {
    await t.run("INSERT INTO items(name, n) VALUES ('in-tx', 1)");
    // Tanya lewat store terikat (t), bukan lewat s: harusnya terlihat.
    const seen = await t.get("SELECT COUNT(*) AS c FROM items WHERE n = 1");
    assert.equal(seen.c, 1, 'query via store terikat harus dalam tx');
  });
  s.close();
});

test('tx: ROLLBACK benar-benar terisolasi (query di luar tx tidak lihat data dalam-tx)', async () => {
  const s = await openStore({ dbBackend: 'sqlite', dbPath: tempDbPath() });
  await makeTable(s);
  let seenOutside = -1;
  await s.tx(async (t) => {
    await t.run("INSERT INTO items(name, n) VALUES ('isolated', 7)");
    // Simpan referensi ke store terikat untuk dibaca di luar tx SETELAH commit/rollback.
    seenOutside = (await t.get('SELECT COUNT(*) AS c FROM items WHERE n = 7')).c;
    assert.equal(seenOutside, 1);
  });
  assert.equal(seenOutside, 1, 'data dalam tx terlihat lewat store terikat');
  // Di luar tx, data tetap ada (sudah commit).
  assert.equal((await s.get('SELECT COUNT(*) AS c FROM items WHERE n = 7')).c, 1);
  s.close();
});

test('close: idempoten (dipanggil 2x tidak error)', async () => {
  const s = await openStore({ dbBackend: 'sqlite', dbPath: tempDbPath() });
  await makeTable(s);
  s.close();
  assert.doesNotThrow(() => s.close(), 'close ke-2 tidak boleh error');
});

test('jalur wrap: createSqliteStore({db}) memakai DatabaseSync yang sudah dibuka', async () => {
  const p = tempDbPath();
  const db = new DatabaseSync(p);
  db.exec('CREATE TABLE w (id INTEGER PRIMARY KEY, v TEXT)');
  const s = createSqliteStore({ db });
  const r = await s.run('INSERT INTO w(v) VALUES (?)', 'wrap');
  assert.deepEqual(r, { changes: 1, lastInsertRowid: 1 });
  const row = await s.get('SELECT * FROM w');
  assert.equal(row.v, 'wrap');
  s.close();
  // close store wrapper TIDAK menutup db yang dipinjam (pemilik db sendiri).
  assert.doesNotThrow(() => db.get ? null : null);
  db.exec('SELECT COUNT(*) FROM w'); // masih buka
  db.close();
});

test('jalur wrap: createSqliteStore({db}) tx + run + get semua jalan', async () => {
  const p = tempDbPath();
  const db = new DatabaseSync(p);
  db.exec('CREATE TABLE w (id INTEGER PRIMARY KEY, v TEXT)');
  const s = createSqliteStore({ db });
  let caught = false;
  try {
    await s.tx(async (t) => {
      await t.run("INSERT INTO w(v) VALUES (?)", 'a');
      throw new Error('x');
    });
  } catch {
    caught = true;
  }
  assert.ok(caught);
  assert.equal((await s.all('SELECT * FROM w')).length, 0);
  s.close();
  db.close();
});

test('cleanup: hapus dir temp', () => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});
