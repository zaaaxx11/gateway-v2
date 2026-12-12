/**
 * src/model-unified.js — tampilan unified/canonical + persistensi display/group (MOBILISASI GATEWAY).
 *
 * APA: bangun baris canonical ter-dedup lintas provider (1 canonical = multi-route,
 *      urut persamaan terbanyak) + baca/tulis file display (model-aliases.json) dan
 *      group (channel-groups.json) secara atomik. Dipakai endpoint admin baru:
 *      GET /admin/models/raw, GET /admin/models/unified, PUT /admin/models/display,
 *      CRUD /admin/groups. Self-contained (baca file langsung, tanpa cache global)
 *      supaya path file bisa di-override di test; setelah tulis, route memanggil
 *      reloadAliases()/reloadGroups() agar jalur lama (chat, /v1/models) ikut segar.
 * KENAPA: filterDisplay lama hanya dedup bila canonical ada di alias config —
 *      model same-name lintas provider tanpa alias tetap 2 baris. MyProvider butuh
 *      dedup universal [name model.version] + multi-route, versi STRICT.
 */
import { readFileSync, writeFileSync, renameSync, chmodSync, existsSync } from 'node:fs';
import { join, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { baseId, stripFreeSuffix } from './model-alias.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Berkas default (produksi). Test meng-override lewat config.aliasesFile/groupsFile. */
export const DEFAULT_ALIASES_FILE = join(ROOT, 'config', 'model-aliases.json');
export const DEFAULT_GROUPS_FILE = join(ROOT, 'config', 'channel-groups.json');

/** Selesaikan path alias: absolut dipakai langsung, relatif dari ROOT gateway. */
export function resolveAliasesFile(config = {}) {
  const v = config.aliasesFile ?? config.aliasFile ?? DEFAULT_ALIASES_FILE;
  const s = String(v ?? DEFAULT_ALIASES_FILE);
  return isAbsolute(s) ? s : join(ROOT, s);
}

/** Selesaikan path group: absolut dipakai langsung, relatif dari ROOT gateway. */
export function resolveGroupsFile(config = {}) {
  const v = config.groupsFile ?? config.groupFile ?? DEFAULT_GROUPS_FILE;
  const s = String(v ?? DEFAULT_GROUPS_FILE);
  return isAbsolute(s) ? s : join(ROOT, s);
}

/** Token versi murni: `v4.1`, `4.5`, `3`, `1.3` (STRICT, awalan `v` opsional). */
const VERSION_TOKEN_RE = /^v?\d+(\.\d+)*$/i;
/** Token sisipan huruf+angka di depan: `qwen3.8` -> nama `qwen` + versi `3.8`. */
const EMBEDDED_TOKEN_RE = /^([a-z]+)(\d+(\.\d+)*)$/i;
/** Token generasi 1-huruf+1-angka: `k3` (Kimi K3) -> versi, BUKAN keterangan. */
const GEN_TOKEN_RE = /^[a-z]\d$/i;

/**
 * parseModelParts(id) — pecah id upstream jadi {nama_model, version_model, keterangan_model[]}.
 * ADDENDUM Raja 2026-10-11: tiap baris model (raw + unified) WAJIB bawa 3 field ini
 *   (kolom UI + filter group). CONTOH: `TBH/DeepSeek-V4.1-Flash:free` ->
 *   {nama_model:'deepseek', version_model:'v4.1', keterangan_model:['flash','free']};
 *   `claude-haiku-5.5:free` -> {nama_model:'claude', version_model:'5.5',
 *   keterangan_model:['haiku','free']}; `muse-spark-1.3-contributor` ->
 *   {nama_model:'muse', version_model:'1.3', keterangan_model:['spark','contributor']}.
 * ATURAN: prefix provider dibuang (baseId), suffix `:free`/`-free` jadi keterangan
 *   'free', nama = token pertama (awalan huruf bila bentuk sisipan), versi = token
 *   versi pertama, sisanya keterangan. Display-only: canonicalKey & toleransi STRICT
 *   tidak berubah (dedup tetap di canonicalKey).
 */
export function parseModelParts(id) {
  const raw = String(id ?? '').trim();
  const base = baseId(raw);
  const prefix = raw.length > base.length ? raw.slice(0, raw.length - base.length) : '';
  const stripped = stripFreeSuffix(base);
  const free = stripped !== base;
  const tokens = stripped.split(/[/-]+/).map((t) => t.trim()).filter(Boolean);
  if (!tokens.length) return { nama_model: '', version_model: '', keterangan_model: free ? ['free'] : [] };
  if (tokens.length === 1) {
    // Satu token sisa (`openrouter/free` -> baseId sisakan `free`): nama = segmen
    // prefix terakhir (provider), token jadi keterangan. Tanpa prefix -> nama = token.
    const segs = prefix.split(/[/-]+/).map((t) => t.trim().toLowerCase()).filter(Boolean);
    const ket = [tokens[0].toLowerCase()];
    if (free && !ket.includes('free')) ket.push('free');
    if (!segs.length) return { nama_model: tokens[0].toLowerCase(), version_model: '', keterangan_model: [] };
    return { nama_model: segs[segs.length - 1], version_model: '', keterangan_model: ket };
  }
  // Nama = token pertama (ambil awalan huruf bila bentuk sisipan `qwen3.8`).
  let first = tokens[0].toLowerCase();
  let version = '';
  const m0 = tokens[0].match(EMBEDDED_TOKEN_RE);
  if (m0) {
    first = m0[1].toLowerCase();
    version = m0[2].toLowerCase();
  }
  const ket = [];
  // Versi dinormalisasi lowercase saja (`V4.1` -> `v4.1`, `5.5` tetap `5.5`).
  // STRICT tetap: v4 != v4.1 (beda string, tak pernah digabung).
  const normVer = (t) => t.toLowerCase();
  if (version) version = normVer(version);
  for (const t of tokens.slice(m0 ? 0 : 1)) {
    if (m0 && t === tokens[0]) continue; // token sisipan sudah dipecah di atas
    const low = t.toLowerCase();
    if (!version && (VERSION_TOKEN_RE.test(t) || GEN_TOKEN_RE.test(t))) { version = normVer(t); continue; }
    if (!ket.includes(low)) ket.push(low);
  }
  if (free && !ket.includes('free')) ket.push('free');
  return { nama_model: first, version_model: version, keterangan_model: ket };
}

/**
 * modelPartsOf(aliasEntry, fallbackId) — 3-field efektif: override manual
 * (alias-config) menang, else parsing otomatis. KENAPA: Raja bisa edit
 * keteranganModel manual; tanpa override, edit tak punya tempat simpan.
 */
function modelPartsOf(aliasEntry = {}, fallbackId) {
  const auto = parseModelParts(fallbackId);
  const ket = Array.isArray(aliasEntry.keterangan_model) && aliasEntry.keterangan_model.length
    ? aliasEntry.keterangan_model.map((x) => String(x ?? '').trim().toLowerCase()).filter(Boolean)
    : auto.keterangan_model;
  return {
    nama_model: typeof aliasEntry.nama_model === 'string' && aliasEntry.nama_model.trim()
      ? aliasEntry.nama_model.trim().toLowerCase().slice(0, 40) : auto.nama_model,
    version_model: typeof aliasEntry.version_model === 'string' && aliasEntry.version_model.trim()
      ? aliasEntry.version_model.trim().slice(0, 20) : auto.version_model,
    keterangan_model: ket,
  };
}

/**
 * canonicalKey(id) — kunci dedup universal: buang prefix provider + suffix free + lowercase.
 * CONTOH: `TBH/DeepSeek-V4.1-Flash:free` -> `deepseek-v4.1-flash`.
 * Versi STRICT: `v4` vs `v4.1` beda string -> TIDAK pernah gabung.
 */
export function canonicalKey(id) {
  return stripFreeSuffix(baseId(id)).toLowerCase();
}

/** Baca JSON aman; gagal/hilang -> fallback (fail-closed di validasi, bukan throw). */
function readJsonDoc(file, fallback) {
  try {
    if (!existsSync(file)) return fallback;
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Bangun peta alias<->canonical (bentuk sama seperti loadAliases, tapi tanpa cache global). */
function buildAliasMaps(raw) {
  const aliasToCanonical = new Map();
  const canonicalToAliases = new Map();
  for (const [canonical, def] of Object.entries(raw?.models ?? {})) {
    const aliases = Array.isArray(def?.aliases) ? def.aliases : [];
    canonicalToAliases.set(canonical, [canonical, ...aliases]);
    if (!aliasToCanonical.has(canonical)) aliasToCanonical.set(canonical, canonical);
    for (const a of aliases) {
      if (!a) continue;
      if (aliasToCanonical.has(a) && aliasToCanonical.get(a) !== canonical) continue; // tabrakan: keep first
      aliasToCanonical.set(a, canonical);
    }
  }
  return { aliasToCanonical, canonicalToAliases };
}

/** Muat dokumen alias dari file (display_name/order/curated) + peta lookup. */
export function loadAliasDoc(file = DEFAULT_ALIASES_FILE) {
  const raw = readJsonDoc(file, null);
  const empty = {
    file, version: 0, description: '', models: {},
    display_order: [], hide_legacy: false,
    aliasToCanonical: new Map(), canonicalToAliases: new Map(),
  };
  if (!raw || typeof raw !== 'object' || !raw.models || typeof raw.models !== 'object') return empty;
  const { aliasToCanonical, canonicalToAliases } = buildAliasMaps(raw);
  return {
    file,
    version: Number.isInteger(Number(raw.version)) ? Number(raw.version) : 1,
    description: String(raw.description ?? ''),
    models: raw.models,
    display_order: Array.isArray(raw.display_order) ? raw.display_order : Object.keys(raw.models),
    hide_legacy: !!raw.hide_legacy,
    aliasToCanonical, canonicalToAliases,
  };
}

/**
 * canonicalOfDoc(doc, id) — algoritma SAMA seperti canonicalOf tapi di atas doc
 * (exact -> buang prefix -> case-insensitive -> suffix free). Versi STRICT.
 */
export function canonicalOfDoc(doc, modelId) {
  const id = String(modelId ?? '').trim();
  if (!id) return id;
  const maps = doc ?? { aliasToCanonical: new Map(), canonicalToAliases: new Map() };
  if (maps.canonicalToAliases.has(id)) return id;
  if (maps.aliasToCanonical.has(id)) return maps.aliasToCanonical.get(id);
  const base = baseId(id);
  if (base !== id) {
    if (maps.canonicalToAliases.has(base)) return base;
    if (maps.aliasToCanonical.has(base)) return maps.aliasToCanonical.get(base);
  }
  const lower = base.toLowerCase();
  for (const [canonical] of maps.canonicalToAliases) {
    if (canonical.toLowerCase() === lower) return canonical;
  }
  for (const [alias, can] of maps.aliasToCanonical) {
    if (alias.toLowerCase() === lower) return can;
  }
  const stripped = stripFreeSuffix(base);
  if (stripped !== base) {
    if (maps.canonicalToAliases.has(stripped)) return stripped;
    if (maps.aliasToCanonical.has(stripped)) return maps.aliasToCanonical.get(stripped);
    const sl = stripped.toLowerCase();
    for (const [canonical] of maps.canonicalToAliases) {
      if (canonical.toLowerCase() === sl) return canonical;
    }
    for (const [alias, can] of maps.aliasToCanonical) {
      if (stripFreeSuffix(alias).toLowerCase() === sl) return can;
    }
  }
  return id;
}

/** Tulis dokumen alias atomik (tmp+rename, mode 600) + bump version. Return doc baru. */
export function writeAliasDoc(file, doc) {
  const next = {
    version: (Number.isInteger(Number(doc?.version)) ? Number(doc.version) : 0) + 1,
    description: String(doc?.description ?? ''),
    models: { ...(doc?.models ?? {}) },
    display_order: Array.isArray(doc?.display_order) ? [...doc.display_order] : [],
    hide_legacy: !!doc?.hide_legacy,
  };
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const text = JSON.stringify(next, null, 2) + '\n';
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return loadAliasDoc(file);
}

/** Muat dokumen group dari file. */
export function loadGroupDoc(file = DEFAULT_GROUPS_FILE) {
  const raw = readJsonDoc(file, null);
  if (!raw || typeof raw !== 'object' || !raw.groups || typeof raw.groups !== 'object') {
    return { file, version: 0, description: '', groups: {} };
  }
  return {
    file,
    version: Number.isInteger(Number(raw.version)) ? Number(raw.version) : 1,
    description: String(raw.description ?? ''),
    groups: raw.groups,
  };
}

/** Tulis dokumen group atomik + bump version. Return doc baru. */
export function writeGroupDoc(file, doc) {
  const next = {
    version: (Number.isInteger(Number(doc?.version)) ? Number(doc.version) : 0) + 1,
    description: String(doc?.description ?? ''),
    groups: { ...(doc?.groups ?? {}) },
  };
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const text = JSON.stringify(next, null, 2) + '\n';
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return loadGroupDoc(file);
}

/** Status hidup provider dari health (defensif: health bisa fake di test). */
function providerLiveness(health, name) {
  try {
    const st = health?.stateFor?.(name) ?? {};
    const alive = st.status === 'alive' || st.alive === true;
    const latency = Number.isFinite(Number(st.latency_ms)) ? Number(st.latency_ms) : null;
    return { alive, status: st.status ?? (alive ? 'alive' : 'unknown'), latency_ms: latency };
  } catch {
    return { alive: false, status: 'unknown', latency_ms: null };
  }
}

/** Cek OFF dari overlay model-settings (Map hasil readModelState). */
function isOff(overlay, id) {
  try {
    return overlay?.get?.(id)?.enabled === false;
  } catch {
    return false;
  }
}

/**
 * buildUnified(catalog, {health, overlay, aliasDoc, sort}) — 1 baris per canonical.
 * Sort default `providers`: persamaan terbanyak dulu (provider_count DESC),
 * lalu alive, lalu nama. `name`: alfabetis.
 */
export function buildUnified(catalog, opts = {}) {
  const { health = null, overlay = new Map(), aliasDoc = null, sort = 'providers' } = opts;
  const groups = new Map(); // canonicalKey -> { key, members: [{upstream_id, entry}] }
  if (catalog && typeof catalog.forEach === 'function') {
    for (const [upstreamId, entries] of catalog) {
      const k = canonicalKey(upstreamId);
      if (!groups.has(k)) groups.set(k, { key: k, members: [] });
      for (const e of (entries ?? [])) groups.get(k).members.push({ upstream_id: upstreamId, entry: e });
    }
  }
  const rows = [];
  for (const g of groups.values()) {
    // Canonical tampil: yang dikenal alias-config menang, else kunci universal.
    let disp = g.key;
    let curated = false;
    if (aliasDoc) {
      const c0 = canonicalOfDoc(aliasDoc, g.members[0]?.upstream_id);
      if (aliasDoc.canonicalToAliases.has(c0)) { disp = c0; curated = true; }
    }
    const providers = [...new Set(g.members.map((m) => m.entry.provider))];
    const upstream_ids = {};
    for (const m of g.members) {
      if (!(m.entry.provider in upstream_ids)) upstream_ids[m.entry.provider] = m.upstream_id;
    }
    let alive = false;
    let latency = null;
    for (const p of providers) {
      const lv = providerLiveness(health, p);
      if (lv.alive) {
        alive = true;
        if (lv.latency_ms != null) latency = latency == null ? lv.latency_ms : Math.min(latency, lv.latency_ms);
      }
    }
    const off = isOff(overlay, disp) || (g.members.length > 0 && g.members.every((m) => isOff(overlay, m.upstream_id)));
    const first = g.members[0]?.entry ?? {};
    const aliasPrice = aliasDoc?.models?.[disp] ?? {};
    // ADDENDUM Raja: 3 field keterangan (nama/version/keterangan) per canonical —
    // override manual (alias-config) menang, else parsing otomatis dari id tampil.
    const parts = modelPartsOf(aliasPrice, disp);
    rows.push({
      id: disp,
      canonical: disp,
      display_name: aliasPrice.display_name ?? disp,
      nama_model: parts.nama_model,
      version_model: parts.version_model,
      keterangan_model: parts.keterangan_model,
      enabled: !off,
      curated,
      providers,
      provider_count: providers.length,
      routes: g.members.length,
      upstream_ids,
      price_in: first.price_in_usd_per_1m ?? first.price_in ?? aliasPrice.price_in ?? 0,
      price_out: first.price_out_usd_per_1m ?? first.price_out ?? aliasPrice.price_out ?? 0,
      alive,
      latency_ms: latency,
    });
  }
  if (sort === 'name') rows.sort((a, b) => a.id.localeCompare(b.id));
  else rows.sort((a, b) => (b.provider_count - a.provider_count) || (Number(b.alive) - Number(a.alive)) || a.id.localeCompare(b.id));
  return rows;
}

/**
 * buildRaw(list, {health, catalog, aliasDoc}) — mentah per-provider utk tab Provider.
 * mismatch=true bila id tidak resolve ke rute mana pun (upstream vs katalog beda).
 */
export function buildRaw(list = [], opts = {}) {
  const { health = null, catalog = null, aliasDoc = null, resolveFn = null } = opts;
  return (list ?? []).filter((p) => p && p.enabled !== false).map((p) => {
    const lv = providerLiveness(health, p.name);
    const models = (p.models ?? []).map((m) => {
      const id = m?.id ?? m?.model;
      let routes = 0;
      let canonical = id;
      try {
        if (typeof resolveFn === 'function') {
          const r = resolveFn(id) ?? [];
          routes = r.length;
          if (r.length) canonical = r[0].canonical ?? id;
        }
      } catch { routes = 0; }
      let curated = false;
      if (aliasDoc) {
        const c = canonicalOfDoc(aliasDoc, id);
        curated = aliasDoc.canonicalToAliases.has(c);
        if (routes > 0 && canonical === id && curated) canonical = c;
      }
      // ADDENDUM Raja: 3 field keterangan per baris mentah (parsing otomatis).
      const parts = parseModelParts(id);
      return {
        id, canonical, curated,
        nama_model: parts.nama_model,
        version_model: parts.version_model,
        keterangan_model: parts.keterangan_model,
        alive: lv.alive, latency_ms: lv.latency_ms,
        price_in: m?.price_in ?? m?.price_in_usd_per_1m ?? 0,
        price_out: m?.price_out ?? m?.price_out_usd_per_1m ?? 0,
        mismatch: routes === 0,
      };
    });
    return {
      name: p.name,
      base_url: p.base_url,
      enabled: p.enabled !== false,
      strategy: p.strategy ?? 'round_robin',
      priority: p.priority ?? 50,
      alive: lv.alive,
      status: lv.status,
      latency_ms: lv.latency_ms,
      model_count: models.length,
      keys_total: (p.api_keys ?? (p.api_key ? [p.api_key] : [])).length,
      models,
    };
  });
}

/**
 * applyAliasChanges(doc, {renames, display_order}) — rename/atur, add/curate,
 * remove/un-curate, drag-reorder + override keterangan manual (ADDENDUM Raja).
 * Return {doc, touched}.
 * renames: [{id, display_name?, nama_model?, version_model?, keterangan_model?, add?, remove?}].
 */
export function applyAliasChanges(doc, { renames = [], display_order = null } = {}) {
  const next = {
    ...doc,
    models: { ...(doc?.models ?? {}) },
    display_order: Array.isArray(doc?.display_order) ? [...doc.display_order] : [],
  };
  let touched = false;
  // Cari key doc yang mewakili canonical id (cocok persis atau via canonicalKey).
  const findKey = (id) => {
    if (Object.hasOwn(next.models, id)) return id;
    const k = canonicalKey(id);
    for (const dk of Object.keys(next.models)) {
      if (canonicalKey(dk) === k) return dk;
    }
    return null;
  };
  for (const r of renames) {
    if (!r || typeof r.id !== 'string' || !r.id.trim()) continue;
    const id = r.id.trim();
    if (r.remove === true) {
      const dk = findKey(id);
      if (dk) {
        delete next.models[dk];
        next.display_order = next.display_order.filter((x) => x !== dk);
        touched = true;
      }
      continue;
    }
    // Override keterangan manual (ADDENDUM Raja): nama_model/version_model/
    // keterangan_model tersimpan di alias-config bila dikirim (divalidasi route).
    const hasParts = typeof r.nama_model === 'string' || typeof r.version_model === 'string' || r.keterangan_model !== undefined;
    if (typeof r.display_name === 'string' && r.display_name.trim()) {
      const dk = findKey(id) ?? id;
      const prev = next.models[dk] ?? { aliases: [], price_in: 0, price_out: 0 };
      next.models[dk] = { ...prev, display_name: r.display_name.trim() };
      if (!next.display_order.includes(dk)) next.display_order.push(dk);
      touched = true;
    } else if (r.add === true) {
      const dk = findKey(id) ?? id;
      if (!Object.hasOwn(next.models, dk)) {
        next.models[dk] = { display_name: dk, aliases: [], price_in: 0, price_out: 0 };
        next.display_order.push(dk);
        touched = true;
      }
    }
    if (hasParts) {
      const dk = findKey(id);
      // Fail-closed: override manual HANYA utk canonical yang sudah dikenal
      // (add dulu bila baru) — jangan bikin entri yatim diam-diam.
      if (dk) {
        const prev = next.models[dk] ?? {};
        const entry = { ...prev };
        if (typeof r.nama_model === 'string') entry.nama_model = String(r.nama_model).trim().toLowerCase().slice(0, 40);
        if (typeof r.version_model === 'string') entry.version_model = String(r.version_model).trim().slice(0, 20);
        if (r.keterangan_model !== undefined) {
          entry.keterangan_model = (Array.isArray(r.keterangan_model) ? r.keterangan_model : [])
            .map((x) => String(x ?? '').trim().toLowerCase()).filter(Boolean).slice(0, 12);
        }
        next.models[dk] = entry;
        touched = true;
      }
    }
  }
  if (Array.isArray(display_order)) {
    const clean = display_order.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
    if (clean.length) {
      // Pertahankan yang dikenal tapi tak disebut (append) supaya tak ada yang hilang diam-diam.
      const rest = next.display_order.filter((x) => !clean.includes(x));
      next.display_order = [...clean, ...rest];
      touched = true;
    }
  }
  return { doc: next, touched };
}

/**
 * groupMatches(parts, filter) — cocokkan 3-field keterangan ke filter group.
 * ADDENDUM Raja: group boleh filter by tiap field (ex: group claude =
 * nama_model==claude). Bentuk filter: string (cocok salah satu field) ATAU
 * objek {nama_model?, version_model?, keterangan_model?[]}. Case-insensitive.
 */
export function groupMatches(parts = {}, filter) {
  if (filter == null) return true;
  const nm = String(parts.nama_model ?? '').toLowerCase();
  const vs = String(parts.version_model ?? '').toLowerCase();
  const ket = (Array.isArray(parts.keterangan_model) ? parts.keterangan_model : []).map((x) => String(x ?? '').toLowerCase());
  if (typeof filter === 'string') {
    const f = filter.trim().toLowerCase();
    if (!f) return true;
    return nm === f || vs === f || vs === `v${f}` || f === `v${vs}` || ket.includes(f);
  }
  if (typeof filter !== 'object') return true;
  if (filter.nama_model != null && String(filter.nama_model).trim().toLowerCase() !== nm) return false;
  if (filter.version_model != null && String(filter.version_model).trim().toLowerCase() !== vs) return false;
  if (filter.keterangan_model !== undefined) {
    const want = (Array.isArray(filter.keterangan_model) ? filter.keterangan_model : [filter.keterangan_model])
      .map((x) => String(x ?? '').trim().toLowerCase()).filter(Boolean);
    if (want.length && !want.every((w) => ket.includes(w))) return false;
  }
  return true;
}

/**
 * matchesSearch(parts, id, provider, display_name, q, extra) — filter all-field
 * utk search box MyProvider (server-side `?q=`).
 * APA: q dipisah spasi jadi token AND; tiap token harus cocok SUBSTRING
 *      case-insensitive ke SALAH SATU field: id, canonical, display_name,
 *      nama_model, version_model, tiap item keterangan_model[], provider,
 *      tiap upstream_ids value.
 * KENAPA: 1 token = OR lintas field (recall luas: q="free" -> semua model free;
 *      q="deepseek v4.1" -> deepseek v4.1 semua provider), N token = AND
 *      (presisi). Substring (bukan equality) supaya "deep" ketemu "deepseek".
 * @param {object} parts {nama_model, version_model, keterangan_model[]} (+opsional canonical)
 * @param {string} id id tampil (canonical utk unified, upstream utk raw/v1)
 * @param {string} provider nama provider (unified: join spasi di caller BUKAN di sini)
 * @param {string} display_name nama display ('' bila tak ada, mis. baris /v1)
 * @param {string} q query mentah (kosong/absen = tanpa filter -> true)
 * @param {object} extra opsional {canonical, upstream_ids:{prov:id}}
 */
export function matchesSearch(parts = {}, id = '', provider = '', display_name = '', q = '', extra = {}) {
  const tokens = String(q ?? '').split(/\s+/).map((t) => t.trim().toLowerCase()).filter(Boolean);
  if (!tokens.length) return true;
  const hay = [];
  hay.push(String(id ?? ''));
  const canonical = extra?.canonical ?? parts?.canonical;
  if (canonical != null) hay.push(String(canonical));
  hay.push(String(display_name ?? ''));
  hay.push(String(parts?.nama_model ?? ''));
  hay.push(String(parts?.version_model ?? ''));
  for (const k of (Array.isArray(parts?.keterangan_model) ? parts.keterangan_model : [])) hay.push(String(k ?? ''));
  hay.push(String(provider ?? ''));
  const up = extra?.upstream_ids ?? parts?.upstream_ids;
  if (up && typeof up === 'object') for (const v of Object.values(up)) hay.push(String(v ?? ''));
  const lows = hay.map((h) => h.toLowerCase()).filter((h) => h);
  return tokens.every((tok) => lows.some((h) => h.includes(tok)));
}

/**
 * applySearchToUnified(rows, q) — filter baris unified dgn matchesSearch.
 * Provider di-join spasi supaya token provider ikut jadi kriteria.
 */
export function applySearchToUnified(rows = [], q = '') {
  if (!String(q ?? '').trim()) return rows;
  return (rows ?? []).filter((m) => matchesSearch(
    m ?? {}, m?.id ?? '', (m?.providers ?? []).join(' '), m?.display_name ?? '', q,
    { canonical: m?.canonical, upstream_ids: m?.upstream_ids },
  ));
}

/**
 * applySearchToRaw(rows, q) — filter per model row; provider TANPA model lolos
 * filter TETAP tampil dgn models:[] + match_count (fail-closed: jangan hilangkan
 * provider diam-diam). match_count = jumlah model cocok per provider.
 */
export function applySearchToRaw(rows = [], q = '') {
  if (!String(q ?? '').trim()) {
    return (rows ?? []).map((p) => ({ ...p, match_count: (p?.models ?? []).length }));
  }
  return (rows ?? []).map((p) => {
    const models = (p?.models ?? []).filter((m) => matchesSearch(
      m ?? {}, m?.id ?? '', p?.name ?? '', m?.canonical ?? m?.id ?? '', q,
      { canonical: m?.canonical },
    ));
    return { ...p, models, model_count: models.length, match_count: models.length };
  });
}

/**
 * buildDisplayModels({catalog, overlay, toggles}) — susun array penuh utk jalur
 * PUT /admin/settings/models dari toggle per-canonical. toggles: Map key->enabled
 * dengan key = id canonical ATAU id upstream persis (persis menang).
 */
export function buildDisplayModels({ catalog, overlay = new Map(), toggles = new Map() } = {}) {
  const effEnabled = (upstreamId) => {
    if (toggles.has(upstreamId)) return toggles.get(upstreamId) !== false;
    const k = canonicalKey(upstreamId);
    for (const [tk, v] of toggles) {
      if (tk !== upstreamId && canonicalKey(tk) === k) return v !== false;
    }
    return overlay?.get?.(upstreamId)?.enabled !== false;
  };
  const out = [];
  const seen = new Set();
  if (catalog && typeof catalog.forEach === 'function') {
    for (const [upstreamId, entries] of catalog) {
      seen.add(upstreamId);
      const providers = [...new Set((entries ?? []).map((e) => e.provider))];
      const first = entries?.[0] ?? {};
      out.push({
        id: upstreamId,
        enabled: effEnabled(upstreamId),
        providers,
        price_in: first.price_in_usd_per_1m ?? first.price_in ?? 0,
        price_out: first.price_out_usd_per_1m ?? first.price_out ?? 0,
      });
    }
  }
  // Overlay-only (model OFF yang providernya hilang) tetap dilaporkan.
  try {
    for (const [id, st] of overlay ?? new Map()) {
      if (seen.has(id)) continue;
      out.push({
        id, enabled: toggles.has(id) ? toggles.get(id) !== false : st?.enabled !== false,
        providers: Array.isArray(st?.providers) && st.providers.length ? st.providers : [],
        price_in: st?.price_in ?? 0, price_out: st?.price_out ?? 0,
      });
    }
  } catch { /* overlay bukan Map: abaikan */ }
  return out;
}

export default {
  DEFAULT_ALIASES_FILE, DEFAULT_GROUPS_FILE,
  resolveAliasesFile, resolveGroupsFile,
  canonicalKey, parseModelParts, groupMatches, loadAliasDoc, canonicalOfDoc, writeAliasDoc,
  loadGroupDoc, writeGroupDoc,
  buildUnified, buildRaw, applyAliasChanges, buildDisplayModels,
  matchesSearch, applySearchToUnified, applySearchToRaw,
};
