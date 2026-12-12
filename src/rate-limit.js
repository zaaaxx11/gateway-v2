/**
 * src/rate-limit.js — CAP RPM GLOBAL (semua user) + opsi konkurensi (FRAMEWORK v2 §3.1).
 *
 * createGlobalLimiter({ rpm = 500, maxConcurrency = 0, now = Date.now })
 *   -> { acquire(), release(), stats(), reset(), rpm, maxConcurrency }
 *
 * - RPM: sliding-window 60 detik, dihitung lintas SEMUA key/user (bukan per-user).
 *   acquire() -> { ok:false, retry_after } kalau laju sudah >= rpm.
 * - Konkurensi: jumlah request hidup bersamaan; maxConcurrency=0/<=0 => nonaktif.
 *   acquire() -> { ok:false, concurrency:true, retry_after:1 } kalau slot penuh.
 * - acquire() yang ok WAJIB diikuti release() (akhir request / stream selesai).
 * - Satu proses (gateway), jadi akurat lintas user tanpa Redis.
 */

export function createGlobalLimiter({ rpm = 500, maxConcurrency = 0, now = Date.now } = {}) {
  const limit = Number(rpm);
  const rpmCap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0; // 0 = nonaktif
  const concCap = Number.isFinite(Number(maxConcurrency)) && Number(maxConcurrency) > 0 ? Math.floor(Number(maxConcurrency)) : 0;
  let window = []; // daftar timestamp request diterima
  let inflight = 0;

  function prune(t) {
    window = window.filter((ts) => t - ts < 60_000);
  }

  function acquire() {
    const t = now();
    prune(t);
    if (concCap && inflight >= concCap) return { ok: false, concurrency: true, retry_after: 1 };
    if (rpmCap && window.length >= rpmCap) {
      const retryAfter = Math.max(1, Math.ceil((60_000 - (t - window[0])) / 1000));
      return { ok: false, retry_after: retryAfter };
    }
    window.push(t);
    inflight += 1;
    return { ok: true };
  }

  function release() {
    if (inflight > 0) inflight -= 1;
  }

  function stats() {
    const t = now();
    prune(t);
    return { rpm: rpmCap, max_concurrency: concCap, in_window: window.length, inflight, remaining: rpmCap ? Math.max(0, rpmCap - window.length) : null };
  }

  function reset() {
    window = [];
    inflight = 0;
  }

  return { acquire, release, stats, reset, rpm: rpmCap, maxConcurrency: concCap };
}

export default createGlobalLimiter;