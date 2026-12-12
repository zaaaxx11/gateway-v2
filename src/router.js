/**
 * src/router.js — rantai failover (PLAN §5, T3/T5).
 * pickProviders({providers|catalog, model, health, exclude, preferAlive}) -> array nama provider.
 *   urutan: alive dulu (health, jika preferAlive) -> priority kecil dulu -> round-robin stabil seri.
 * modelLock: cooldown per (model, provider).
 */

const rrCounters = new Map(); // model -> int (cursor round-robin global, stabil antar panggilan)

function catalogOf(providers) {
  if (!providers) return null;
  if (providers instanceof Map) return providers;
  if (providers.catalog) return providers.catalog;
  return null;
}

export function pickProviders(opts = {}) {
  const { providers, catalog: catalogOpt, model, health, exclude = [], preferAlive = true, promptTokens = null } = opts;
  const catalog = catalogOpt ?? catalogOf(providers);
  if (!catalog || !model) return [];
  const entries = (catalog.get ? catalog.get(model) : catalog[model]) ?? [];
  const excluded = new Set(exclude);
  let cands = entries.filter((e) => !excluded.has(e.provider));
  if (!cands.length) return [];

  // ---------------------------------------------------------------- kapasitas konteks
  // ATURAN: provider yang BATAS KONTEKSNYA lebih kecil dari perkiraan prompt tidak
  // mungkin melayani request ini — dia hanya akan membalas 400 context_length_exceeded
  // (atau lebih buruk: menggantung sampai timeout). Melewatinya lebih dulu memotong
  // ongkos ~4-120 detik per request.
  // PENGAMAN: kalau SEMUA kandidat tidak muat, filter DIBATALKAN — lebih baik
  // mencoba daripada menolak request (upstream tetap punya kesempatan terakhir).
  // CATATAN: `max_context_tokens` null/undefined = TIDAK dibatasi. Wajib dicek
  // `!= null` lebih dulu — `Number(null) === 0` sehingga tanpa cek ini provider
  // tanpa batas justru dianggap berbatas 0 token.
  if (Number.isFinite(promptTokens) && promptTokens > 0) {
    const fits = cands.filter((e) => {
      if (e.max_context_tokens == null) return true;
      const lim = Number(e.max_context_tokens);
      return !Number.isFinite(lim) || lim >= promptTokens;
    });
    if (fits.length) cands = fits;
  }

  const aliveOf = (name) => {
    if (!health) return null; // tidak ada info health
    try {
      if (typeof health.isAlive === 'function') return !!health.isAlive(name);
      const s = typeof health.getStatus === 'function' ? health.getStatus(name) : health[name];
      if (!s) return null;
      const alive = s === true || s.alive === true || s.status === 'alive';
      if (!alive) return false;
      // Status 'alive' yang sudah basi (health on-demand, tanpa probe latar) TIDAK
      // boleh diprioritaskan — anggap unknown supaya urutan jatuh ke prioritas/round-robin.
      if (typeof health.fresh === 'function' && !health.fresh(name)) return null;
      return true;
    } catch {
      return null;
    }
  };

  // bucket: usable (alive segar ATAU unknown) / dead
  // CATATAN: 'alive' yang basi TIDAK boleh naik di atas provider berprioritas lebih baik
  // yang statusnya unknown — itu bikin request jatuh ke provider lambat (mis. provider-x
  // yang menyuntik system prompt ~500 token) padahal nvidia priority 1 sehat.
  const groups = { usable: [], dead: [] };
  for (const e of cands) {
    const a = preferAlive ? aliveOf(e.provider) : null;
    groups[a === false ? 'dead' : 'usable'].push(e);
  }

  const sortGroup = (arr) => {
    if (!arr.length) return arr;
    const minPrio = Math.min(...arr.map((e) => e.priority ?? 50));
    const tied = arr.filter((e) => (e.priority ?? 50) === minPrio);
    let rotated = tied;
    if (tied.length > 1) {
      const key = String(model);
      const c = rrCounters.get(key) ?? 0;
      rrCounters.set(key, (c + 1) % tied.length);
      rotated = [...tied.slice(c % tied.length), ...tied.slice(0, c % tied.length)];
    }
    const rest = arr.filter((e) => (e.priority ?? 50) !== minPrio).sort((a, b) => (a.priority ?? 50) - (b.priority ?? 50));
    return [...rotated, ...rest];
  };

  const ordered = preferAlive
    ? [...sortGroup(groups.usable), ...sortGroup(groups.dead)]
    : sortGroup(cands);
  return [...new Set(ordered.map((e) => e.provider))];
}

/* ------------------------------------------------------------ model lock (cooldown) */
const LOCK_MS = 10_000; // 10s — cepat recovery
const LOCK_FAILURES = 5; // baru lock setelah 5x gagal
const lockState = new Map(); // model -> Map<provider, {failures, until}>

export const modelLock = {
  noteFailure(model, provider, now = Date.now()) {
    if (!lockState.has(model)) lockState.set(model, new Map());
    const per = lockState.get(model);
    const rec = per.get(provider) ?? { failures: 0, until: 0 };
    rec.failures += 1;
    if (rec.failures >= LOCK_FAILURES) {
      rec.until = now + LOCK_MS;
      rec.failures = 0;
    }
    per.set(provider, rec);
    return rec;
  },
  isCoolingDown(model, provider, now = Date.now()) {
    const rec = lockState.get(model)?.get(provider);
    if (!rec) return false;
    if (rec.until > now) return true;
    if (rec.until) lockState.get(model).delete(provider);
    return false;
  },
  failures(model, provider) {
    return lockState.get(model)?.get(provider)?.failures ?? 0;
  },
  reset(model, provider) {
    if (model === undefined) lockState.clear();
    else if (provider === undefined) lockState.delete(model);
    else lockState.get(model)?.delete(provider);
  },
};
/* ------------------------------------------------------------ rate limiter (per provider, token bucket) */
const RL_DEFAULT_RATE = 1_000_000_000;        // effectively unlimited
const RL_DEFAULT_BURST = 1_000_000_000;       // unlimited burst
const rlState = new Map();         // provider -> {tokens, max, lastRefill}

export const rateLimiter = {
  /** Try to consume 1 token. Returns true if allowed. */
  allow(provider, rate = RL_DEFAULT_RATE, burst = RL_DEFAULT_BURST) {
    if (!rlState.has(provider)) {
      rlState.set(provider, { tokens: burst, max: burst, lastRefill: Date.now() });
    }
    const lim = rlState.get(provider);
    const now = Date.now();
    const elapsed = (now - lim.lastRefill) / 1000;
    lim.tokens = Math.min(lim.max, lim.tokens + elapsed * rate);
    lim.lastRefill = now;
    if (lim.tokens >= 1) {
      lim.tokens -= 1;
      return true;
    }
    return false;
  },
  /** Current token count (for debugging) */
  tokens(provider) {
    const lim = rlState.get(provider);
    if (!lim) return RL_DEFAULT_BURST;
    const elapsed = (Date.now() - lim.lastRefill) / 1000;
    return Math.min(lim.max, lim.tokens + elapsed * RL_DEFAULT_RATE);
  },
  reset(provider) {
    if (provider === undefined) rlState.clear();
    else rlState.delete(provider);
  },
};
