/**
 * src/model-registry.js — SINGLE SOURCE OF TRUTH for model management.
 * MERGED from: model-alias.js + model-unified.js + key-scope.js + channel-groups.js
 * 
 * RESPONSIBILITIES:
 *   1. Canonicalization — strip provider prefix + free suffix + case normalize
 *   2. Alias resolution — model-aliases.json → canonical ↔ aliases
 *   3. Group scope — channel-groups.json → group membership
 *   4. Dedup — buildUnified: 1 canonical row = multi-provider routes
 *   5. Key enforcement — keyAllowsModel checks group/list scope
 *   6. Display — buildRaw (per-provider), buildDisplayModels (toggle), search filter
 *   7. Persistence — writeAliasDoc, writeGroupDoc (atomic write)
 */

import { readFileSync, writeFileSync, renameSync, chmodSync, existsSync } from 'node:fs';
import { join, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
// Auto-fetch context window dari /v1/models tiap provider (dipakai autoContextIndex).
import { readContextCache, DEFAULT_CONTEXT_CACHE_FILE } from './model-context-fetch.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_ALIASES_FILE = join(ROOT, 'config', 'model-aliases.json');
export const DEFAULT_GROUPS_FILE   = join(ROOT, 'config', 'channel-groups.json');

// ═══════════════════════════════════════════════════════════════
// 1. ID NORMALISATION (from model-alias.js)
// ═══════════════════════════════════════════════════════════════

/** Strip trailing :free or -free (case-insensitive). */
export function stripFreeSuffix(id) {
  const s = String(id ?? '').trim();
  if (/[:-]free$/i.test(s)) return s.slice(0, -5);
  return s;
}

/** Remove provider prefix: "TBH/foo" → "foo". */
export function baseId(id) {
  const s = String(id ?? '').trim();
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

/** Universal dedup key: lowercase, no prefix, no free suffix. v4 != v4.1 (STRICT). */
export function canonicalKey(id) {
  return stripFreeSuffix(baseId(id)).toLowerCase();
}

// ═══════════════════════════════════════════════════════════════
// 2. MODEL PARSING (from model-unified.js)
// ═══════════════════════════════════════════════════════════════

const VER_RE = /^v?\d+(\.\d+)*$/i;
const EMBED_RE = /^([a-z]+)(\d+(\.\d+)*)$/i;
const GEN_RE = /^[a-z]\d$/i;

/** Parse model ID into {nama_model, version_model, keterangan_model[]}. */
export function parseModelParts(id) {
  const raw = String(id ?? '').trim();
  const base = baseId(raw);
  const stripped = stripFreeSuffix(base);
  const free = stripped !== base;
  const tokens = stripped.split(/[/-]+/).map(t => t.trim()).filter(Boolean);
  if (!tokens.length) return { nama_model: '', version_model: '', keterangan_model: free ? ['free'] : [] };
  if (tokens.length === 1) {
    return { nama_model: tokens[0].toLowerCase(), version_model: '', keterangan_model: free ? ['free'] : [] };
  }
  let first = tokens[0].toLowerCase(), version = '';
  const m0 = tokens[0].match(EMBED_RE);
  if (m0) { first = m0[1].toLowerCase(); version = m0[2].toLowerCase(); }
  const ket = [];
  // Version dinormalisasi: awalan 'v' dibuang supaya 'v4.1' dan '4.1' identik
  // (sebelumnya deepseek-v4.1-flash -> 'v4.1' tapi glm-5.2 -> '5.2': inkonsisten,
  // bikin pembanding version di filter group meleset).
  const normVer = (v) => String(v).toLowerCase().replace(/^v(?=\d)/, '');
  if (version) version = normVer(version);
  // Token angka yang LANGSUNG mengikuti version adalah minor/patch versi yang sama:
  // mistral-large-4-0 -> 4.0, mistral-medium-3-5 -> 3.5, claude-opus-5-5-fast -> 5.5.
  // Dibatasi maksimal 2 digit: tahun/tanggal & ukuran (2506, 1017, 2604) TIDAK dilipat,
  // dan tetap muncul sebagai keterangan.
  let prevWasVersion = !!m0;
  for (const t of tokens.slice(m0 ? 0 : 1)) {
    if (m0 && t === tokens[0]) continue;
    const low = t.toLowerCase();
    // Version yang nempel di token non-pertama: 'm3.1' (MiniMax M3.1), 'k2.7' (Kimi K2.7),
    // 'm3' (MiniMax M3), 'k3' (Kimi K3). Huruf depan = penanda seri yang sudah tersirat oleh
    // nama model, jadi dibuang dan hanya angkanya yang jadi version. Dicek SEBELUM VER_RE/GEN_RE
    // supaya 'm3' tidak tertangkap GEN_RE dan tersimpan sebagai version 'm3' (inkonsisten dengan
    // 'm3.1' yang menghasilkan '3.1'). Token berakhiran huruf ('a52b', '30b', '8x22b', '31b')
    // TIDAK match karena regex di-anchor ke akhir.
    if (!version && /^[a-z](\d+(?:\.\d+)*)$/i.test(t)) { version = normVer(t.slice(1)); prevWasVersion = true; continue; }
    if (!version && (VER_RE.test(t) || GEN_RE.test(t))) { version = normVer(low); prevWasVersion = true; continue; }
    if (version && prevWasVersion && /^\d{1,2}$/.test(t)) { version = `${version}.${low}`; continue; }
    prevWasVersion = false;
    if (!ket.includes(low)) ket.push(low);
  }
  if (free && !ket.includes('free')) ket.push('free');
  return { nama_model: first, version_model: version, keterangan_model: ket };
}

export function modelPartsOf(aliasEntry, fallbackId) {
  const auto = parseModelParts(fallbackId);
  const ket = Array.isArray(aliasEntry?.keterangan_model) && aliasEntry.keterangan_model.length
    ? aliasEntry.keterangan_model.map(x => String(x ?? '').trim().toLowerCase()).filter(Boolean)
    : auto.keterangan_model;
  return {
    nama_model: (typeof aliasEntry?.nama_model === 'string' && aliasEntry.nama_model.trim())
      ? aliasEntry.nama_model.trim().toLowerCase().slice(0, 40) : auto.nama_model,
    version_model: (typeof aliasEntry?.version_model === 'string' && aliasEntry.version_model.trim())
      ? aliasEntry.version_model.trim().slice(0, 20) : auto.version_model,
    keterangan_model: ket,
  };
}

// ═══════════════════════════════════════════════════════════════
// 3. ALIAS LOADING (from model-alias.js + model-unified.js)
// ═══════════════════════════════════════════════════════════════

let aliasCache = null;
let groupCache = null;

function readJsonDoc(file, fallback) {
  try { if (!existsSync(file)) return fallback; return JSON.parse(readFileSync(file, 'utf8')); }
  catch { return fallback; }
}

function buildAliasMaps(raw) {
  const a2c = new Map(), c2a = new Map();
  for (const [canonical, def] of Object.entries(raw?.models ?? {})) {
    const aliases = Array.isArray(def?.aliases) ? def.aliases : [];
    c2a.set(canonical, [canonical, ...aliases]);
    if (!a2c.has(canonical)) a2c.set(canonical, canonical);
    for (const a of aliases) {
      if (!a || (a2c.has(a) && a2c.get(a) !== canonical)) continue;
      a2c.set(a, canonical);
    }
  }
  return { aliasToCanonical: a2c, canonicalToAliases: c2a };
}

export function loadAliases(file) {
  const target = file ? join(ROOT, file) : DEFAULT_ALIASES_FILE;
  if (aliasCache && !file) return aliasCache;
  const raw = readJsonDoc(target, null);
  if (!raw?.models) {
    aliasCache = { version: 0, models: {}, display_order: [], hide_legacy: false,
                   aliasToCanonical: new Map(), canonicalToAliases: new Map() };
    return aliasCache;
  }
  const maps = buildAliasMaps(raw);
  aliasCache = { version: raw.version ?? 1, description: raw.description ?? '',
                 models: raw.models, display_order: Array.isArray(raw.display_order) ? raw.display_order : Object.keys(raw.models),
                 hide_legacy: !!raw.hide_legacy, ...maps };
  return aliasCache;
}
export function reloadAliases() { aliasCache = null; return loadAliases(); }

export function resolveAliasesFile(cfg = {}) {
  const v = cfg.aliasesFile ?? cfg.aliasFile ?? DEFAULT_ALIASES_FILE;
  return isAbsolute(String(v)) ? String(v) : join(ROOT, String(v));
}
export function resolveGroupsFile(cfg = {}) {
  const v = cfg.groupsFile ?? cfg.groupFile ?? DEFAULT_GROUPS_FILE;
  return isAbsolute(String(v)) ? String(v) : join(ROOT, String(v));
}

/** Load alias doc (fresh, no cache) for admin endpoints. */
export function loadAliasDoc(file = DEFAULT_ALIASES_FILE) {
  const raw = readJsonDoc(file, null);
  if (!raw?.models) return { file, version: 0, models: {}, display_order: [], hide_legacy: false,
                             aliasToCanonical: new Map(), canonicalToAliases: new Map() };
  const maps = buildAliasMaps(raw);
  return { file, version: raw.version ?? 1, description: raw.description ?? '',
           models: raw.models, display_order: Array.isArray(raw.display_order) ? raw.display_order : Object.keys(raw.models),
           hide_legacy: !!raw.hide_legacy, ...maps };
}

export function canonicalOfDoc(doc, modelId) {
  const id = String(modelId ?? '').trim(); if (!id) return id;
  const maps = doc ?? { aliasToCanonical: new Map(), canonicalToAliases: new Map() };
  if (maps.canonicalToAliases.has(id)) return id;
  if (maps.aliasToCanonical.has(id)) return maps.aliasToCanonical.get(id);
  const base = baseId(id);
  if (base !== id) {
    if (maps.canonicalToAliases.has(base)) return base;
    if (maps.aliasToCanonical.has(base)) return maps.aliasToCanonical.get(base);
  }
  const lower = base.toLowerCase();
  for (const [can] of maps.canonicalToAliases) if (can.toLowerCase() === lower) return can;
  for (const [alias, can] of maps.aliasToCanonical) if (alias.toLowerCase() === lower) return can;
  const stripped = stripFreeSuffix(base);
  if (stripped !== base) {
    if (maps.canonicalToAliases.has(stripped)) return stripped;
    if (maps.aliasToCanonical.has(stripped)) return maps.aliasToCanonical.get(stripped);
    const sl = stripped.toLowerCase();
    for (const [can] of maps.canonicalToAliases) if (can.toLowerCase() === sl) return can;
    for (const [alias, can] of maps.aliasToCanonical) if (stripFreeSuffix(alias).toLowerCase() === sl) return can;
  }
  return id;
}

export function canonicalOf(modelId) {
  return canonicalOfDoc(loadAliases(), modelId);
}

export function aliasesOf(canonical) {
  const cfg = loadAliases();
  return cfg.canonicalToAliases.get(canonical) ?? [canonical];
}

export function isDisplayModel(modelId) {
  return loadAliases().canonicalToAliases.has(canonicalOf(modelId));
}

export function resolveEntries(catalog, modelId) {
  if (!catalog?.get) return [];
  const canonical = canonicalOf(modelId);
  const cfg = loadAliases();
  const hasMapping = cfg.canonicalToAliases.has(canonical) || cfg.aliasToCanonical.has(modelId) || cfg.aliasToCanonical.has(canonical);
  let ids = cfg.canonicalToAliases.has(canonical) ? aliasesOf(canonical) : [modelId];
  if (!hasMapping) { const st = stripFreeSuffix(modelId); ids = [modelId]; if (st !== modelId && st !== canonical) ids.push(st); }
  ids = [...new Set(ids)];
  const want = new Set();
  for (const aid of ids) { const b = baseId(aid).toLowerCase(); want.add(b); const s = stripFreeSuffix(baseId(aid)).toLowerCase(); if (s !== b) want.add(s); }
  want.add(baseId(modelId).toLowerCase());
  const out = [], seen = new Set();
  for (const key of catalog.keys()) {
    const entries = catalog.get(key); if (!entries?.length) continue;
    const nk = baseId(key).toLowerCase(), nks = stripFreeSuffix(baseId(key)).toLowerCase();
    if (!want.has(nk) && !want.has(nks) && key !== modelId && !ids.includes(key)) continue;
    for (const e of entries) {
      const ck = `${e.provider}\0${key}`; if (seen.has(ck)) continue; seen.add(ck);
      out.push({ ...e, upstream_id: key, canonical });
    }
  }
  if (!out.length) { const d = catalog.get(modelId) ?? catalog.get(stripFreeSuffix(modelId)); if (d?.length) for (const e of d) out.push({ ...e, upstream_id: modelId, canonical: modelId }); }
  return out;
}

export function filterDisplay(data) {
  const cfg = loadAliases();
  if (!cfg.hide_legacy && !cfg.display_order.length) return data;
  const groups = new Map(), pass = [];
  for (const m of data) {
    const can = canonicalOf(m.id);
    if (!cfg.canonicalToAliases.has(can)) { pass.push(m); continue; }
    if (cfg.hide_legacy && !cfg.canonicalToAliases.has(can)) continue;
    if (!groups.has(can)) groups.set(can, []);
    groups.get(can).push(m);
  }
  let keep = cfg.hide_legacy ? pass.filter(m => cfg.canonicalToAliases.has(canonicalOf(m.id))) : pass;
  const out = [...keep];
  for (const [can, arr] of groups) {
    const alive = arr.some(x => x.alive === true || x.status === 'alive');
    const lats = arr.filter(x => (x.alive || x.status === 'alive') && Number.isFinite(x.latency_ms)).map(x => x.latency_ms);
    const best = [...arr].sort((a, b) => Number(b.alive) - Number(a.alive) || (a.latency_ms ?? 1e9) - (b.latency_ms ?? 1e9))[0];
    out.push({ object: 'model', id: can, provider: best.provider, alive,
               status: alive ? 'alive' : (arr.every(x => x.status === 'dead') ? 'dead' : 'unknown'),
               latency_ms: lats.length ? Math.min(...lats) : null,
               last_check_at: Math.max(...arr.map(x => x.last_check_at ?? 0)),
               price_in: arr.find(x => x.price_in != null)?.price_in ?? 0,
               price_out: arr.find(x => x.price_out != null)?.price_out ?? 0,
               _routes: arr.length, _providers: [...new Set(arr.map(x => x.provider))] });
  }
  const order = new Map(cfg.display_order.map((id, i) => [id, i]));
  out.sort((a, b) => { const ai = order.get(a.id) ?? 999, bi = order.get(b.id) ?? 999; if (ai !== bi) return ai - bi; return a.id.localeCompare(b.id); });
  return out;
}

// ═══════════════════════════════════════════════════════════════
// 4. WRITE ALIAS/GROUP (atomic) (from model-unified.js)
// ═══════════════════════════════════════════════════════════════

export function writeAliasDoc(file, doc) {
  const next = { version: (Number(doc?.version) || 0) + 1, description: String(doc?.description ?? ''),
                 models: { ...(doc?.models ?? {}) }, display_order: [...(doc?.display_order ?? [])], hide_legacy: !!doc?.hide_legacy };
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  chmodSync(tmp, 0o600); renameSync(tmp, file);
  return loadAliasDoc(file);
}

export function loadGroupDoc(file = DEFAULT_GROUPS_FILE) {
  const raw = readJsonDoc(file, null);
  if (!raw?.groups) return { file, version: 0, description: '', groups: {} };
  return { file, version: raw.version ?? 1, description: raw.description ?? '', groups: raw.groups };
}

export function writeGroupDoc(file, doc) {
  const next = { version: (Number(doc?.version) || 0) + 1, description: String(doc?.description ?? ''),
                 groups: { ...(doc?.groups ?? {}) } };
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  chmodSync(tmp, 0o600); renameSync(tmp, file);
  return loadGroupDoc(file);
}

export function loadGroups(file) {
  if (groupCache && !file) return groupCache;
  const target = file ? join(ROOT, file) : DEFAULT_GROUPS_FILE;
  const raw = readJsonDoc(target, null);
  groupCache = raw?.groups ? { version: raw.version ?? 1, description: raw.description ?? '', groups: raw.groups } : { version: 0, groups: {} };
  return groupCache;
}
export function reloadGroups() { groupCache = null; return loadGroups(); }

export function getGroup(name) {
  const g = loadGroups(); if (!name) return null;
  const key = String(name).trim().toLowerCase();
  for (const [k, v] of Object.entries(g.groups)) if (k.toLowerCase() === key) return { name: k, ...v };
  return null;
}

export function filterByGroup(data, groupName) {
  const grp = getGroup(groupName); if (!grp) return data;
  const allow = new Set((grp.models ?? []).map(String));
  const max = Number(grp.max_models) || 30;
  let filtered = data.filter(m => allow.has(m.id));
  if (!filtered.length) { const strip = s => String(s).replace(/[:-]free$/i, ''); filtered = data.filter(m => allow.has(strip(m.id)) || [...allow].some(a => strip(a) === strip(m.id))); }
  if (filtered.length > max) filtered = filtered.slice(0, max);
  const order = new Map((grp.models ?? []).map((id, i) => [id, i]));
  filtered.sort((a, b) => (order.get(a.id) ?? 999) - (order.get(b.id) ?? 999) || a.id.localeCompare(b.id));
  return filtered;
}

export function listGroups() { return Object.keys(loadGroups().groups); }

// ═══════════════════════════════════════════════════════════════
// 4.5. AUTO-GENERATE ALIASES from catalog (vendor prefix → canonical)
// ═══════════════════════════════════════════════════════════════

/** Scan catalog for vendor-prefixed models and auto-add canonical→upstream
 *  mappings to model-aliases.json. Only adds NEW entries — never removes.
 *  Returns {added: number, total: number}. */
export function autoGenerateAliases(catalog, aliasFile = DEFAULT_ALIASES_FILE) {
  const doc = loadAliasDoc(aliasFile);
  const existing = new Map(doc.canonicalToAliases);
  let added = 0;

  for (const key of catalog.keys()) {
    if (!key.includes('/')) continue; // skip non-prefixed ids
    const canonical = canonicalKey(key); // stripped, lowercase
    if (canonical === key.toLowerCase()) continue; // same, no prefix
    if (existing.has(canonical)) {
      // already mapped — just ensure alias exists
      const aliases = existing.get(canonical);
      if (!aliases.includes(key)) {
        aliases.push(key);
        added++;
      }
    } else {
      // new canonical: create entry
      existing.set(canonical, [canonical, key]);
      added++;
    }
  }

  if (!added) return { added: 0, total: catalog.size };

  // Rebuild models dict
  const models = {};
  for (const [can, aliases] of existing) {
    if (aliases.length <= 1) continue; // only canonical, no aliases
    models[can] = { aliases: aliases.filter(a => a !== can) };
  }

  // Write atomically
  const next = {
    version: (Number(doc.version) || 0) + 1,
    description: doc.description || 'Auto-generated from provider catalog',
    models: { ...doc.models, ...models },
    display_order: doc.display_order || [],
    hide_legacy: doc.hide_legacy || false,
  };
  const tmp = `${aliasFile}.tmp-auto-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, aliasFile);

  // Bust cache
  aliasCache = null;
  return { added, total: catalog.size };
}

// ═══════════════════════════════════════════════════════════════
// 5. UNIFIED + RAW BUILDERS (from model-unified.js)
// ═══════════════════════════════════════════════════════════════

export function providerLiveness(health, name) {
  try {
    const st = health?.stateFor?.(name) ?? {};
    const alive = st.status === 'alive' || st.alive === true;
    return { alive, status: st.status ?? (alive ? 'alive' : 'unknown'), latency_ms: Number.isFinite(Number(st.latency_ms)) ? Number(st.latency_ms) : null };
  } catch { return { alive: false, status: 'unknown', latency_ms: null }; }
}

function isOff(overlay, id) { try { return overlay?.get?.(id)?.enabled === false; } catch { return false; } }

export function buildUnified(catalog, opts = {}) {
  const { health, overlay = new Map(), aliasDoc, sort = 'providers' } = opts;
  const groups = new Map();
  if (catalog?.forEach) for (const [upId, entries] of catalog) {
    // Group key: alias-aware canonical if aliasDoc maps it, else raw canonicalKey.
    // This merges provider-x-01/stepfun/stepfun-5-preview -> step-5-preview when aliased.
    let k = canonicalKey(upId);
    if (aliasDoc) {
      const c0 = canonicalOfDoc(aliasDoc, upId);
      if (aliasDoc.canonicalToAliases.has(c0)) k = canonicalKey(c0);
    }
    if (!groups.has(k)) groups.set(k, { key: k, members: [] });
    for (const e of (entries ?? [])) groups.get(k).members.push({ upstream_id: upId, entry: e });
  }
  const rows = [];
  for (const g of groups.values()) {
    let disp = g.key, curated = false;
    if (aliasDoc) { const c0 = canonicalOfDoc(aliasDoc, g.members[0]?.upstream_id); if (aliasDoc.canonicalToAliases.has(c0)) { disp = c0; curated = true; } }
    const providers = [...new Set(g.members.map(m => m.entry.provider))];
    const upstream_ids = {}; for (const m of g.members) upstream_ids[m.entry.provider] = m.upstream_id;
    let alive = false, latency = null;
    for (const p of providers) { const lv = providerLiveness(health, p); if (lv.alive) { alive = true; latency = latency == null ? lv.latency_ms : Math.min(latency, lv.latency_ms ?? 1e9); } }
    const off = isOff(overlay, disp) || g.members.every(m => isOff(overlay, m.upstream_id));
    const first = g.members[0]?.entry ?? {}, aliasPrice = aliasDoc?.models?.[disp] ?? {};
    const parts = modelPartsOf(aliasPrice, disp);
    const ctx = resolveContext(disp);
    rows.push({ id: disp, canonical: disp, display_name: aliasPrice.display_name ?? disp,
                nama_model: parts.nama_model, version_model: parts.version_model, keterangan_model: parts.keterangan_model,
                context_length: ctx?.context_length ?? null, context_source: ctx?.source ?? null,
                enabled: !off, curated, providers, provider_count: providers.length, routes: g.members.length, upstream_ids,
                price_in: first.price_in_usd_per_1m ?? first.price_in ?? aliasPrice.price_in ?? 0,
                price_out: first.price_out_usd_per_1m ?? first.price_out ?? aliasPrice.price_out ?? 0,
                alive, latency_ms: latency });
  }
  rows.sort(sort === 'name' ? (a, b) => a.id.localeCompare(b.id) : (a, b) => (b.provider_count - a.provider_count) || (Number(b.alive) - Number(a.alive)) || a.id.localeCompare(b.id));
  return rows;
}

export function buildRaw(list = [], opts = {}) {
  const { health, catalog, aliasDoc, resolveFn } = opts;
  return (list ?? []).filter(p => p?.enabled !== false).map(p => {
    const lv = providerLiveness(health, p.name);
    const models = (p.models ?? []).map(m => {
      const id = m?.id ?? m?.model; let routes = 0, canonical = id;
      try { if (typeof resolveFn === 'function') { const r = resolveFn(id) ?? []; routes = r.length; if (r.length) canonical = r[0].canonical ?? id; } } catch {}
      let curated = false; if (aliasDoc) { const c = canonicalOfDoc(aliasDoc, id); curated = aliasDoc.canonicalToAliases.has(c); if (routes > 0 && canonical === id && curated) canonical = c; }
      const parts = parseModelParts(id);
      return { id, canonical, curated, nama_model: parts.nama_model, version_model: parts.version_model, keterangan_model: parts.keterangan_model,
               alive: lv.alive, latency_ms: lv.latency_ms, price_in: m?.price_in ?? m?.price_in_usd_per_1m ?? 0,
               price_out: m?.price_out ?? m?.price_out_usd_per_1m ?? 0, mismatch: routes === 0 };
    });
    return { name: p.name, base_url: p.base_url, enabled: p.enabled !== false, strategy: p.strategy ?? 'round_robin',
             priority: p.priority ?? 50, alive: lv.alive, status: lv.status, latency_ms: lv.latency_ms,
             model_count: models.length, keys_total: (p.api_keys ?? (p.api_key ? [p.api_key] : [])).length, models };
  });
}

export function applyAliasChanges(doc, { renames = [], display_order = null } = {}) {
  const next = { ...doc, models: { ...(doc?.models ?? {}) }, display_order: [...(doc?.display_order ?? [])] };
  let touched = false;
  const findKey = id => {
    if (Object.hasOwn(next.models, id)) return id;
    const k = canonicalKey(id); for (const dk of Object.keys(next.models)) if (canonicalKey(dk) === k) return dk;
    return null;
  };
  for (const r of renames) {
    if (!r?.id?.trim()) continue;
    const id = r.id.trim();
    if (r.remove) { const dk = findKey(id); if (dk) { delete next.models[dk]; next.display_order = next.display_order.filter(x => x !== dk); touched = true; } continue; }
    const hasParts = typeof r.nama_model === 'string' || typeof r.version_model === 'string' || r.keterangan_model !== undefined;
    if (typeof r.display_name === 'string' && r.display_name.trim()) {
      const dk = findKey(id) ?? id; next.models[dk] = { ...(next.models[dk] ?? { aliases: [], price_in: 0, price_out: 0 }), display_name: r.display_name.trim() };
      if (!next.display_order.includes(dk)) next.display_order.push(dk); touched = true;
    } else if (r.add) {
      const dk = findKey(id) ?? id;
      if (!Object.hasOwn(next.models, dk)) { next.models[dk] = { display_name: dk, aliases: [], price_in: 0, price_out: 0 }; next.display_order.push(dk); touched = true; }
    }
    if (hasParts) {
      const dk = findKey(id);
      if (dk) {
        const entry = { ...(next.models[dk] ?? {}) };
        if (typeof r.nama_model === 'string') entry.nama_model = r.nama_model.trim().toLowerCase().slice(0, 40);
        if (typeof r.version_model === 'string') entry.version_model = r.version_model.trim().slice(0, 20);
        if (r.keterangan_model !== undefined) entry.keterangan_model = (Array.isArray(r.keterangan_model) ? r.keterangan_model : []).map(x => String(x ?? '').trim().toLowerCase()).filter(Boolean).slice(0, 12);
        next.models[dk] = entry; touched = true;
      }
    }
  }
  if (Array.isArray(display_order)) {
    const clean = display_order.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim());
    if (clean.length) { next.display_order = [...clean, ...next.display_order.filter(x => !clean.includes(x))]; touched = true; }
  }
  return { doc: next, touched };
}

export function buildDisplayModels({ catalog, overlay = new Map(), toggles = new Map() } = {}) {
  const out = [], seen = new Set();
  const eff = upstreamId => {
    if (toggles.has(upstreamId)) return toggles.get(upstreamId) !== false;
    const k = canonicalKey(upstreamId); for (const [tk, v] of toggles) if (tk !== upstreamId && canonicalKey(tk) === k) return v !== false;
    return overlay?.get?.(upstreamId)?.enabled !== false;
  };
  if (catalog?.forEach) for (const [upId, entries] of catalog) {
    seen.add(upId);
    out.push({ id: upId, enabled: eff(upId), providers: [...new Set((entries ?? []).map(e => e.provider))],
               price_in: entries?.[0]?.price_in_usd_per_1m ?? entries?.[0]?.price_in ?? 0,
               price_out: entries?.[0]?.price_out_usd_per_1m ?? entries?.[0]?.price_out ?? 0 });
  }
  for (const [id, st] of overlay ?? new Map()) { if (seen.has(id)) continue; out.push({ id, enabled: toggles.has(id) ? toggles.get(id) !== false : st?.enabled !== false, providers: st?.providers ?? [], price_in: st?.price_in ?? 0, price_out: st?.price_out ?? 0 }); }
  return out;
}

// ═══════════════════════════════════════════════════════════════
// 6. GROUP MATCHING + SEARCH (from model-unified.js)
// ═══════════════════════════════════════════════════════════════

export function groupMatches(parts = {}, filter) {
  if (filter == null) return true;
  const nm = String(parts.nama_model ?? '').toLowerCase();
  const vs = String(parts.version_model ?? '').toLowerCase();
  const ket = (Array.isArray(parts.keterangan_model) ? parts.keterangan_model : []).map(x => String(x ?? '').toLowerCase());
  if (typeof filter === 'string') { const f = filter.trim().toLowerCase(); return f && (nm === f || vs === f || vs === `v${f}` || f === `v${vs}` || ket.includes(f)); }
  if (typeof filter !== 'object') return true;
  if (filter.nama_model != null && String(filter.nama_model).trim().toLowerCase() !== nm) return false;
  if (filter.version_model != null && String(filter.version_model).trim().toLowerCase() !== vs) return false;
  if (filter.keterangan_model !== undefined) {
    const want = (Array.isArray(filter.keterangan_model) ? filter.keterangan_model : [filter.keterangan_model]).map(x => String(x ?? '').trim().toLowerCase()).filter(Boolean);
    if (want.length && !want.every(w => ket.includes(w))) return false;
  }
  return true;
}

export function matchesSearch(parts = {}, id = '', provider = '', display_name = '', q = '', extra = {}) {
  const tokens = String(q ?? '').split(/\s+/).map(t => t.trim().toLowerCase()).filter(Boolean);
  if (!tokens.length) return true;
  const hay = [String(id), extra?.canonical ?? parts?.canonical ?? '', String(display_name),
               String(parts.nama_model ?? ''), String(parts.version_model ?? ''),
               ...(Array.isArray(parts.keterangan_model) ? parts.keterangan_model : []).map(String), String(provider)];
  const up = extra?.upstream_ids ?? parts?.upstream_ids; if (up && typeof up === 'object') for (const v of Object.values(up)) hay.push(String(v ?? ''));
  const lows = hay.map(h => h.toLowerCase()).filter(Boolean);
  return tokens.every(tok => lows.some(h => h.includes(tok)));
}

export function applySearchToUnified(rows = [], q = '') {
  if (!String(q ?? '').trim()) return rows;
  return rows.filter(m => matchesSearch(m ?? {}, m?.id ?? '', (m?.providers ?? []).join(' '), m?.display_name ?? '', q, { canonical: m?.canonical, upstream_ids: m?.upstream_ids }));
}

export function applySearchToRaw(rows = [], q = '') {
  if (!String(q ?? '').trim()) return rows.map(p => ({ ...p, match_count: (p?.models ?? []).length }));
  return rows.map(p => {
    const models = (p?.models ?? []).filter(m => matchesSearch(m ?? {}, m?.id ?? '', p?.name ?? '', m?.canonical ?? m?.id ?? '', q, { canonical: m?.canonical }));
    return { ...p, models, model_count: models.length, match_count: models.length };
  });
}

// ═══════════════════════════════════════════════════════════════
// 7. KEY SCOPE (from key-scope.js)
// ═══════════════════════════════════════════════════════════════

export function scopeNorm(id) { return canonicalKey(id); }

export function parseKeyScope(models) {
  if (models == null) return { kind: 'all' };
  if (typeof models === 'string') {
    const s = models.trim(); if (!s || s === '*') return { kind: 'all' };
    const m = /^group\s*:\s*(.+)$/i.exec(s); if (m) { const g = m[1].trim(); return g ? { kind: 'group', group: g } : { kind: 'deny' }; }
    const items = s.split(',').map(x => String(x ?? '').trim()).filter(Boolean);
    if (!items.length) return { kind: 'deny' };
    return items.length === 1 && items[0] === '*' ? { kind: 'all' } : { kind: 'list', items };
  }
  if (Array.isArray(models)) { const items = models.map(x => String(x ?? '').trim()).filter(Boolean); return items.length ? { kind: 'list', items } : { kind: 'deny' }; }
  return { kind: 'deny' };
}

export function findGroup(groupsDoc, name) {
  const want = String(name ?? '').trim().toLowerCase(); if (!want) return null;
  for (const k of Object.keys(groupsDoc?.groups ?? {})) if (k.toLowerCase() === want) return { name: k, entry: groupsDoc.groups[k] };
  return null;
}

export function groupMembers(groupsDoc, name) {
  const hit = findGroup(groupsDoc, name); if (!hit) return null;
  return (Array.isArray(hit.entry?.models) ? hit.entry.models : []).map(m => String(m ?? '').trim()).filter(Boolean);
}

function modelMatchesEntry(modelId, member, { aliasDoc = null, provider = null } = {}) {
  const a = String(modelId ?? '').trim(), b = String(member ?? '').trim(); if (!a || !b) return false;
  // provider/model format: if provider is requested, match both parts
  const slash = b.indexOf('/');
  if (slash > 0 && slash < b.length - 1) {
    const memberProvider = b.slice(0, slash).trim().toLowerCase();
    const memberModel = b.slice(slash + 1).trim();
    if (provider !== null && String(provider ?? '').trim().toLowerCase() !== memberProvider) return false;
    // Match the model part (with or without provider constraint)
    if (scopeNorm(a) === scopeNorm(memberModel)) return true;
    if (aliasDoc) { try { const ca = canonicalOfDoc(aliasDoc, a), cb = canonicalOfDoc(aliasDoc, memberModel); if (ca === cb || scopeNorm(ca) === scopeNorm(cb)) return true; } catch {} }
    return false;
  }
  // Plain model ID matching (existing behaviour)
  if (scopeNorm(a) === scopeNorm(b)) return true;
  if (aliasDoc) { try { const ca = canonicalOfDoc(aliasDoc, a), cb = canonicalOfDoc(aliasDoc, b); if (ca === cb || scopeNorm(ca) === scopeNorm(cb)) return true; } catch {} }
  return false;
}

export function keyAllowsModel(keyModels, modelId, { catalog = null, aliasDoc = null, groupsDoc = null, provider = null } = {}) {
  const scope = parseKeyScope(keyModels);
  if (scope.kind === 'all') return true; if (scope.kind === 'deny') return false;
  const id = String(modelId ?? '').trim(); if (!id) return false;
  let items = scope.kind === 'group' ? groupMembers(groupsDoc, scope.group) : scope.items;
  if (items == null) return false;
  for (const it of items) if (modelMatchesEntry(id, it, { aliasDoc, provider })) return true;
  // Provider constraint: catalog cross-check only for plain model IDs (skip for provider/model entries)
  if (catalog?.get && catalog?.keys && provider === null) {
    try {
      const inorms = new Set(items.map(it => scopeNorm(it))), icans = new Set();
      if (aliasDoc) for (const it of items) { try { icans.add(canonicalOfDoc(aliasDoc, it)); icans.add(scopeNorm(canonicalOfDoc(aliasDoc, it))); } catch {} }
      for (const key of catalog.keys()) {
        const ck = scopeNorm(key); let hit = inorms.has(ck);
        if (!hit && aliasDoc) try { const cans = [canonicalOfDoc(aliasDoc, key), scopeNorm(canonicalOfDoc(aliasDoc, key))]; hit = cans.some(c => icans.has(c)); } catch {}
        if (!hit) continue;
        if (modelMatchesEntry(id, key, { aliasDoc }) || scopeNorm(id) === ck) return true;
        if (aliasDoc && canonicalOfDoc(aliasDoc, id) === canonicalOfDoc(aliasDoc, key)) return true;
      }
    } catch { return false; }
  }
  return false;
}

export function scopeGroupName(keyModels, groupsDoc = null) {
  const scope = parseKeyScope(keyModels); if (scope.kind !== 'group') return null;
  if (groupsDoc) { const hit = findGroup(groupsDoc, scope.group); if (hit) return hit.name.toLowerCase(); }
  return String(scope.group).trim().toLowerCase();
}

// ═══════════════════════════════════════════════════════════════
// 8. CONTEXT WINDOW ADVERTISEMENT (config/model-context.json)
// ═══════════════════════════════════════════════════════════════
// Kenapa: client (Hermes, Claude Code, Cline, ...) membaca context window model dari katalog
// provider. Kalau gateway tidak mengiklankannya, client jatuh ke tabel internalnya dan model yang
// tidak ada di tabel sana tampil 256K padahal aslinya 1M (contoh: step-5-preview, mistral-large-4).
// Dengan mengiklankan context_length di GET /v1/models, user tidak perlu pin context_length di
// config masing-masing.
//
// Prinsip: HANYA model dengan nilai terverifikasi yang didaftarkan. Model yang tidak terdaftar
// TIDAK dikirim fieldnya (bukan 0, bukan null) — supaya client yang punya tabel sendiri tetap
// memakai nilainya, bukan nilai karangan gateway.

export const DEFAULT_CONTEXT_FILE = join(ROOT, 'config', 'model-context.json');
let contextCache = null;
let autoContextCache = null;

function readContextDoc(target) {
  try { const raw = JSON.parse(readFileSync(target, 'utf8')); return raw?.models && typeof raw.models === 'object' ? raw : null; }
  catch { return null; }
}

/** Load context map (cached). Peta: canonical id (lowercase) → context window. */
export function loadContextMap(file) {
  const target = file ? (isAbsolute(String(file)) ? String(file) : join(ROOT, String(file))) : DEFAULT_CONTEXT_FILE;
  if (contextCache && !file) return contextCache;
  const raw = readContextDoc(target);
  const map = new Map();
  for (const [k, v] of Object.entries(raw?.models ?? {})) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) map.set(String(k).toLowerCase(), n);
  }
  const doc = { version: raw?.version ?? 0, file: target, map };
  if (!file) contextCache = doc;
  return doc;
}
export function reloadContextMap() { contextCache = null; return loadContextMap(); }

/** Context window untuk sebuah id model, atau null kalau tidak terdaftar. */
export function contextLengthFor(id, file) {
  const hit = resolveContext(id, file);
  return hit ? hit.context_length : null;
}

/**
 * Cari context window + asalnya. Urutan: curated (config/model-context.json, hasil verifikasi
 * manusia) → auto (hasil tarikan /v1/models tiap provider, lihat model-context-fetch.js).
 * Null = tidak tahu, dan pemanggil TIDAK boleh mengarang angka.
 */
export function resolveContext(id, file) {
  const parse = (v) => {
    if (v.includes('/')) return canonicalKey(v);
    const b = stripFreeSuffix(String(v)).toLowerCase();
    const i = b.lastIndexOf('/');
    return i >= 0 ? b.slice(i + 1) : b;
  };
  const lookup = (map) => {
    if (!map.size) return null;
    for (const cand of [String(id ?? '').trim().toLowerCase(), parse(id)]) {
      if (cand && map.has(cand)) return map.get(cand);
    }
    const base = canonicalKey(id);
    for (const [k, v] of map) if (k === base || k.endsWith('/' + base)) return v;
    return null;
  };
  try {
    // Provider-live dulu: mereka yang tahu batasannya sendiri. Curated mengisi celah.
    const auto = lookup(autoContextIndex());
    if (auto != null) return { context_length: auto, source: 'auto' };
    const curated = lookup(loadContextMap(file).map);
    if (curated != null) return { context_length: curated, source: 'curated' };
  } catch { /* peta opsional */ }
  return null;
}

/**
 * Index canonical → context hasil AUTO-FETCH dari /v1/models tiap provider
 * (data/model-context-cache.json, diisi model-context-fetch.js).
 * Kalau beberapa provider mengiklankan canonical yang sama, diambil nilai TERKECIL:
 * router bisa menjatuhkan request ke provider mana pun, dan context kebesaran bikin
 * error overflow sedangkan kekecilan cuma memicu kompresi lebih awal (aman).
 */
export function autoContextIndex(file) {
  const target = file ?? null;
  const doc = readContextCache(target ?? DEFAULT_CONTEXT_CACHE_FILE);
  if (autoContextCache && autoContextCache.forFile === String(target) && autoContextCache.stamp === doc.updated_at) return autoContextCache.map;
  const map = new Map();
  for (const prov of Object.values(doc.providers ?? {})) {
    for (const [upId, ctx] of Object.entries(prov?.models ?? {})) {
      const n = Number(ctx);
      if (!Number.isFinite(n) || n <= 0) continue;
      const c = canonicalOf(upId).toLowerCase();
      const prev = map.get(c);
      map.set(c, prev == null ? n : Math.min(prev, n));
    }
  }
  autoContextCache = { forFile: String(target), stamp: doc.updated_at, map };
  return map;
}
export function reloadAutoContextIndex() { autoContextCache = null; }

export function resolveContextFile(cfg = {}) {
  const v = cfg.contextFile ?? cfg.modelContextFile ?? DEFAULT_CONTEXT_FILE;
  return isAbsolute(String(v)) ? String(v) : join(ROOT, String(v));
}

export default { stripFreeSuffix, baseId, canonicalKey, parseModelParts, canonicalOf, canonicalOfDoc, resolveEntries,
  loadAliases, reloadAliases, loadAliasDoc, writeAliasDoc,
  loadGroupDoc, writeGroupDoc, loadGroups, reloadGroups, getGroup, filterByGroup, listGroups,
  buildUnified, buildRaw, applyAliasChanges, buildDisplayModels,
  groupMatches, matchesSearch, applySearchToUnified, applySearchToRaw,
  parseKeyScope, findGroup, groupMembers, keyAllowsModel, scopeGroupName, scopeNorm,
  filterDisplay, aliasesOf, isDisplayModel, DEFAULT_ALIASES_FILE, DEFAULT_GROUPS_FILE,
  resolveAliasesFile, resolveGroupsFile,
  loadContextMap, reloadContextMap, contextLengthFor, resolveContext, autoContextIndex, reloadAutoContextIndex,
  resolveContextFile, DEFAULT_CONTEXT_FILE, DEFAULT_CONTEXT_CACHE_FILE };