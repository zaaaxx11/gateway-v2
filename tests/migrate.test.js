import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MIGRATION_FILE_RE, listPending, sortMigrationFiles } from '../src/migrate.js';

test('MIGRATION_FILE_RE: pola wajib <NNNN>_<slug>.sql', () => {
  assert.ok(MIGRATION_FILE_RE.test('0001_baseline.sql'));
  assert.ok(MIGRATION_FILE_RE.test('0012_add_thing.sql'));
  assert.ok(!MIGRATION_FILE_RE.test('baseline.sql'));
  assert.ok(!MIGRATION_FILE_RE.test('0001_baseline.SQL'));
  assert.ok(!MIGRATION_FILE_RE.test('0001_baseline.sql.bak'));
  assert.ok(!MIGRATION_FILE_RE.test('000_baseline.sql'));
});

test('sortMigrationFiles: urut versi lalu nama', () => {
  const files = ['0002_b.sql', '0001_a.sql', '0010_z.sql', '0001_a.sql'];
  assert.deepEqual(sortMigrationFiles(files), ['0001_a.sql', '0001_a.sql', '0002_b.sql', '0010_z.sql']);
});

test('listPending: sudah di-apply tidak diulang (idempoten)', () => {
  const files = ['0001_baseline.sql', '0002_add.sql', '0003_x.sql'];
  assert.deepEqual(listPending(['0001_baseline.sql'], files), ['0002_add.sql', '0003_x.sql']);
  assert.deepEqual(listPending([], files), files);
  assert.deepEqual(listPending(files, files), []);
});

test('listPending: file tidak matching pola diabaikan', () => {
  const files = ['README.md', '0001_baseline.sql', '0002_add.sql.tmp'];
  assert.deepEqual(listPending([], files), ['0001_baseline.sql']);
});

test('listPending: kosong kosong', () => {
  assert.deepEqual(listPending([], []), []);
});