/**
 * src/health.js — realtime health checker (PLAN §5, T4).
 * createHealthChecker({providers, probeFn, timeoutMs=5000, intervalMs=45000,
 *                      circuitFailures=2, ewmaAlpha=0.3})
 *   -> { start, stop, runOnce, getStatus(modelId), getModels(), stateFor(name), observe(name, {ok,latency_ms}) }
 *
 * - runOnce: probe SEMUA provider enabled PARALEL (Promise.allSettled).
 * - Timeout DIENFORCE SENDIRI (Promise.race + AbortController) -> probeFn hang dihitung gagal.
 * - Circuit breaker: >=circuitFailures gagal berturut -> 'dead'; 1 sukses -> 'alive' + reset.
 * - EWMA (KEPUTUSAN F): sampel pertama inisialisasi; selain itu lat = (1-a)*prev + a*new, a=0.3.
 * - getModels()/getStatus() membaca CACHE, tidak pernah probe.
 */

import { loadProvidersSync } from './providers.js';

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

export function createHealthChecker(opts = {}) {
  const {
    probeFn,
    timeoutMs = 5000,
    intervalMs = 45000,
    circuitFailures = 2,
    ewmaAlpha = 0.3,
    onChange = null,
    staleMs = 300_000, // status lebih tua dari ini dianggap 'unknown' (bukan alive)
    // Dipanggil sekali saat circuit breaker provider BUKA (status -> 'dead').
    // Best-effort: error di hook jangan ganggu probe (mis. utk alert webhook).
    onCircuitOpen = null,
  } = opts;

  const states = new Map(); // name -> {provider, name, status, latency_ms, fails, last_check_at, last_error}

  /** Normalisasi sumber provider -> array list enabled (dipakai ctor & sync). */
  function normalizeList(P) {
    if (Array.isArray(P)) return P.filter((p) => p.enabled !== false);
    if (P && (P.registry || P.list)) return [...(P.registry ? P.registry.values() : P.list)].filter((p) => p.enabled !== false);
    if (P && P.file) return [...loadProvidersSync({ file: P.file, env: P.env ?? process.env }).registry.values()].filter((p) => p.enabled !== false);
    return [];
  }

  function replaceStates(list) {
    const keep = new Set(list.map((p) => p.name));
    for (const name of [...states.keys()]) if (!keep.has(name)) states.delete(name);
    for (const p of list) {
      const prev = states.get(p.name);
      if (prev) prev.provider = p; // nama sama -> pertahankan status/latency, refresh katalog
      else states.set(p.name, {
        provider: p,
        name: p.name,
        status: 'unknown',
        latency_ms: null,
        fails: 0,
        last_check_at: 0,
        last_error: null,
      });
    }
  }

  replaceStates(normalizeList(opts.providers));

  /** Sinkronkan daftar provider saat providers.json berubah (admin reload) tanpa restart.
   *  Bentuk input sama dengan opsi konstruktor: array | {list} | {registry} | {file,env}. */
  function sync(providers) {
    replaceStates(normalizeList(providers));
  }

  /** Status dianggap valid hanya kalau pemeriksaan terakhir masih segar.
   *  Health sekarang on-demand (tanpa probe latar), jadi status bisa basi —
   *  provider yang 'alive' 10 menit lalu tapi sekarang 402 tidak boleh diprioritaskan. */
  function fresh(name, now = Date.now()) {
    const st = states.get(name);
    if (!st || !st.last_check_at) return false;
    return (now / 1000 - st.last_check_at) * 1000 <= staleMs;
  }

  function stateOf(name) {
    return states.get(name) ?? null;
  }

  function applyResult(name, { ok, latency_ms, error } = {}) {
    const st = stateOf(name);
    if (!st) return;
    st.last_check_at = Math.floor(Date.now() / 1000);
    if (ok) {
      st.status = 'alive';
      st.fails = 0;
      st.last_error = null;
      if (Number.isFinite(Number(latency_ms))) {
        const v = Number(latency_ms);
        st.latency_ms = st.latency_ms == null ? round3(v) : round3((1 - ewmaAlpha) * st.latency_ms + ewmaAlpha * v);
      }
    } else {
      st.fails += 1;
      st.last_error = error ?? 'probe failed';
      if (st.fails >= circuitFailures && st.status !== 'dead') {
        // Transisi ke 'dead' = circuit BUKA: alert sekali (bukan tiap failure).
        st.status = 'dead';
        if (typeof onCircuitOpen === 'function') {
          try { onCircuitOpen(st.name, { fails: st.fails, last_error: st.last_error }); }
          catch { /* hook best-effort; jangan ganggu probe */ }
        }
      }
    }
    if (typeof onChange === 'function') {
      try { onChange(name, { status: st.status, latency_ms: st.latency_ms, last_error: st.last_error }); }
      catch { /* onChange best-effort; jangan ganggu probe */ }
    }
  }

  async function probeWithTimeout(st) {
    const ctrl = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { ctrl.abort(); } catch { /* noop */ }
        reject(new Error(`timeout ${timeoutMs}ms`));
      }, timeoutMs);
    });
    // CATATAN: timer ini TIDAK boleh di-unref — justru ia yang menahan event loop
    // selama probe hang menunggu dipotong (test #11).
    try {
      return await Promise.race([
        Promise.resolve().then(() => probeFn(st.provider, { signal: ctrl.signal, timeoutMs })),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  let running = null; // single-flight guard
  async function runOnce() {
    if (running) return running;
    running = (async () => {
      const results = await Promise.allSettled(
        [...states.values()].map(async (st) => {
          try {
            const r = await probeWithTimeout(st);
            applyResult(st.name, {
              ok: !!(r && r.ok),
              latency_ms: r?.latency_ms,
              error: r && !r.ok ? r.error : undefined,
            });
          } catch (err) {
            applyResult(st.name, { ok: false, error: err?.message ?? String(err) });
          }
        }),
      );
      running = null;
      return results;
    })();
    return running;
  }

  let timer = null;
  function start() {
    if (timer) return;
    timer = setInterval(() => {
      runOnce().catch(() => { /* error tercatat di state; jangan bocor ke interval */ });
    }, intervalMs);
    if (typeof timer?.unref === 'function') timer.unref();
    runOnce().catch(() => {});
  }
  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  /** Model mana saja (dari katalog provider enabled) yang punya provider status 'alive'. */
  function aliveProvidersForModel(modelId) {
    const out = [];
    for (const st of states.values()) {
      if ((st.provider?.models ?? []).some((m) => m.id === modelId)) out.push(st);
    }
    return out;
  }

  function getStatus(modelId) {
    const rel = aliveProvidersForModel(modelId);
    if (!rel.length) return { id: modelId, status: 'unknown', alive: false, providers: [] };
    const alive = rel.some((s) => s.status === 'alive');
    const status = alive ? 'alive' : rel.every((s) => s.status === 'dead') ? 'dead' : 'unknown';
    const lats = rel.filter((s) => s.status === 'alive' && Number.isFinite(s.latency_ms)).map((s) => s.latency_ms);
    return {
      id: modelId,
      status,
      alive,
      latency_ms: lats.length ? Math.min(...lats) : null,
      providers: rel.map((s) => s.name),
    };
  }

  /** Daftar model dari CACHE (untuk GET /v1/models) — tidak pernah probe.
   *  Satu entri per (model, provider) dari katalog provider — field provider SELALU ada
   *  (kontrak v1 route: dedupe & filter ?provider= butuh field ini). */
  function getModels() {
    const out = [];
    for (const st of states.values()) {
      for (const m of st.provider?.models ?? []) {
        out.push({
          id: m.id,
          object: 'model',
          provider: st.name,
          status: st.status ?? 'unknown',
          alive: st.status === 'alive',
          latency_ms: st.latency_ms ?? null,
          last_error: st.last_error ?? null,
          last_check_at: st.last_check_at ?? 0,
        });
      }
    }
    return out;
  }

  return {
    start,
    stop,
    runOnce,
    getStatus,
    getModels,
    sync,
    stateFor: (name) => stateOf(name),
    getStatusFor: (name) => stateOf(name),
    fresh,
    observe: (name, { ok, latency_ms, error } = {}) => applyResult(name, { ok, latency_ms, error }),
    // Lifetime restore: seed state dari baris model_reachability (pas boot).
    hydrate(name, { status, latency_ms, last_error } = {}) {
      const st = stateOf(name);
      if (!st) return;
      if (status) st.status = status;
      if (Number.isFinite(Number(latency_ms))) st.latency_ms = Number(latency_ms);
      if (last_error != null) st.last_error = last_error;
    },
  };
}
