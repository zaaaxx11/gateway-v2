/**
 * src/alerts.js — alert operasional via webhook (best-effort, TIDAK boleh
 * mengganggu request yang memicu).
 *
 *   sendAlert(event, detail)  -> fire-and-forget POST {event, detail, ts}
 *   - config.alertWebhookUrl kosong -> no-op (return false)
 *   - timeout 5s (AbortSignal), error/timeout ditelan (never throws)
 *   - dedupe per `event` selama 5 menit (in-memory)
 *   - alertThrottled(event, key, detail, windowMs): dedupe per event+key
 *     (dipakai throttle per-model 10 menit di v1.js)
 */

const DEDUPE_MS = 5 * 60 * 1000;
const lastSent = new Map(); // event -> ts

/** true kalau event lolos dedupe window (dan tercatat). */
function shouldSend(event, windowMs) {
  const now = Date.now();
  const prev = lastSent.get(event);
  if (prev !== undefined && now - prev < windowMs) return false;
  lastSent.set(event, now);
  return true;
}

/** Reset state dedupe (dipakai test). */
export function resetAlerts() {
  lastSent.clear();
}

export function alertsEnabled(config) {
  return !!String(config?.alertWebhookUrl ?? '').trim();
}

/**
 * POST JSON ke webhook. Fire-and-forget: mengembalikan promise yang
 * TIDAK PERNAH reject. Pemanggil boleh (dan harus) tidak menunggu.
 */
export function sendAlert(event, detail = {}, config = {}) {
  const url = String(config.alertWebhookUrl ?? '').trim();
  const deps = config.deps ?? {};
  const eventName = String(event ?? 'unknown');
  const windowMs = Number(config.dedupeMs ?? DEDUPE_MS);
  const timeoutMs = Number(config.timeoutMs ?? 5000);
  if (!url) return Promise.resolve(false);
  // Dedupe default per event (5 menit); caller yang sudah throttle sendiri
  // (alertThrottled) bisa bypass lewat noDedupe agar window-nya yang berlaku.
  if (!config.noDedupe && windowMs > 0 && !shouldSend(`sendAlert:${eventName}`, windowMs)) {
    return Promise.resolve(false);
  }
  const body = JSON.stringify({ event: eventName, detail: detail ?? {}, ts: new Date().toISOString() });
  const ctrl = new AbortController();
  const timer = setTimeout(() => { try { ctrl.abort(); } catch { /* noop */ } }, timeoutMs);
  return (async () => {
    try {
      const f = deps.fetchFn ?? fetch;
      const r = await f(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: ctrl.signal,
      });
      if (r && typeof r.status === 'number' && r.status >= 400) {
        (deps.logger ?? console).warn?.(`alerts: webhook ${r.status} utk event=${eventName}`);
      }
      return true;
    } catch {
      return false; // timeout/network — ditelan, request pemicu tidak boleh gagal
    } finally {
      clearTimeout(timer);
    }
  })();
}

/**
 * Dedupe per (event,key) dengan window sendiri — untuk throttle per model.
 * NON-blocking: pemanggil TIDAK menunggu hasil.
 */
export function alertThrottled(event, key, detail = {}, config = {}) {
  if (!alertsEnabled(config)) return;
  if (!shouldSend(`${event}:${key}`, Number(config.windowMs ?? 10 * 60 * 1000))) return;
  void sendAlert(event, detail, { ...config, noDedupe: true });
}