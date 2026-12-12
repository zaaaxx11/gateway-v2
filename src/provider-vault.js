/**
 * src/provider-vault.js — vault untuk provider API keys di providers.json.
 *
 * MASALAH: providers.json menyimpan api_keys[] POLOS di disk — satu kebocoran file
 * (backup, rsync, dump, snapshot) = 100+ token upstream bocor sekaligus.
 *
 * SOLUSI: pola yang SAMA dengan user-key vault (src/keys.js encryptKey/decryptKey,
 * AES-256-GCM, format 'v1:' + base64url(iv|ct|tag), key diturunkan SHA-256 domain
 * 'keyvault:' dari KEY_VAULT_SECRET). Nilai string dalam api_keys[] (dan api_key
 * skalar) disimpan sebagai cipher 'v1:…'; saat load, didekripsi kembali ke plaintext
 * supaya RUNTIME (forward/auth, health probe, pickProviderKey) tetap jalan tanpa
 * perubahan kode pemakainya.
 *
 * KONTRAK:
 *   encryptProviders(list, secret) -> list baru dengan key terenkripsi (idempoten:
 *                                     entry 'v1:…' dilewati, input TIDAK dimutasi)
 *   decryptProviders(list, secret) -> list baru dengan key terdekripsi; entri plain
 *                                     dibiarkan; dekripsi gagal = warn + nilai dibiarkan
 *   resolveVaultSecretFromEnv(env) -> string secret (ENV atau config) atau '' (fallback)
 *
 * ATURAN KESELAMATAN (sama seperti user-vault):
 *   1. secret kosong -> JANGAN crash. warn SEKALI per proses, lalu passthrough polos
 *      (fitur nonaktif, providers.json tetap berfungsi apa adanya).
 *   2. Entry yang sudah 'v1:…' tidak pernah dienkripsi ulang (idempoten).
 *   3. Runtime TIDAK pernah menyimpan cipher: semua konsumen tetap lihat plaintext.
 */

import { encryptKey, decryptKey } from './keys.js';

export const PROVIDER_VAULT_PREFIX = 'v1:';

let noSecretWarned = false;
let decryptFailWarned = false;

/**
 * resolveVaultSecretFromEnv(env?) -> string | ''
 * Terima ENV (process.env), objek config (hasil loadConfig), atau string langsung.
 * Urutan: argumen -> process.env.KEY_VAULT_SECRET. Hasil SELALU di-trim.
 */
export function resolveVaultSecretFromEnv(env) {
  let raw = '';
  if (typeof env === 'string') raw = env;
  else if (env && typeof env === 'object') raw = env.keyVaultSecret ?? env.KEY_VAULT_SECRET ?? '';
  if (!String(raw).trim()) raw = process.env.KEY_VAULT_SECRET ?? '';
  return String(raw).trim();
}

function warnNoSecretOnce(action) {
  if (noSecretWarned) return;
  noSecretWarned = true;
  console.warn(`[provider-vault] KEY_VAULT_SECRET kosong — ${action} TANPA enkripsi (fallback polos). providers.json tetap seperti sebelumnya; set env KEY_VAULT_SECRET untuk mengaktifkan vault.`);
}

/** true kalau nilai sudah tersimpan sebagai cipher vault. */
export function isProviderKeyStored(value) {
  if (typeof value !== 'string') return false;
  if (!value.startsWith(PROVIDER_VAULT_PREFIX)) return false;
  // Bentuk 'v1:' + base64url -> payload harus url-safe dan panjang wajar
  // (min iv12+tag16 = 28B -> 38 char base64url). Menjaga key polos yang kebetulan
  // berawalan 'v1:' tidak salah dianggap cipher.
  const payload = value.slice(PROVIDER_VAULT_PREFIX.length);
  return payload.length >= 38 && /^[A-Za-z0-9_-]+$/.test(payload);
}

/** Ambil array api_keys dari satu entri (array atau api_key skalar / api_key_env-less). */
function keysOfEntry(entry) {
  return Array.isArray(entry?.api_keys)
    ? entry.api_keys
    : entry?.api_key != null && entry.api_key !== ''
      ? [entry.api_key]
      : [];
}

/**
 * encryptProviders(list, secret) -> list BARU.
 * `list` boleh array provider, atau objek {providers:[...]} (dipakai beberapa loader).
 * input tidak dimutasi; hanya api_keys[]/api_key yang dienkripsi — field lain persis.
 */
export function encryptProviders(list, secret) {
  if (!Array.isArray(list)) return list;
  if (typeof secret !== 'string' || !secret.trim()) {
    warnNoSecretOnce('api_keys ditulis');
    return list;
  }
  return list.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    const next = { ...entry };
    const keys = keysOfEntry(entry);
    if (Array.isArray(entry.api_keys)) {
      next.api_keys = entry.api_keys.map((k) =>
        typeof k !== 'string' || !k ? k : isProviderKeyStored(k) ? k : encryptKey(k, secret),
      );
      if (typeof next.api_key === 'string' && next.api_key) {
        next.api_key = isProviderKeyStored(next.api_key) ? next.api_key : encryptKey(next.api_key, secret);
      }
    } else if (typeof entry.api_key === 'string' && entry.api_key) {
      next.api_key = isProviderKeyStored(entry.api_key) ? entry.api_key : encryptKey(entry.api_key, secret);
    }
    void keys;
    return next;
  });
}

/**
 * decryptProviders(list, secret) -> list BARU dengan api_keys plaintext.
 * - secret kosong -> passthrough apa adanya (warn sekali).
 * - entri plain dibiarkan (backward compatible dengan file lama).
 * - dekripsi gagal (secret berubah / cipher korup): warn SEKALI per provider,
 *   nilai cipher dibiarkan — tidak crash (gateway tetap boot), tidak dihapus.
 */
export function decryptProviders(list, secret) {
  if (!Array.isArray(list)) return list;
  const s = typeof secret === 'string' ? secret : '';
  if (!s.trim()) {
    warnNoSecretOnce('api_keys dibaca');
    return list;
  }
  return list.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    let touched = false;
    const next = { ...entry };
    const decryptOne = (k, pos) => {
      if (typeof k !== 'string' || !isProviderKeyStored(k)) return k;
      try {
        touched = true;
        return decryptKey(k, s);
      } catch (err) {
        if (!decryptFailWarned) {
          decryptFailWarned = true;
          console.warn(
            `[provider-vault] dekripsi GAGAL untuk provider "${entry?.name ?? '?'}" ${pos}: ${err.message} — nilai dibiarkan apa adanya (cek KEY_VAULT_SECRET sama dengan saat key ditulis)`,
          );
        }
        return k;
      }
    };
    if (Array.isArray(entry.api_keys)) {
      next.api_keys = entry.api_keys.map((k, i) => decryptOne(k, `key #${i}`));
    }
    if (typeof entry.api_key === 'string' && entry.api_key) {
      next.api_key = decryptOne(entry.api_key, 'api_key');
    }
    void touched;
    return next;
  });
}

/**
 * hitungVaultStat(list) -> {providers, keys_total, plain, encrypted, empty}
 * Untuk reporting migrasi / endpoint status (TIDAK membocorkan nilai key).
 */
export function hitungVaultStat(list) {
  const arr = Array.isArray(list) ? list : (list?.providers ?? []);
  let plain = 0;
  let encrypted = 0;
  let empty = 0;
  for (const entry of arr) {
    if (!entry) continue;
    for (const k of keysOfEntry(entry)) {
      if (typeof k !== 'string' || !k) empty++;
      else if (isProviderKeyStored(k)) encrypted++;
      else plain++;
    }
  }
  return { providers: arr.length, keys_total: plain + encrypted + empty, plain, encrypted, empty };
}