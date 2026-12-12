/**
 * src/model-sync.js — SELALU SYNC MODEL (hanya model; provider/key/strategy tak disentuh).
 *
 * Health latar sudah OFF (on-demand). Sync ini cuma `GET /v1/models` per provider
 * (1 req/provider/siklus) supaya katalog tetap segar tanpa spam.
 *
 * Aturan: model baru upstream -> tambah; hilang -> hapus; model di config/model-denylist.json
 * (EOL/404/known-dead) -> TIDAK PERNAH ditambah lagi.
 * Interval: settings `model_sync_interval_s` (0 = off), hot-reload tiap siklus.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { getGatewaySetting } from './settings.js';

const DENY = new URL('../config/model-denylist.json', import.meta.url);
const DEFAULT_S = 900;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
let timer = null;
let last = { at: null, ok: null, added: 0, removed: 0, kept: 0, detail: null };

export function getLastModelSync() { return { ...last }; }

function loadDeny() {
  try {
    if (!existsSync(DENY)) return {};
    const j = JSON.parse(readFileSync(DENY, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch { return {}; }
}
function saveDeny(d) {
  try { writeFileSync(DENY, JSON.stringify(d, null, 2) + '\n'); } catch { /* best-effort */ }
}

/** Catat model mati (EOL/404) supaya sync tak menghidupkannya lagi. */
export function denyModels(provider, models, reason = 'manual') {
  const d = loadDeny();
  const k = String(provider).toLowerCase();
  d[k] = d[k] || {};
  for (const m of models) d[k][m] = { reason, at: new Date().toISOString() };
  saveDeny(d);
  return Object.keys(d[k]).length;
}

async function fetchModels(p) {
  const base = String(p.base_url || '').replace(/\/+$/, '');
  if (!base) return { ok: false, error: 'no base_url' };
  const key = (p.api_keys && p.api_keys[0]) || p.api_key || null;
  const h = { 'user-agent': UA, accept: 'application/json' };
  if (key) h.authorization = `Bearer ${key}`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const r = await fetch(`${base}/v1/models`, { headers: h, signal: ctrl.signal });
    if (!r.ok) return { ok: false, error: `http_${r.status}` };
    const j = await r.json();
    return { ok: true, ids: (j?.data || []).map((m) => m?.id).filter((x) => typeof x === 'string' && x) };
  } catch (e) {
    return { ok: false, error: e?.name === 'AbortError' ? 'timeout' : 'unreachable' };
  } finally { clearTimeout(t); }
}

/** Satu siklus: hanya daftar model yang diubah. Tidak pernah throw. */
export async function syncModelsOnce(deps = {}) {
  const list = deps.providers?.list || [];
  const deny = loadDeny();
  const detail = [];
  let added = 0, removed = 0, kept = 0;
  for (const p of list.filter((x) => x && x.enabled !== false)) {
    const r = await fetchModels(p);
    if (!r.ok) { detail.push({ name: p.name, ok: false, error: r.error }); continue; }
    const dm = deny[String(p.name).toLowerCase()] || {};
    const allow = r.ids.filter((id) => !dm[id]);
    const cur = (p.models || []).map((m) => m.id);
    const curSet = new Set(cur);
    const allowSet = new Set(allow);
    const next = (p.models || []).filter((m) => allowSet.has(m.id));
    const before = next.length;
    for (const id of allow) if (!curSet.has(id)) next.push({ id, price_in: 0, price_out: 0 });
    const a = next.length - before;
    p.models = next;
    added += a;
    removed += Math.max(0, cur.length - next.length);
    kept += next.length;
    detail.push({ name: p.name, ok: true, added: a, total: next.length, upstream: r.ids.length });
  }
  last = { at: new Date().toISOString(), ok: true, added, removed, kept, detail };
  return { added, removed, kept, providers: detail };
}

/** Sync + persist providers.json + reload runtime (hanya kalau daftar model berubah). */
export async function runModelSync(deps = {}) {
  try {
    const cfg = deps.config ?? {};
    const pf = cfg.providersFile || cfg.providers_file;
    const mapOf = (list) => JSON.stringify((list || []).map((p) => [p.name, (p.models || []).map((m) => m.id)]));
    // Snapshot dari FILE (bukan memori) supaya perubahan nyata terdeteksi.
    let before = '';
    if (pf) {
      try {
        const arr = JSON.parse(readFileSync(pf, 'utf8'));
        before = mapOf(Array.isArray(arr) ? arr : (arr?.providers ?? []));
      } catch { before = ''; }
    }
    const out = await syncModelsOnce(deps);
    const after = mapOf(deps.providers?.list);
    if (before === after) return { ...out, changed: false };
    if (pf) {
      const { writeProvidersFile } = await import('./providers.js');
      writeProvidersFile(pf, deps.providers.list);
    }
    if (deps.providers?.reload) await deps.providers.reload();
    return { ...out, changed: true };
  } catch (e) {
    last = { ...last, ok: false, error: e?.message ?? String(e) };
    return { changed: false, error: e?.message ?? String(e) };
  }
}

/** Loop periodik. Interval dibaca ulang tiap siklus (hot-reload via settings). */
export function startModelSync(deps = {}) {
  if (timer) clearInterval(timer);
  const tick = async () => {
    let secs = DEFAULT_S;
    try { secs = Number(await getGatewaySetting(deps.db, 'model_sync_interval_s', DEFAULT_S)); } catch { /* default */ }
    if (!Number.isFinite(secs) || secs <= 0) return; // 0 = mati
    await runModelSync(deps);
    timer = setTimeout(tick, secs * 1000);
    timer.unref?.();
  };
  timer = setTimeout(tick, 5_000); // jeda 5s setelah boot
  timer.unref?.();
  return { stop: () => { if (timer) clearTimeout(timer); timer = null; } };
}