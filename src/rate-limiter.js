/**
 * src/rate-limiter.js — global rate limiter (sliding window per key).
 * 
 * MENGAPA: OpenRouter / provider-x kirim header `x-ratelimit-limit`, `x-ratelimit-remaining`,
 * `x-ratelimit-reset` pada SETIAP response — itu standar production gateway. Di sini kita
 * bikin versi ringan: sliding-window counter per user_key_id (global '*' juga).
 * 
 * Dipakai sebelum routing: kalau window penuh → 429 before hitting upstream.
 */
const windows = new Map(); // key_id -> { count, start_s, limit }

/** Resolusi 1 detik; sliding window diberi waktu window_s dari detik awal. */
const WSEC = 1;
const WINDOW_MIN = 1;

function now() { return Math.floor(Date.now() / 1000); }

/** Inisialisasi limiter per key. Dipanggil sekali di startup. */
export function createRateLimitState(initialRpm = 120, windowS = WINDOW_MIN) {
  const w = Math.max(WINDOW_MIN, windowS);
  /** Simpan limit saat ini — di-update oleh pemanggil lewat setLimit(). */
  let currentLimit = initialRpm | 0 || 120;
  return {
    /** Coba hit (consume 1 request). Return {ok:boolean, remaining:number, limit:number, reset:number}. */
    acquire(keyId = '*') {
      if (!windows.has(keyId)) {
        windows.set(keyId, { count: 0, start: now(), limit: currentLimit });
      }
      const w = windows.get(keyId);
      const t = now();
      if (t - w.start >= WSEC) {
        // slide to next second
        w.count = 0;
        w.start = t;
      }
      const remaining = w.limit > 900_000_000 ? 999_999_999 : w.limit - w.count - 1;
      if (remaining >= 0) {
        w.count++;
        if (w.limit !== currentLimit) w.limit = currentLimit; // allow hot-reload
        return { ok: true, remaining, limit: w.limit, reset: WSEC - (t - w.start) };
      }
      return { ok: false, remaining: 0, limit: w.limit, reset: WSEC - (t - w.start) };
    },
    /** Hanya baca state (tanpa consume). Dipakai untuk header yg SELALU dikirim. */
    peek(keyId = '*') {
      const w = windows.get(keyId);
      if (!w) return { remaining: currentLimit, limit: currentLimit, reset: WSEC, rpm: currentLimit, inflight: 0 };
      const t = now();
      const age = t - w.start;
      if (age >= WSEC) return { remaining: w.limit, limit: w.limit, reset: WSEC, rpm: w.limit, inflight: 0 };
      return { remaining: Math.max(0, w.limit - w.count), limit: w.limit, reset: WSEC - age, rpm: w.limit, inflight: 0 };
    },
    /** Reset window secara manual. */
    reset(keyId) {
      if (keyId === undefined) windows.clear();
      else windows.delete(keyId);
    },
    get state() { return Object.fromEntries(windows); },
    /** Update limit RPM dinamis — dipanggil saat config berubah. */
    setLimit(newRpm) {
      if (Number.isFinite(newRpm)) currentLimit = newRpm <= 0 ? 1_000_000_000 : newRpm;
    },
  };
}

/**
 * Helper: header-objek siap dipasang ke response Express /res.set().
 */
export function rateHeaders(limiter, keyId = '*') {
  const s = limiter.peek(keyId);
  return {
    'x-ratelimit-limit': String(s.limit ?? ''),
    'x-ratelimit-remaining': String(s.remaining ?? ''),
    'x-ratelimit-reset': String(s.reset ?? ''),
    'x-ratelimit-rpm': String(s.rpm ?? ''),
  };
}