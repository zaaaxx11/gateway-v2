/**
 * src/retry.js — retry helpers untuk gateway sibuk / upstream transient.
 * Dipakai di v1 routes; pure, no IO selain sleep.
 * - isRetryable: status 0/timeout + 429/5xx + network keywords -> true.
 * - backoffMs: base 250ms, jitter 0-100ms, cap 2s — paling efisien: 1 retry cukup,
 *   tidak tahan koneksi lama, Claude Code juga retry di sisi client (Retry-After).
 * - sleep: Promise-based, non-blocking.
 */
export function isRetryable({ status, error, errText } = {}) {
  if (status === 0) return true;
  const s = Number(status);
  if ([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524].includes(s)) return true;
  const e = String(error ?? errText ?? '').toLowerCase();
  if (!e) return false;
  if (e.includes('timeout') || e.includes('unavailable') || e.includes('econn') || e.includes('socket') || e.includes('reset') || e.includes('overloaded') || e.includes('busy') || e.includes('temporar')) return true;
  return false;
}

export function backoffMs(attempt = 0, base = 250, cap = 2000) {
  const jitter = Math.floor(Math.random() * 100);
  return Math.min(cap, Math.floor(base * Math.pow(1.8, attempt)) + jitter);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Retry-After (detik) dari upstream error json / header text, fallback ke backoff. */
export function parseRetryAfter(errText, fallbackMs = 600) {
  const t = String(errText ?? '');
  const m = t.match(/retry.*?after\s*[:\s]+(\d+)/i) || t.match(/try again in (\d+)s/i);
  if (m) {
    const s = Number(m[1]);
    if (Number.isFinite(s) && s > 0 && s <= 60) return s * 1000;
  }
  return fallbackMs;
}
