/**
 * tests/provider-vault.test.js — vault provider API keys (providers.json).
 *
 * KONTRAK (PLAN: "tutup lubang paling mahal"):
 *   encryptProviders(list, secret)  -> api_keys[] + api_key jadi 'v1:…' (idempoten,
 *                                       input TIDAK dimutasi)
 *   decryptProviders(list, secret)  -> plaintext pulih; entri plain dibiarkan;
 *                                       secret kosong = passthrough polos (warn sekali,
 *                                       TIDAK crash)
 *   writeProvidersFile             -> disk TIDAK memuat key polos (kalau secret ada)
 *   loadProvidersSync               -> runtime melihat plaintext lagi (round-trip utuh)
 *   ops/migrate-provider-keys.js   -> --apply 2x aman (idempoten), backup dibuat,
 *                                       file tetap valid + bisa di-load
 *
 * SEMUA file-based (tmp dir). Tanpa DB, tanpa network, tanpa pipe.
 */

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  encryptProviders,
  decryptProviders,
  isProviderKeyStored,
  resolveVaultSecretFromEnv,
  hitungVaultStat,
} from '../src/provider-vault.js';
import { loadProvidersSync, writeProvidersFile } from '../src/providers.js';

const SECRET = 'provider-vault-secret-0123456789-abcxyz';
const SECRET_OTHER = 'secret-BERBEDA-987654321-zyx';

const KEYS = ['sk-provider-AAAA-1111111111111111', 'sk-provider-BBBB-2222222222222222', 'tok-provider-x-CCCC-3333333333333333'];

const BASE_ENTRIES = [
  {
    name: 'pA',
    base_url: 'http://127.0.0.1:1',
    enabled: true,
    priority: 1,
    api_keys: [KEYS[0], KEYS[1]],
    models: [{ id: 'm1', price_in: 1, price_out: 2 }],
  },
  { name: 'pB', base_url: 'http://127.0.0.1:2', enabled: false, api_key: KEYS[2], models: [{ id: 'm2', price_in: 1, price_out: 2 }] },
];

/** Sumber identitas untuk perbandingan round-trip (api_key == api_keys[0]). */
function plainSnapshot() {
  return JSON.parse(JSON.stringify(BASE_ENTRIES));
}

function tmpProvidersFile(entries = BASE_ENTRIES) {
  const dir = mkdtempSync(join(tmpdir(), 'pv-'));
  const file = join(dir, 'providers.json');
  writeFileSync(file, JSON.stringify(entries, null, 2) + '\n');
  return { dir, file };
}

describe('provider-vault: encrypt/decrypt list', () => {
  test('round-trip: encrypt -> decrypt == original persis (semua field)', () => {
    const enc = encryptProviders(BASE_ENTRIES, SECRET);
    // SEMUA slot key jadi cipher
    for (const entry of enc) {
      for (const k of entry.api_keys ?? [entry.api_key]) {
        assert.ok(isProviderKeyStored(k), `key harus 'v1:…', dapat ${String(k).slice(0, 12)}`);
      }
    }
    const dec = decryptProviders(enc, SECRET);
    assert.deepEqual(dec, plainSnapshot(), 'round-trip harus identik dengan aslinya');
  });

  test('encrypt tidak memutasi input & idempoten (cipher dilewati)', () => {
    const before = JSON.parse(JSON.stringify(BASE_ENTRIES));
    const once = encryptProviders(BASE_ENTRIES, SECRET);
    const twice = encryptProviders(once, SECRET);
    assert.deepEqual(BASE_ENTRIES, before, 'input tidak boleh berubah');
    assert.deepEqual(twice, once, 'encrypt ulang cipher = TIDAK berubah (idempoten)');
  });

  test('encrypt/decrypt hanya menyentuh api_keys — models/priority/name utuh', () => {
    const enc = encryptProviders(BASE_ENTRIES, SECRET);
    assert.equal(enc[0].name, 'pA');
    assert.deepEqual(enc[0].models, BASE_ENTRIES[0].models);
    assert.equal(enc[0].priority, 1);
    assert.equal(enc[0].enabled, true);
    assert.equal(enc[1].enabled, false);
  });

  test('IV acak: key sama -> cipher berbeda (bukan deterministik)', () => {
    const enc = encryptProviders([{ name: 'x', api_keys: [KEYS[0], KEYS[0]] }], SECRET);
    assert.notEqual(enc[0].api_keys[0], enc[0].api_keys[1]);
    const dec = decryptProviders(enc, SECRET);
    assert.deepEqual(dec[0].api_keys, [KEYS[0], KEYS[0]]);
  });

  test('secret salah -> cipher dibiarkan (warn, TIDAK crash) — nilai tak hilang', () => {
    const enc = encryptProviders(BASE_ENTRIES, SECRET);
    const dec = decryptProviders(enc, SECRET_OTHER);
    for (const entry of dec) {
      for (const k of entry.api_keys ?? [entry.api_key]) {
        assert.ok(isProviderKeyStored(k), 'secret salah = cipher dibiarkan apa adanya, bukan jadi sampah');
      }
    }
  });

  test('entry plain (file lama) dilewati utuh saat decrypt', () => {
    const mixed = [{ name: 'pA', api_keys: ['plain-lama-xxx'] }];
    const dec = decryptProviders(encryptProviders(mixed, SECRET), SECRET);
    assert.deepEqual(dec[0].api_keys, ['plain-lama-xxx']);
  });

  test('api_key skalar juga ikut terenkripsi (bukan hanya api_keys[])', () => {
    const enc = encryptProviders([{ name: 'pB', api_key: KEYS[2] }], SECRET);
    assert.ok(isProviderKeyStored(enc[0].api_key), 'api_key skalar wajib ikut terenkripsi');
    assert.equal(decryptProviders(enc, SECRET)[0].api_key, KEYS[2]);
  });
});

describe('provider-vault: tanpa secret = passthrough polos (TIDAK crash)', () => {
  const saved = process.env.KEY_VAULT_SECRET;
  after(() => {
    if (saved === undefined) delete process.env.KEY_VAULT_SECRET;
    else process.env.KEY_VAULT_SECRET = saved;
  });

  test('encryptProviders/decryptProviders return apa adanya', () => {
    delete process.env.KEY_VAULT_SECRET;
    assert.equal(encryptProviders(BASE_ENTRIES, ''), BASE_ENTRIES, 'array dilewatkan identik');
    assert.equal(decryptProviders(BASE_ENTRIES, ''), BASE_ENTRIES);
    assert.equal(decryptProviders(BASE_ENTRIES, '   '), BASE_ENTRIES);
    // input tetap plaintext — tidak ada yang hilang
    assert.deepEqual(BASE_ENTRIES, plainSnapshot());
  });

  test('resolveVaultSecretFromEnv: string | env | config | kosong', () => {
    delete process.env.KEY_VAULT_SECRET;
    assert.equal(resolveVaultSecretFromEnv(''), '');
    assert.equal(resolveVaultSecretFromEnv('  s  '), 's');
    assert.equal(resolveVaultSecretFromEnv({ KEY_VAULT_SECRET: 'env-form' }), 'env-form');
    assert.equal(resolveVaultSecretFromEnv({ keyVaultSecret: 'cfg-form' }), 'cfg-form');
    process.env.KEY_VAULT_SECRET = 'from-process';
    assert.equal(resolveVaultSecretFromEnv({}), 'from-process', 'env kosong -> fallback process.env');
    delete process.env.KEY_VAULT_SECRET;
  });
});

describe('provider-vault: statistik (reporting tanpa bocor nilai)', () => {
  test('hitungVaultStat memisahkan plain vs cipher', () => {
    const stat = hitungVaultStat([
      { name: 'pA', api_keys: ['plain-1', 'plain-2'] },
      { name: 'pB', api_keys: [encryptProviders([{ api_keys: [KEYS[0]] }], SECRET)[0].api_keys[0]] },
    ]);
    assert.equal(stat.providers, 2);
    assert.equal(stat.plain, 2);
    assert.equal(stat.encrypted, 1);
    assert.deepEqual(Object.keys(stat).sort(), ['empty', 'encrypted', 'keys_total', 'plain', 'providers']);
  });
});

describe('provider-vault: integrasi providers.js (disk vs runtime)', () => {
  test('writeProvidersFile enkripsi -> disk TIDAK ada key polos; loadProvidersSync pulihkan plaintext', async () => {
    const { dir, file } = tmpProvidersFile();
    const saved = process.env.KEY_VAULT_SECRET;
    process.env.KEY_VAULT_SECRET = SECRET;
    try {
      writeProvidersFile(file, JSON.parse(JSON.stringify(BASE_ENTRIES)));

      const disk = readFileSync(file, 'utf8');
      for (const k of KEYS) assert.ok(!disk.includes(k), `disk TIDAK boleh memuat "${k}"`);
      assert.ok(disk.includes('"v1:'), 'disk harus memuat cipher vault');

      // mode 600 tetap dijaga
      const mode = statSync(file).mode & 0o777;
      assert.equal(mode, 0o600, `mode file harus 600, dapat ${mode.toString(8)}`);

      const loaded = await loadProvidersSync({ file, env: { KEY_VAULT_SECRET: SECRET } });
      await new Promise((r) => setTimeout(r, 10));
      const pA = loaded.registry.get('pa');
      assert.deepEqual(pA.api_keys, [KEYS[0], KEYS[1]], 'runtime harus lihat plaintext persis');
      assert.equal(pA.api_key, KEYS[0]);
      // provider OFF juga terdekripsi (list, bukan registry)
      const pB = loaded.list.find((p) => p.name === 'pB');
      assert.equal(pB.api_keys[0], KEYS[2]);
    } finally {
      process.env.KEY_VAULT_SECRET = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('tanpa secret: write polos + load polos (kompatibilitas mundur)', async () => {
    const { dir, file } = tmpProvidersFile();
    const saved = process.env.KEY_VAULT_SECRET;
    delete process.env.KEY_VAULT_SECRET;
    try {
      writeProvidersFile(file, JSON.parse(JSON.stringify(BASE_ENTRIES)));
      const disk = readFileSync(file, 'utf8');
      assert.ok(disk.includes(KEYS[0]), 'tanpa secret -> tulis polos (fallback, bukan crash)');
      const loaded = await loadProvidersSync({ file, env: {} });
      assert.deepEqual(loaded.registry.get('pa').api_keys, [KEYS[0], KEYS[1]]);
    } finally {
      if (saved === undefined) delete process.env.KEY_VAULT_SECRET;
      else process.env.KEY_VAULT_SECRET = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('secret load berbeda dari secret tulis: boot TIDAK crash (cipher dibiarkan)', async () => {
    const { dir, file } = tmpProvidersFile();
    const saved = process.env.KEY_VAULT_SECRET;
    process.env.KEY_VAULT_SECRET = SECRET;
    try {
      writeProvidersFile(file, JSON.parse(JSON.stringify(BASE_ENTRIES)));
      const loaded = await loadProvidersSync({ file, env: { KEY_VAULT_SECRET: SECRET_OTHER } });
      const pA = loaded.registry.get('pa');
      assert.equal(pA.api_keys.length, 2, 'jumlah key tetap utuh');
      assert.ok(pA.api_keys.every(isProviderKeyStored), 'cipher dibiarkan (fail-loud di upstream, bukan data hilang)');
    } finally {
      process.env.KEY_VAULT_SECRET = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('provider-vault: migrasi in-place (ops/migrate-provider-keys.js)', () => {
  test('--dry-run: laporan jumlah, file TIDAK berubah', () => {
    const { dir, file } = tmpProvidersFile();
    const before = readFileSync(file);
    const out = execFileSync(process.execPath, [join(process.cwd(), 'ops', 'migrate-provider-keys.js'), '--dry-run', file], {
      cwd: process.cwd(),
      env: { ...process.env, KEY_VAULT_SECRET: SECRET },
      encoding: 'utf8',
    });
    assert.match(out, /mode\s*:\s*DRY-RUN/);
    assert.match(out, /AKAN DIENKRIPSI\s*:\s*3 key plaintext/);
    assert.ok(Buffer.compare(before, readFileSync(file)) === 0, 'dry-run WAJIB tidak menyentuh file');
    assert.equal(readdirSync(dir).filter((f) => f.includes('.bak-')).length, 0, 'dry-run tidak bikin backup');
  });

  test('--apply 2x aman (idempoten): polos -> cipher -> tetap cipher; backup selalu ada', () => {
    const { dir, file } = tmpProvidersFile(
      [{ name: 'pA', base_url: 'http://127.0.0.1:1', enabled: true, api_keys: [KEYS[0], KEYS[1]], models: [{ id: 'm1' }] }],
    );
    const env = { ...process.env, KEY_VAULT_SECRET: SECRET };
    const first = execFileSync(process.execPath, [join(process.cwd(), 'ops', 'migrate-provider-keys.js'), '--apply', file], { env, encoding: 'utf8' });
    assert.match(first, /hasil\s+: plain 0 \| cipher 2/);
    const encryptedText = readFileSync(file, 'utf8');
    for (const k of KEYS) assert.ok(!encryptedText.includes(k), 'setelah apply, disk tidak boleh memuat key polos');
    assert.equal(readdirSync(dir).filter((f) => f.includes('.bak-')).length, 1, 'apply membuat 1 backup');

    // apply kedua -> TIDAK ada perubahan isi file
    const second = execFileSync(process.execPath, [join(process.cwd(), 'ops', 'migrate-provider-keys.js'), '--apply', file], { env, encoding: 'utf8' });
    assert.match(second, /sudah terenkripsi penuh|tidak ada perubahan|plain 0/);
    assert.equal(encryptedText, readFileSync(file, 'utf8'), 'apply kedua harus idempoten (byte-identik)');

    // file hasil migrasi tetap valid + plaintext pulih lewat loader
    const loaded = loadProvidersSync({ file, env: { KEY_VAULT_SECRET: SECRET } });
    assert.deepEqual(loaded.registry.get('pa').api_keys, [KEYS[0], KEYS[1]]);
  });

  test('tanpa KEY_VAULT_SECRET -> exit 2 jelas (JANGAN menulis setengah jalan)', () => {
    const { dir, file } = tmpProvidersFile();
    const before = readFileSync(file);
    const env = { ...process.env };
    delete env.KEY_VAULT_SECRET;
    let status = 0;
    try {
      execFileSync(process.execPath, [join(process.cwd(), 'ops', 'migrate-provider-keys.js'), '--apply', file], { env, encoding: 'utf8' });
    } catch (err) {
      status = err.status;
      assert.match(String(err.stderr), /KEY_VAULT_SECRET kosong/);
    }
    assert.equal(status, 2, 'exit code harus 2 saat secret kosong');
    assert.ok(Buffer.compare(before, readFileSync(file)) === 0, 'file tidak boleh disentuh saat gagal');
    rmSync(dir, { recursive: true, force: true });
  });
});