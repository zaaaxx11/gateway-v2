/**
 * src/model-status.js — reachability per-model (agregasi lintas provider) + persist di PG.
 *
 * Realtime models (PLAN models-realtime §2):
 *  - aggregateModelStatus({health}) -> [ModelStatus] ter-dedup per model id (lintas provider).
 *    reachable = ada provider yang alive. last_error = keterangan tak reachable (mismatch/
 *    http_xxx/timeout/dead/unknown-route). Persist ke model_reachability supaya LIFETIME
 *    (gak ilang pas restart) — restore ke health pas boot.
 */

export function aggregateModelStatus({ health } = {}) {
  const rows = (health && typeof health.getModels === 'function' ? health.getModels() : []) || [];
  const byModel = new Map();
  for (const e of rows) {
    const id = e?.id;
    if (id == null) continue;
    let m = byModel.get(id);
    if (!m) {
      m = {
        id,
        status: 'unknown',
        alive: false,
        latency_ms: null,
        last_error: null,
        providers: [],
      };
      byModel.set(id, m);
    }
    m.providers.push(e.provider);
    if (e.alive) {
      m.alive = true;
      if (Number.isFinite(e.latency_ms) && e.latency_ms != null) {
        m.latency_ms = m.latency_ms == null ? e.latency_ms : Math.min(m.latency_ms, e.latency_ms);
      }
    } else if (e.last_error) {
      if (m.last_error == null || !String(m.last_error).includes(String(e.last_error))) {
        m.last_error = m.last_error ? `${m.last_error}; ${e.last_error}` : e.last_error;
      }
    }
  }
  const out = [];
  for (const m of byModel.values()) {
    const reachable = m.alive;
    const status = reachable ? 'alive' : 'dead';
    // keterangan error kalau tak reachable: pakai last_error yg tercatat, atau flag mismatch/unknown.
    let last_error = m.last_error;
    if (!reachable && last_error == null) last_error = 'unknown route';
    out.push({
      id: m.id,
      status,
      alive: reachable,
      reachable,
      latency_ms: m.latency_ms,
      last_error: reachable ? null : last_error,
      providers: m.providers,
    });
  }
  return out;
}

/** Upsert seluruh [ModelStatus] ke tabel model_reachability (idempotent). return jumlah ditulis. */
export async function persistModelStatus(db, models) {
  const now = Math.floor(Date.now() / 1000);
  let n = 0;
  for (const m of models || []) {
    const stmt =
      "INSERT INTO model_reachability (model, status, latency_ms, last_error, providers_serving, last_check_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(model) DO UPDATE SET status=excluded.status, latency_ms=excluded.latency_ms, " +
      "last_error=excluded.last_error, providers_serving=excluded.providers_serving, " +
      "last_check_at=excluded.last_check_at, updated_at=excluded.updated_at";
    await db
      .prepare(stmt)
      .run(
        m.id,
        m.status ?? 'unknown',
        m.latency_ms == null ? null : Number(m.latency_ms),
        m.last_error == null ? null : String(m.last_error),
        JSON.stringify(m.providers ?? []),
        now,
        now,
      );
    n += 1;
  }
  return n;
}

/** Muat seluruh model_reachability -> [{model,status,latency_ms,last_error,providers_serving}]. */
export async function loadModelStatus(db) {
  const rows = await db.prepare("SELECT model, status, latency_ms, last_error, providers_serving FROM model_reachability").all();
  return (rows || []).map((r) => ({
    model: r.model,
    status: r.status,
    latency_ms: r.latency_ms,
    last_error: r.last_error,
    providers_serving: r.providers_serving,
  }));
}
