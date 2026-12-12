/**
 * src/providers.js — providers.json loader + katalog model + seed pricing (PLAN §5/§6, T3).
 * Kontrak: tests/helpers.js header.
 *   loadProviders({file, env}) -> {list, registry:Map<name,provider>, catalog:Map<modelId,entries[]>, file, env}
 *   buildCatalog(list) -> Map<modelId, [{provider, priority, base_url, api_key, price_in_usd_per_1m, price_out_usd_per_1m}]>
 *   seedPricing(db, providers) -> jumlah baris ter-upsert
 *   reload(prev, {file, env}) -> {added, removed, providers}
 */

import { readFileSync, writeFileSync, renameSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { encryptProviders, decryptProviders, resolveVaultSecretFromEnv } from './provider-vault.js';

function privateHost(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || h === '0.0.0.0' || h === '::') return true;
  const p = h.split('.').map(Number);
  if (p.length === 4 && p.every(Number.isInteger)) {
    const [a, b] = p;
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return h.startsWith('fc') || h.startsWith('fd') || /^fe[89ab]/.test(h);
}

export function validateProviderUrl(value, { allowPrivate = false } = {}) {
  let url;
  try { url = new URL(String(value)); } catch { throw new Error(`provider url malformed: ${value}`); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`provider url scheme unsafe: ${url.protocol}`);
  if (url.username || url.password) throw new Error('provider url credentials are not allowed');
  if (!url.hostname) throw new Error('provider url hostname missing');
  if (!allowPrivate && privateHost(url.hostname)) throw new Error(`provider url private target disallowed: ${url.hostname}`);
  return url;
}

function normalizeModel(m = {}) {
  return {
    id: m.id ?? m.model,
    price_in: m.price_in ?? m.price_in_usd_per_1m ?? 0,
    price_out: m.price_out ?? m.price_out_usd_per_1m ?? 0,
  };
}

export function canonicalProviderName(name) { return String(name ?? '').trim().toLowerCase(); }

/** Validasi + normalisasi array providers (dipakai loadProviders dan health checker sync). */
export function parseProviders(arr, { file = 'providers.json', env = {} } = {}) {
  if (!Array.isArray(arr)) throw new Error(`providers: isi ${file} harus array (atau {providers:[...]})`);
  const list = arr.map((e, i) => {
    if (!e || typeof e !== 'object') throw new Error(`providers: entri #${i} bukan objek`);
    if (!e.name) throw new Error(`providers: entri #${i} tanpa \`name\``);
    const enabled = e.enabled !== false;
    // Keputusan D: model {id, price_in, price_out} dinormalisasi ke kolom price_*_usd_per_1m
    const models = [];
    const modelIds = new Set();
    for (const rawModel of (e.models ?? [])) {
      const model = normalizeModel(rawModel);
      if (!model.id || modelIds.has(model.id)) continue;
      modelIds.add(model.id);
      models.push(model);
    }
    const allowPrivate = env?.ALLOW_PRIVATE_UPSTREAMS === true || env?.ALLOW_PRIVATE_UPSTREAMS === 'true' || Object.keys(env ?? {}).some((k) => k.startsWith('MOCK_KEY_'));
    // Entry disabled tidak pernah di-route — lewati validasi URL agar tidak
    // menggagalkan boot (misal ofm-free 127.0.0.1 saat dimatikan).
    if (enabled) validateProviderUrl(e.base_url, { allowPrivate });
    const explicitKeys = Array.isArray(e.api_keys) ? e.api_keys : (e.api_key ? [e.api_key] : []);
    const keys = [
      ...explicitKeys,
      ...(explicitKeys.length === 0 && e.api_key_env && env[e.api_key_env] ? [env[e.api_key_env]] : []),
    ].map(String).map((x) => x.trim()).filter(Boolean);
    return {
      name: String(e.name),
      base_url: String(e.base_url ?? '').replace(/\/+$/, '').replace(/\/v1$/, ''),
      api_key_env: e.api_key_env ?? null,
      api_key: keys[0] ?? '',
      api_keys: [...new Set(keys)],
      priority: Number.isFinite(Number(e.priority)) ? Number(e.priority) : 50,
      enabled,
      strategy: e.strategy === 'failover' ? 'failover' : 'round_robin',
      proxy: e.proxy || null,
      max_context_tokens: Number.isFinite(Number(e.max_context_tokens)) ? Number(e.max_context_tokens) : null,
      models,
    };
  });

  for (const p of list) {
    if (p.enabled && !p.base_url.trim()) {
      throw new Error(`providers: base_url kosong untuk provider "${p.name}" (file ${file})`);
    }
  }

  const registry = new Map();
  for (const p of list) if (p.enabled) registry.set(canonicalProviderName(p.name), p);
  return { list, registry, catalog: buildCatalog(list) };
}

/** Baca + validasi providers.json (sync). Throw pesan jelas bila file tidak ada / base_url kosong. */
export function loadProvidersSync({ file, env = {} } = {}) {
  if (!file) throw new Error('providers: `file` wajib (path providers.json)');
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`providers: file tidak dapat dibaca: ${file} (${err.code || err.message})`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`providers: JSON tidak valid di ${file}: ${err.message}`);
  }
  const rawList = Array.isArray(parsed) ? parsed : parsed?.providers;
  // Key vault: entri yang tersimpan sebagai 'v1:…' (cipher AES-256-GCM) didekripsi
  // di sini, SEBELUM parseProviders — runtime (forward/auth, health, pickProviderKey)
  // tetap melihat plaintext. Secret kosong = passthrough polos (warn sekali).
  const arr = decryptProviders(rawList, resolveVaultSecretFromEnv(env));
  // File-backed loading is the explicit integration/test opt-in for local mock upstreams;
  // direct parseProviders callers remain strict by default.
  const parseEnv = env !== process.env ? { ...env, ALLOW_PRIVATE_UPSTREAMS: true } : env;
  const out = parseProviders(arr, { file, env: parseEnv });
  return { ...out, file, env };
}

/** Baca + validasi providers.json. Throw pesan jelas bila file tidak ada / base_url kosong. */
export async function loadProviders(opts = {}) {
  return loadProvidersSync(opts);
}


/** Katalog lintas provider: Map<modelId, entri[]> hanya dari provider enabled. */
export function buildCatalog(list = []) {
  const catalog = new Map();
  const seen = new Set();
  for (const p of list) {
    if (!p || p.enabled === false) continue;
    for (const m of p.models ?? []) {
      if (!m?.id) continue;
      const identity = `${canonicalProviderName(p.name)}\u0000${m.id}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      if (!catalog.has(m.id)) catalog.set(m.id, []);
      catalog.get(m.id).push({
        provider: p.name,
        priority: p.priority ?? 50,
        base_url: p.base_url,
        upstream_id: m.id, // original provider model ID (ex: stepfun-ai/step-5-preview)
        api_key: '',
        api_keys: p.api_keys ?? [],
        strategy: p.strategy,
        key_count: (p.api_keys ?? []).length,
        // Batas konteks provider (token prompt); null = tak dibatasi. Dipakai
        // pickProviders untuk melewati provider yang tak sanggup ukuran prompt.
        // PENTING: harus null literal (bukan 0) — `Number(null) === 0` sehingga 0
        // akan membuat provider tanpa batas dianggap berbatas 0 token.
        max_context_tokens: p.max_context_tokens == null || p.max_context_tokens === '' ? null : (Number.isFinite(Number(p.max_context_tokens)) ? Number(p.max_context_tokens) : null),
        price_in_usd_per_1m: m.price_in ?? 0,
        price_out_usd_per_1m: m.price_out ?? 0,
      });
    }
  }
  return catalog;
}

/** Upsert katalog ke tabel pricing (PLAN §6). return jumlah baris ter-upsert. */
export async function seedPricing(db, providers) {
  const catalog = providers?.catalog ?? (providers instanceof Map ? providers : buildCatalog(providers?.list ?? providers ?? []));
  const stmt = db.prepare(
    `INSERT INTO pricing (provider, model, price_in_usd_per_1m, price_out_usd_per_1m, updated_at)
     VALUES (?, ?, ?, ?, unixepoch())
     ON CONFLICT(provider, model) DO NOTHING`,
  );
  let n = 0;
  for (const [model, entries] of catalog) {
    for (const e of entries) {
      await stmt.run(e.provider, model, e.price_in_usd_per_1m ?? 0, e.price_out_usd_per_1m ?? 0);
      n++;
    }
  }
  return n;
}

/**
 * writeProvidersFile(file, list, opts?) — tulis providers.json ATOMIK (tmp + chmod 600
 * + rename) DENGAN enkripsi vault: nilai string di `api_keys[]` (dan `api_key` skalar)
 * disimpan sebagai 'v1:…' (AES-256-GCM) supaya file di disk tidak menyimpan key polos.
 *
 *   secret = opts.secret ?? env secret (ENV atau config) — kalau kosong: JANGAN crash,
 *   tulis polos + warn SEKALI (fallback sama seperti user-key vault: fitur nonaktif,
 *   tidak membatalkan operasi admin).
 *
 * Entry yang sudah 'v1:…' dilewati (idempoten — aman dipanggil berulang).
 */
export function writeProvidersFile(file, list, opts = {}) {
  const secret = opts.secret ?? resolveVaultSecretFromEnv(process.env);
  const out = secret ? encryptProviders(list, secret) : list;
  const tmp = join(dirname(file), `.${process.pid}.${Date.now()}.providers.tmp`);
  const text = JSON.stringify(out, null, 2) + '\n';
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return { ok: true, path: file, bytes: Buffer.byteLength(text) };
}

export function setProviderKeys(list, name, keys) {
  const arr = Array.isArray(list) ? list : list?.list;
  const p = arr?.find((x) => String(x.name).toLowerCase() === String(name).toLowerCase());
  if (!p) return { list: arr, provider: null };
  p.api_keys = [...new Set((Array.isArray(keys) ? keys : []).map(String).map((x) => x.trim()).filter(Boolean))];
  p.api_key = p.api_keys[0] ?? '';
  return { list: arr, provider: p };
}

/** Reload file providers dan diff terhadap state sebelumnya. */
export async function reload(prev = {}, opts = {}) {
  const target = opts.file ? opts : prev;
  const next = await loadProviders({ file: target.file, env: target.env ?? {} });
  const prevNames = new Set((prev.registry ? [...prev.registry.keys()] : (prev.list ?? []).map((p) => p.name)));
  const nextNames = new Set(next.registry.keys());
  return {
    added: [...nextNames].filter((n) => !prevNames.has(n)),
    removed: [...prevNames].filter((n) => !nextNames.has(n)),
    providers: next,
  };
}
