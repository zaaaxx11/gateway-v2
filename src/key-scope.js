/**
 * src/key-scope.js — GROUP → APIKEY scope (MOBILISASI GATEWAY bagian B).
 *
 * APA: 1 fungsi murni `keyAllowsModel(keyModels, modelId, {catalog, aliasDoc, groupsDoc})`
 *      + parser/normalisasi `models` key + expand anggota group. Dipakai:
 *      GET /v1/models (filter data) + POST /v1/chat/completions (403 model_forbidden).
 * KENAPA: kolom api_keys.models sudah ada ('*' atau list) TAPI BELUM DI-ENFORCE —
 *      key group deepseek masih bisa sikat model lain. Fail-closed: scope tak
 *      dikenal / group hilang = TOLAK (false), bukan lolos.
 *
 * KONTRAK SCOPE (kolom `models` di api_keys):
 *   '*'                    -> semua model (default lama, perilaku dipertahankan)
 *   'group:<nama>'         -> anggota group <nama> (case-insensitive nama group;
 *                             nama canonical disimpan lowercase nama asli)
 *   list / CSV eksplisit   -> id canonical/upstream per item (toleransi :free/-free
 *                             + case, versi STRICT: v4 != v4.1)
 */
import { canonicalKey, canonicalOfDoc } from './model-unified.js';

/** Normalisasi 1 id model utk perbandingan scope: canonicalKey (lowercase, tanpa prefix/free). */
export function scopeNorm(id) {
  return canonicalKey(id);
}

/**
 * parseKeyScope(models) — uraikan nilai kolom `models` key.
 * Return {kind:'all'} | {kind:'group', group} | {kind:'list', items[]} | {kind:'deny'}.
 * - '*' (atau kosong/null/undefined) -> 'all' (default lama).
 * - string 'group:X' (case-insensitive prefix, X trim) -> 'group'.
 * - string CSV 'a, b, c' -> 'list' (item kosong dibuang).
 * - array -> 'list' (item non-string di-string-kan, kosong dibuang).
 * - tipe lain -> 'deny' (fail-closed).
 */
export function parseKeyScope(models) {
  if (models == null) return { kind: 'all' };
  if (typeof models === 'string') {
    const s = models.trim();
    if (!s || s === '*') return { kind: 'all' };
    const m = /^group\s*:\s*(.+)$/i.exec(s);
    if (m) {
      const g = m[1].trim();
      if (!g) return { kind: 'deny' };
      return { kind: 'group', group: g };
    }
    const items = s.split(',').map((x) => String(x ?? '').trim()).filter(Boolean);
    if (!items.length) return { kind: 'deny' };
    if (items.length === 1 && items[0] === '*') return { kind: 'all' };
    return { kind: 'list', items };
  }
  if (Array.isArray(models)) {
    const items = models.map((x) => String(x ?? '').trim()).filter(Boolean);
    if (!items.length) return { kind: 'deny' };
    return { kind: 'list', items };
  }
  return { kind: 'deny' };
}

/** Cari entry group by nama case-insensitive. Return {name, entry} atau null. */
export function findGroup(groupsDoc, name) {
  const want = String(name ?? '').trim().toLowerCase();
  if (!want) return null;
  const groups = groupsDoc?.groups ?? {};
  for (const k of Object.keys(groups)) {
    if (k.toLowerCase() === want) return { name: k, entry: groups[k] };
  }
  return null;
}

/** Anggota mentah group (array models di channel-groups.json). */
export function groupMembers(groupsDoc, name) {
  const hit = findGroup(groupsDoc, name);
  if (!hit) return null;
  const raw = hit.entry?.models;
  if (!Array.isArray(raw)) return [];
  return raw.map((m) => String(m ?? '').trim()).filter(Boolean);
}

/**
 * modelMatchesEntry(modelId, member, {aliasDoc}) — cocokkan 1 model katalog ke
 * 1 anggota group/list. TRUE bila:
 *   (1) canonicalKey equality (toleransi prefix provider + case + :free/-free), ATAU
 *   (2) canonicalOfDoc equality (alias-config; versi STRICT — v4 != v4.1).
 * Model/catatan upstream: resolveEntries butuh katalog penuh (ada di keyAllowsModel),
 * di sini hanya equality cepat per item.
 */
export function modelMatchesEntry(modelId, member, { aliasDoc = null, provider = null } = {}) {
  const a = String(modelId ?? '').trim();
  const b = String(member ?? '').trim();
  if (!a || !b) return false;
  // provider/model format: check provider constraint if present
  const slash = b.indexOf('/');
  if (slash > 0 && slash < b.length - 1) {
    const membProv = b.slice(0, slash).trim().toLowerCase();
    const membModel = b.slice(slash + 1).trim();
    if (provider !== null && String(provider ?? '').trim().toLowerCase() !== membProv) return false;
    if (scopeNorm(a) === scopeNorm(membModel)) return true;
    if (aliasDoc) {
      try {
        const ca = canonicalOfDoc(aliasDoc, a);
        const cb = canonicalOfDoc(aliasDoc, membModel);
        if (ca === cb) return true;
        if (scopeNorm(ca) === scopeNorm(cb)) return true;
      } catch { /* fail-closed di bawah */ }
    }
    return false;
  }
  if (scopeNorm(a) === scopeNorm(b)) return true;
  if (aliasDoc) {
    try {
      const ca = canonicalOfDoc(aliasDoc, a);
      const cb = canonicalOfDoc(aliasDoc, b);
      if (ca === cb) return true;
      if (scopeNorm(ca) === scopeNorm(cb)) return true;
    } catch { /* fail-closed di bawah */ }
  }
  return false;
}

/**
 * keyAllowsModel(keyModels, modelId, {catalog, aliasDoc, groupsDoc}) — apakah key
 * dgn scope `keyModels` boleh memakai `modelId`?
 *   '*' -> true. 'group:X' -> expand anggota group, cocok via modelMatchesEntry
 *   ATAU resolveEntries/canonicalOfDoc equality (versi STRICT); group tak dikenal
 *   -> false. list -> keanggotaan sama. scope tak dikenal -> false.
 * `modelId` boleh canonical ATAU upstream persis; tiap kunci katalog juga dicoba
 * via resolveEntries agar alias lintas provider ikut cocok.
 */
export function keyAllowsModel(keyModels, modelId, { catalog = null, aliasDoc = null, groupsDoc = null, provider = null } = {}) {
  const scope = parseKeyScope(keyModels);
  if (scope.kind === 'all') return true;
  if (scope.kind === 'deny') return false;
  const id = String(modelId ?? '').trim();
  if (!id) return false;

  let items;
  if (scope.kind === 'group') {
    items = groupMembers(groupsDoc, scope.group);
    if (items == null) return false; // group tak dikenal -> tolak
  } else {
    items = scope.items;
  }

  // (1) equality cepat per item (canonicalKey + canonicalOfDoc).
  for (const it of items) {
    if (modelMatchesEntry(id, it, { aliasDoc, provider })) return true;
  }

  // (2) canonical equality lintas provider (skip bila ada provider constraint)
  if (provider === null && catalog && typeof catalog.get === 'function' && typeof catalog.keys === 'function') {
    try {
      const itemNorms = new Set(items.map((it) => scopeNorm(it)));
      const itemCans = new Set();
      if (aliasDoc) {
        for (const it of items) {
          try { itemCans.add(canonicalOfDoc(aliasDoc, it)); } catch {}
          try { itemCans.add(scopeNorm(canonicalOfDoc(aliasDoc, it))); } catch {}
        }
      }
      for (const key of catalog.keys()) {
        const ck = scopeNorm(key);
        let hit = itemNorms.has(ck);
        if (!hit && aliasDoc) {
          try {
            const cans = [canonicalOfDoc(aliasDoc, key), scopeNorm(canonicalOfDoc(aliasDoc, key))];
            hit = cans.some((c) => itemCans.has(c));
          } catch {}
        }
        if (!hit) continue;
        // Kunci katalog cocok -> apakah modelId yg diminta memang kunci ini
        // (atau aliasnya)? Bandingkan modelId dgn kunci katalog tsb.
        if (modelMatchesEntry(id, key, { aliasDoc })) return true;
        if (scopeNorm(id) === ck) return true;
        if (aliasDoc) {
          try {
            if (canonicalOfDoc(aliasDoc, id) === canonicalOfDoc(aliasDoc, key)) return true;
          } catch {}
        }
      }
    } catch { return false; }
  }
  return false;
}

/** Nama group dari scope key ('group:X' -> 'X' canonical lowercase nama asli), else null. */
export function scopeGroupName(keyModels, groupsDoc = null) {
  const scope = parseKeyScope(keyModels);
  if (scope.kind !== 'group') return null;
  if (groupsDoc) {
    const hit = findGroup(groupsDoc, scope.group);
    if (hit) return hit.name.toLowerCase();
  }
  return String(scope.group).trim().toLowerCase();
}

export default { parseKeyScope, findGroup, groupMembers, modelMatchesEntry, keyAllowsModel, scopeGroupName, scopeNorm };
