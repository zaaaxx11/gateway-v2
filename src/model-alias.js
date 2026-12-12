/**
 * src/model-alias.js — canonical alias resolver (STRICT version, tolerate only trailing :free/-free).
 * Version exact: v4 != v4.1, v4-flash != v4.1-flash. Only suffix :free/-free is normalized.
 * Additive, no change to providers.js / router.js.
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let cache = null;
let cacheMtime = 0;

function loadRaw(file = join(ROOT, 'config', 'model-aliases.json')) {
  try {
    if (!existsSync(file)) return null;
    const txt = readFileSync(file, 'utf8');
    return JSON.parse(txt);
  } catch {
    return null;
  }
}

export function loadAliases(file) {
  const target = file ? join(ROOT, file) : join(ROOT, 'config', 'model-aliases.json');
  // simple cache: reload if file changed (stat mtime not needed heavy; just re-read each call is fine for tests)
  // For prod we cache; but allow force reload when file passed explicitly.
  if (cache && !file) return cache;
  const raw = loadRaw(target);
  if (!raw || !raw.models) {
    cache = { version: 0, models: {}, display_order: [], hide_legacy: false, aliasToCanonical: new Map(), canonicalToAliases: new Map() };
    return cache;
  }
  const aliasToCanonical = new Map();
  const canonicalToAliases = new Map();
  for (const [canonical, def] of Object.entries(raw.models)) {
    const aliases = Array.isArray(def.aliases) ? def.aliases : [];
    canonicalToAliases.set(canonical, [canonical, ...aliases]);
    // canonical itself
    if (!aliasToCanonical.has(canonical)) aliasToCanonical.set(canonical, canonical);
    for (const a of aliases) {
      if (!a) continue;
      if (aliasToCanonical.has(a) && aliasToCanonical.get(a) !== canonical) {
        // collision: same alias claimed by two canonicals — keep first, warn via console
        continue;
      }
      aliasToCanonical.set(a, canonical);
    }
  }
  cache = {
    version: raw.version ?? 1,
    description: raw.description ?? '',
    models: raw.models,
    display_order: Array.isArray(raw.display_order) ? raw.display_order : Object.keys(raw.models),
    hide_legacy: !!raw.hide_legacy,
    aliasToCanonical,
    canonicalToAliases,
  };
  return cache;
}

export function reloadAliases() { cache = null; return loadAliases(); }

/** Strip trailing :free or -free (case-insensitive), only trailing. */
export function stripFreeSuffix(id) {
  const s = String(id ?? '').trim();
  if (/[:-]free$/i.test(s)) return s.slice(0, -5);
  return s;
}

/**
 * baseId — upstream id tanpa prefix provider (`TBH/foo` -> `foo`).
 * KENAPA: katalog prod berisi id ber-prefix (`TBH/...`, `Hcnsec/...`) + varian
 * kapital (`DeepSeek-V4-Flash`); tanpa normalisasi, canonical gagal total
 * (prod 281 model mentah, 18 varian deepseek tidak ke-dedup — 2026-10-11).
 * Versi tetap STRICT: hanya prefix/case yang dinormalisasi, digit versi
 * tidak pernah diubah (`v4` != `v4.1` tetap).
 */
export function baseId(id) {
  const s = String(id ?? '').trim();
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

/** Resolve modelId -> canonical (strict version, prefix/case tolerant). */
export function canonicalOf(modelId) {
  const id = String(modelId ?? '').trim();
  if (!id) return id;
  const cfg = loadAliases();
  // exact canonical / alias (jalur cepat, perilaku lama)
  if (cfg.canonicalToAliases.has(id)) return id;
  if (cfg.aliasToCanonical.has(id)) return cfg.aliasToCanonical.get(id);
  // normalisasi: buang prefix provider, lalu cocokkan case-insensitive
  const base = baseId(id);
  if (base !== id) {
    if (cfg.canonicalToAliases.has(base)) return base;
    if (cfg.aliasToCanonical.has(base)) return cfg.aliasToCanonical.get(base);
  }
  const lower = base.toLowerCase();
  for (const [canonical] of cfg.canonicalToAliases) {
    if (canonical.toLowerCase() === lower) return canonical;
  }
  for (const [alias, can] of cfg.aliasToCanonical) {
    if (alias.toLowerCase() === lower) return can;
  }
  // tolerate free suffix (case-insensitive) di atas bentuk ternormalisasi
  const stripped = stripFreeSuffix(base);
  if (stripped !== base) {
    if (cfg.canonicalToAliases.has(stripped)) return stripped;
    if (cfg.aliasToCanonical.has(stripped)) return cfg.aliasToCanonical.get(stripped);
    const sl = stripped.toLowerCase();
    for (const [canonical] of cfg.canonicalToAliases) {
      if (canonical.toLowerCase() === sl) return canonical;
    }
    for (const [alias, can] of cfg.aliasToCanonical) {
      if (stripFreeSuffix(alias).toLowerCase() === sl) return can;
    }
  }
  return id;
}

export function aliasesOf(canonical) {
  const cfg = loadAliases();
  if (cfg.canonicalToAliases.has(canonical)) return cfg.canonicalToAliases.get(canonical);
  return [canonical];
}

export function isDisplayModel(modelId) {
  const cfg = loadAliases();
  const can = canonicalOf(modelId);
  return cfg.canonicalToAliases.has(can);
}

/**
 * Collect catalog entries for all aliases of a canonical.
 * Returns array of entries with added `upstream_id` field (the exact upstream model id).
 * Version strict: only aliases listed in config. Catalog scan tolerates
 * provider prefix + case variants (`TBH/DeepSeek-V4.1-Flash:free` ikut
 * `deepseek-v4.1-flash`), supaya 1 canonical = multi-route lintas provider.
 */
export function resolveEntries(catalog, modelId) {
  if (!catalog || typeof catalog.get !== 'function') return [];
  const canonical = canonicalOf(modelId);
  const cfg = loadAliases();
  // if modelId is unknown (no canonical mapping), try direct catalog lookup as fallback
  const hasMapping = cfg.canonicalToAliases.has(canonical) || cfg.aliasToCanonical.has(modelId) || cfg.aliasToCanonical.has(canonical);
  let ids = [];
  if (cfg.canonicalToAliases.has(canonical)) {
    ids = aliasesOf(canonical);
  } else if (hasMapping) {
    ids = aliasesOf(canonical);
  } else {
    // unknown model, try exact + stripped
    const stripped = stripFreeSuffix(modelId);
    ids = [modelId];
    if (stripped !== modelId && stripped !== canonical) ids.push(stripped);
  }
  // dedup ids
  ids = [...new Set(ids)];
  // Himpunan pencarian ternormalisasi (prefix-strip + lowercase + varian free).
  // Kunci katalog prod ber-prefix & beda case; tanpa ini alias tidak ketemu.
  const want = new Set();
  for (const aid of ids) {
    const b = baseId(aid);
    want.add(b.toLowerCase());
    const st = stripFreeSuffix(b);
    if (st !== b) want.add(st.toLowerCase());
  }
  want.add(baseId(modelId).toLowerCase());
  const out = [];
  const seen = new Set();
  if (typeof catalog.keys === 'function') {
    for (const key of catalog.keys()) {
      const entries = catalog.get(key);
      if (!entries || !entries.length) continue;
      const nk = baseId(key).toLowerCase();
      const nks = stripFreeSuffix(baseId(key)).toLowerCase();
      if (!want.has(nk) && !want.has(nks)) {
        // fallback perilaku lama: cocok mentah persis
        if (key !== modelId && !ids.includes(key)) continue;
      }
      for (const e of entries) {
        const ck = `${e.provider}\0${key}`;
        if (seen.has(ck)) continue;
        seen.add(ck);
        out.push({ ...e, upstream_id: key, canonical });
      }
    }
  } else {
    for (const upstreamId of ids) {
      const entries = catalog.get(upstreamId);
      if (!entries || !entries.length) continue;
      for (const e of entries) {
        const ck = `${e.provider}\0${upstreamId}`;
        if (seen.has(ck)) continue;
        seen.add(ck);
        out.push({ ...e, upstream_id: upstreamId, canonical });
      }
    }
  }
  // If modelId was an upstream alias but not in canonical's list via case diff, ensure direct lookup
  if (!out.length) {
    const direct = catalog.get(modelId);
    if (direct && direct.length) {
      for (const e of direct) out.push({ ...e, upstream_id: modelId, canonical: modelId });
    } else {
      const stripped = stripFreeSuffix(modelId);
      if (stripped !== modelId) {
        const d2 = catalog.get(stripped);
        if (d2 && d2.length) for (const e of d2) out.push({ ...e, upstream_id: stripped, canonical: stripped });
      }
    }
  }
  return out;
}

/**
 * Display filter: from raw data array (from health+ catalog) produce canonical-deduped view.
 * Keep only canonical whitelist if hide_legacy, else keep all but dedup aliases.
 * For each canonical, aggregate alive = any(alias alive), latency = min(alias alive).
 * Returns new array sorted by display_order.
 * STRICT: only dedup when canonical is in alias config; other models keep per-provider rows.
 */
export function filterDisplay(data) {
  const cfg = loadAliases();
  if (!cfg.hide_legacy && cfg.display_order.length === 0) return data;
  // Partition: alias-mapped canonicals vs non-mapped models
  const aliasGroups = new Map(); // canonical -> array
  const passthrough = [];
  for (const m of data) {
    const can = canonicalOf(m.id);
    const isAliasMapped = cfg.canonicalToAliases.has(can);
    if (!isAliasMapped) {
      // No alias mapping -> keep original provider/model row untouched (test expects per-provider)
      passthrough.push(m);
      continue;
    }
    if (cfg.hide_legacy && !cfg.canonicalToAliases.has(can)) continue;
    if (!aliasGroups.has(can)) aliasGroups.set(can, []);
    aliasGroups.get(can).push(m);
  }
  // If hide_legacy true, drop passthrough non-whitelist
  let keepPassthrough = passthrough;
  if (cfg.hide_legacy) {
    keepPassthrough = passthrough.filter(m => {
      const can = canonicalOf(m.id);
      return cfg.canonicalToAliases.has(can);
    });
  }
  const out = [...keepPassthrough];
  for (const [can, arr] of aliasGroups) {
    // if hide_legacy and can not in whitelist F already handled; but also skip if not in display_order? keep per whitelist
    // aggregate alias routes to single canonical
    const alive = arr.some(x => x.alive === true || x.status === 'alive');
    const aliveLats = arr.filter(x => (x.alive === true || x.status === 'alive') && Number.isFinite(x.latency_ms)).map(x => x.latency_ms);
    const latency = aliveLats.length ? Math.min(...aliveLats) : (arr.find(x => x.latency_ms != null)?.latency_ms ?? null);
    const best = [...arr].sort((a,b) => Number(b.alive)-Number(a.alive) || (a.latency_ms ?? Infinity)-(b.latency_ms ?? Infinity))[0];
    out.push({
      object: 'model',
      id: can,
      provider: best.provider,
      alive,
      status: alive ? 'alive' : (arr.every(x=>x.status==='dead') ? 'dead' : 'unknown'),
      latency_ms: latency,
      last_check_at: Math.max(...arr.map(x=>x.last_check_at ?? 0)),
      price_in: arr.find(x=>x.price_in!=null)?.price_in ?? 0,
      price_out: arr.find(x=>x.price_out!=null)?.price_out ?? 0,
      _routes: arr.length,
      _providers: [...new Set(arr.map(x=>x.provider))],
    });
  }
  // sort: alias groups by display_order, passthrough keep original sort? blend by display_order first
  const order = new Map(cfg.display_order.map((id, idx) => [id, idx]));
  out.sort((a,b) => {
    const ai = order.has(a.id) ? order.get(a.id) : 999;
    const bi = order.has(b.id) ? order.get(b.id) : 999;
    if (ai!==bi) return ai-bi;
    // passthrough non-alias: keep alive first then name
    if (ai===999 && bi===999) {
      return Number(b.alive)-Number(a.alive) || (a.latency_ms ?? Infinity)-(b.latency_ms ?? Infinity) || a.id.localeCompare(b.id);
    }
    return a.id.localeCompare(b.id);
  });
  return out;
}

export default { loadAliases, reloadAliases, stripFreeSuffix, baseId, canonicalOf, aliasesOf, resolveEntries, filterDisplay, isDisplayModel };
