/**
 * src/model-settings.js — persistensi ON/OFF model (FRAMEWORK v2 §4).
 *
 * Kontrak:
 *   ensureMeta(db)   -> pastikan tabel model_settings_meta + baris id=1 ada (idempoten).
 *   readModelState(db) -> { version, source, overlay: Map<modelId, meta> }
 *       overlay[model].enabled === false  => model dimatikan admin, WAJIB hilang dari GET /v1/models.
 *       Model yang tidak ada di overlay dianggap ON (backward-compat DB lama).
 *   writeModelState(db, { expectedVersion, source, models }) -> { conflict, version, enabled, disabled }
 *       Atomik: catat overlay (model ON + OFF), update version/source. Model OFF tetap tersimpan
 *       dengan enabled:false EKSPLISIT (bukan undefined — JSON.stringify membuang undefined).
 *   applyModelState(list, overlay) -> salin list provider dgn model OFF dibuang (untuk deps.providers.list).
 *   filterCatalogByState(catalog, overlay) -> Map baru hanya model yang ON (untuk deps.providers.catalog).
 */

import { transaction } from './db.js';

export async function ensureMeta(db) {
  await db.exec(
    `CREATE TABLE IF NOT EXISTS model_settings_meta (
       id INTEGER PRIMARY KEY,
       version INTEGER NOT NULL,
       source TEXT NOT NULL,
       updated_at INTEGER NOT NULL DEFAULT (unixepoch())
     )`,
  );
  // Use upsert pattern that works in both SQLite and PG
  const existing = await db.prepare('SELECT id FROM model_settings_meta WHERE id=1').get();
  if (!existing) {
    await db.prepare("INSERT INTO model_settings_meta(id,version,source,updated_at) VALUES(1,1,'local',unixepoch())").run();
  }
}

/** Baca overlay status ON/OFF dari penyimpanan (round-trip GET setelah PUT). */
export async function readModelState(db) {
  await ensureMeta(db);
  const meta = await db.prepare('SELECT version, source FROM model_settings_meta WHERE id=1').get();
  const overlay = new Map();
  try {
    const rows = await db
      .prepare('SELECT model, enabled, providers, price_in, price_out, updated_at FROM model_settings_state')
      .all();
    for (const r of rows) {
      let providers = [];
      try {
        providers = JSON.parse(r.providers ?? '[]');
      } catch {
        providers = [];
      }
      overlay.set(r.model, {
        enabled: Number(r.enabled) === 1,
        providers,
        price_in: r.price_in,
        price_out: r.price_out,
        updated_at: r.updated_at,
      });
    }
  } catch {
    // DB lama belum punya tabel model_settings_state -> semua model dianggap ON.
  }
  return { version: meta?.version ?? 1, source: meta?.source ?? 'local', overlay };
}

/**
 * Tulis status model + bump version, dalam satu transaksi.
 * `models` = array mentah body PUT (kontrak FRAMEWORK §4).
 * Return { conflict, version, enabled, disabled }.
 */
export async function writeModelState(db, { expectedVersion, source = 'local', models, enabled = [], disabled = [], mutate = null } = {}) {
  await ensureMeta(db);
  await db.exec(
    `CREATE TABLE IF NOT EXISTS model_settings_state (
       model       TEXT PRIMARY KEY,
       enabled     INTEGER NOT NULL,
       providers   TEXT NOT NULL DEFAULT '[]',
       price_in    REAL NOT NULL DEFAULT 0,
       price_out   REAL NOT NULL DEFAULT 0,
       updated_at  INTEGER NOT NULL DEFAULT (unixepoch())
     )`,
  );
  // WAJIB lewat transaction(): di PG tiap db.prepare() mengambil koneksi pool sendiri,
  // sehingga BEGIN/COMMIT manual di koneksi berbeda tidak atomik dan meninggalkan
  // koneksi "in transaction" di pool (gejala: 25P02 current transaction is aborted).
  return transaction(db, async (tx) => {
    const meta = await tx.prepare('SELECT version FROM model_settings_meta WHERE id=1').get();
    if (Number(expectedVersion) !== meta.version) {
      return { conflict: true, version: meta.version };
    }
    const up = await tx.prepare(
      `INSERT INTO model_settings_state(model, enabled, providers, price_in, price_out, updated_at)
       VALUES(?,?,?,?,?,unixepoch())
       ON CONFLICT(model) DO UPDATE SET enabled=excluded.enabled, providers=excluded.providers,
         price_in=excluded.price_in, price_out=excluded.price_out, updated_at=excluded.updated_at`,
    );
    for (const m of models ?? []) {
      if (!m || typeof m.id !== 'string' || !m.id) continue;
      await up.run(m.id, m.enabled === false ? 0 : 1, JSON.stringify(m.providers ?? []), Number(m.price_in) || 0, Number(m.price_out) || 0);
    }
    // mutate menerima txDb (bukan db global) supaya tulis pricing ikut transaksi yang sama.
    if (typeof mutate === 'function') await mutate(tx);
    const version = meta.version + 1;
    await tx.prepare('UPDATE model_settings_meta SET version=?, source=?, updated_at=unixepoch() WHERE id=1').run(version, source);
    return { conflict: false, version, enabled, disabled };
  });
}

/** Salin provider list dengan model OFF dibuang (deps.providers.list). */
export function applyModelState(list = [], overlay = new Map()) {
  const off = new Set([...overlay.entries()].filter(([, m]) => m.enabled === false).map(([id]) => id));
  return (list ?? []).map((p) => ({
    ...p,
    models: (p.models ?? []).filter((m) => !off.has(m.id)),
  }));
}

/** Map katalog baru tanpa model OFF (deps.providers.catalog) supaya /v1/models & chat menolak model OFF. */
export function filterCatalogByState(catalog, overlay = new Map()) {
  const out = new Map();
  if (!catalog || typeof catalog.forEach !== 'function') return out;
  for (const [id, entries] of catalog) {
    const st = overlay.get(id);
    if (st && st.enabled === false) continue;
    out.set(id, entries);
  }
  return out;
}