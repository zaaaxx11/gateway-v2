/**
 * src/model-context-fetch.js — AUTO-FETCH context window dari `/v1/models` tiap provider.
 *
 * KENAPA:
 *   Client (Hermes, Claude Code, Cline, ...) menentukan context window model dari katalog
 *   provider. Kalau gateway tidak mengiklankannya, client jatuh ke tabel internalnya sendiri dan
 *   model yang tidak ada di tabel sana tampil 256K padahal aslinya 1M. Tabel manual
 *   (config/model-context.json) menutup sebagian celah, tapi harus dirawat terus.
 *
 *   Di sini kita MENARIK sendiri nilainya dari upstream: banyak provider sudah mengiklankan
 *   context window di `/v1/models` (terukur: mistral lewat `max_context_length` 56/56 model,
 *   provider-x lewat `context_length` 73/82 model; nvidia & provider-x tidak mengiklankan apa pun).
 *   Hasilnya di-cache di data/model-context-cache.json lalu diteruskan ke user lewat
 *   `GET /v1/models` (lihat contextLengthFor di model-registry.js).
 *
 * PRINSIP:
 *   - Tidak pernah mengarang. Model/provider yang tidak mengiklankan context tidak masuk cache.
 *   - Best-effort: provider yang gagal di-probe (403/timeout) hanya dicatat errornya.
 *   - Field yang diakui SAMA dengan yang dibaca Hermes (agent/model_metadata.py
 *     _CONTEXT_LENGTH_KEYS) supaya nilai kita pasti terbaca client.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_CONTEXT_CACHE_FILE = join(ROOT, 'data', 'model-context-cache.json');

/** Field context WINDOW, urutan = prioritas. Sengaja cermin _CONTEXT_LENGTH_KEYS Hermes
 *  (ditambah alias yang lazim di aggregator) supaya nilai yang kita baca pasti ikut terbaca. */
const CONTEXT_KEYS = [
  'context_length', 'context_window', 'context_size', 'max_context_length',
  'max_position_embeddings', 'max_model_len', 'max_input_tokens', 'max_sequence_length',
  'max_seq_len', 'n_ctx_train', 'n_ctx', 'ctx_size', 'max_context_tokens', 'context_window_tokens',
];
/** Jalur bersarang yang lazim (OpenRouter: top_provider.context_length; models.dev: limit.context). */
const NESTED_KEYS = [
  ['top_provider', 'context_length'], ['top_provider', 'context_window'],
  ['limit', 'context'], ['limit', 'context_length'],
  ['meta', 'n_ctx'], ['meta', 'n_ctx_train'],
  ['capabilities', 'max_context_length'],
];
const MIN_CTX = 1024;
const MAX_CTX = 10_000_000;

function coerce(v) {
  if (typeof v === 'boolean' || v == null) return null;
  const n = Number(typeof v === 'string' ? v.trim().replace(/,/g, '') : v);
  return Number.isInteger(n) && n >= MIN_CTX && n <= MAX_CTX ? n : null;
}

/** Ambil context window dari satu entri model `/v1/models`, atau null. */
export function extractContext(entry) {
  if (!entry || typeof entry !== 'object') return null;
  for (const k of CONTEXT_KEYS) { const c = coerce(entry[k]); if (c != null) return c; }
  for (const [a, b] of NESTED_KEYS) {
    const o = entry[a];
    if (o && typeof o === 'object') { const c = coerce(o[b]); if (c != null) return c; }
  }
  return null;
}

/**
 * Probe satu provider: GET base_url/v1/models, ambil id → context.
 * Return { ok, url?, count, models: Map<string, number>, error? }.
 */
export async function fetchProviderContexts(provider, { timeoutMs = 20_000, fetchImpl = globalThis.fetch } = {}) {
  const base = String(provider?.base_url ?? '').replace(/\/+$/, '');
  const key = provider?.api_keys?.[0] ?? provider?.api_key ?? '';
  if (!base) return { ok: false, count: 0, models: new Map(), error: 'base_url kosong' };
  let lastErr = null;
  for (const url of [`${base}/v1/models`, `${base}/models`]) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(1000, timeoutMs));
    try {
      const res = await fetchImpl(url, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: ctrl.signal });
      if (!res.ok) { lastErr = new Error(`HTTP ${res.status}`); continue; }
      const payload = await res.json();
      const list = Array.isArray(payload?.data) ? payload.data : (Array.isArray(payload?.models) ? payload.models : []);
      const models = new Map();
      for (const e of list) {
        const id = typeof e === 'string' ? e : e?.id;
        if (!id) continue;
        const ctx = extractContext(e);
        if (ctx != null) models.set(String(id), ctx);
      }
      return { ok: true, url, count: list.length, models };
    } catch (err) {
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, count: 0, models: new Map(), error: String(lastErr?.message ?? lastErr ?? 'probe gagal') };
}

/** Baca cache mentah: { version, updated_at, providers: { name: { fetched_at, ok, error?, models: {id: ctx} } } } */
export function readContextCache(file = DEFAULT_CONTEXT_CACHE_FILE) {
  const target = isAbsolute(String(file)) ? String(file) : join(ROOT, String(file));
  try {
    const raw = JSON.parse(readFileSync(target, 'utf8'));
    if (!raw || typeof raw !== 'object' || typeof raw.providers !== 'object') return { version: 1, updated_at: null, providers: {}, file: target };
    return { version: raw.version ?? 1, updated_at: raw.updated_at ?? null, providers: raw.providers, file: target };
  } catch {
    return { version: 1, updated_at: null, providers: {}, file: target };
  }
}

export function writeContextCache(doc, file = DEFAULT_CONTEXT_CACHE_FILE) {
  const target = isAbsolute(String(file)) ? String(file) : join(ROOT, String(file));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(doc, null, 2) + '\n');
  return target;
}

/** Apakah cache perlu di-refresh (belum ada / sudah lewat TTL / diminta paksa). */
export function cacheIsStale(doc, { ttlMs = 6 * 3600_000, now = Date.now() } = {}) {
  const at = doc?.updated_at ? Date.parse(doc.updated_at) : NaN;
  if (!Number.isFinite(at)) return true;
  return (now - at) >= ttlMs;
}

/**
 * Refresh cache untuk semua provider enabled. Provider yang tidak mengiklankan context
 * tetap dicatat (ok:true, models:{}) supaya terlihat "sudah dicek" bukan "gagal".
 */
export async function refreshContextCache(list = [], {
  file = DEFAULT_CONTEXT_CACHE_FILE, ttlMs = 6 * 3600_000, force = false,
  timeoutMs = 20_000, now = Date.now(), fetchImpl = globalThis.fetch,
} = {}) {
  const prev = readContextCache(file);
  if (!force && !cacheIsStale(prev, { ttlMs, now })) {
    return { refreshed: false, reason: 'cache masih segar', updated_at: prev.updated_at, providers: prev.providers };
  }
  const enabled = (list ?? []).filter((p) => p && p.enabled !== false);
  const results = await Promise.allSettled(enabled.map(async (p) => {
    const r = await fetchProviderContexts(p, { timeoutMs, fetchImpl });
    return [p.name, r];
  }));
  const providers = { ...(prev.providers ?? {}) };
  let totalModels = 0;
  for (const [i, res] of results.entries()) {
    const name = enabled[i].name;
    if (res.status !== 'fulfilled') {
      providers[name] = { fetched_at: new Date(now).toISOString(), ok: false, error: String(res.reason?.message ?? res.reason), models: providers[name]?.models ?? {} };
      continue;
    }
    const [, r] = res.value;
    const models = r.ok ? Object.fromEntries(r.models) : (providers[name]?.models ?? {});
    totalModels += Object.keys(models).length;
    providers[name] = { fetched_at: new Date(now).toISOString(), ok: r.ok, count: r.count, error: r.error, models };
  }
  const doc = { version: 1, updated_at: new Date(now).toISOString(), providers };
  writeContextCache(doc, file);
  return { refreshed: true, updated_at: doc.updated_at, providers, totalModels };
}

/** Provider mana saja yang mengiklankan context (untuk laporan/diagnostik). */
export function contextCoverage(file = DEFAULT_CONTEXT_CACHE_FILE) {
  const doc = readContextCache(file);
  const out = [];
  for (const [name, p] of Object.entries(doc.providers ?? {})) {
    out.push({ provider: name, ok: !!p.ok, advertised: Object.keys(p.models ?? {}).length, count: p.count ?? null, error: p.error ?? null, fetched_at: p.fetched_at ?? null });
  }
  return { updated_at: doc.updated_at, providers: out };
}
