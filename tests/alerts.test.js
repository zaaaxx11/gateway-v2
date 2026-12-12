/**
 * tests/alerts.test.js — kontrak src/alerts.js (webhook alert, best-effort).
 *   sendAlert(event, detail, cfg):
 *     - alertWebhookUrl kosong            -> no-op (false, tanpa fetch)
 *     - URL ada                           -> POST JSON {event, detail, ts}, dedupe 5 menit
 *     - fetch melempar / timeout 5s       -> TIDAK reject (swallowed)
 *     - dedupe window berulang event sama -> hanya 1 fetch
 *   alertThrottled(event, key, ...)       -> dedupe per event+key (window sendiri)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendAlert, alertThrottled, resetAlerts } from '../src/alerts.js';

const URL = 'https://example.test/hook';

/** Mock fetch global yang mencatat panggilan; fetchFn menang error/timeout. */
function mockFetch(impl) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts, body: opts?.body ? JSON.parse(opts.body) : null });
    if (impl) await impl(opts);
    return { ok: true, status: 200 };
  };
  fn.calls = calls;
  return fn;
}

test('sendAlert: tanpa URL -> no-op, fetchFn tidak dipanggil', async () => {
  const fn = mockFetch();
  const ok = await sendAlert('evt', { a: 1 }, { alertWebhookUrl: '', deps: { fetchFn: fn } });
  assert.equal(ok, false);
  assert.equal(fn.calls.length, 0, 'URL kosong = alert mati total');
});

test('sendAlert: POST JSON {event, detail, ts} + dedupe 5 menit', async () => {
  resetAlerts();
  const fn = mockFetch();
  const cfg = { alertWebhookUrl: URL, deps: { fetchFn: fn } };

  await sendAlert('provider_circuit_open', { provider: 'pA', fails: 2 }, cfg);
  assert.equal(fn.calls.length, 1);
  const c = fn.calls[0];
  assert.equal(c.url, URL);
  assert.equal(c.opts.method, 'POST');
  assert.equal(c.opts.headers['content-type'], 'application/json');
  assert.equal(c.body.event, 'provider_circuit_open');
  assert.deepEqual(c.body.detail, { provider: 'pA', fails: 2 });
  assert.equal(typeof c.body.ts, 'string', 'ts harus ISO string');

  await sendAlert('provider_circuit_open', { provider: 'pB' }, cfg);
  await sendAlert('provider_circuit_open', { provider: 'pC' }, cfg);
  assert.equal(fn.calls.length, 1, 'event sama dalam 5 menit -> dedupe');

  await sendAlert('tier_demote', { model: 'm1' }, cfg);
  assert.equal(fn.calls.length, 2, 'event beda tetap terkirim');
});

test('sendAlert: dedupe bisa di-reset (resetAlerts) untuk test/loop lain', async () => {
  resetAlerts();
  const fn = mockFetch();
  const cfg = { alertWebhookUrl: URL, deps: { fetchFn: fn } };
  await sendAlert('evt_x', {}, cfg);
  await sendAlert('evt_x', {}, cfg);
  assert.equal(fn.calls.length, 1);
  resetAlerts();
  await sendAlert('evt_x', {}, cfg);
  assert.equal(fn.calls.length, 2);
});

test('sendAlert: error/lempar dari fetch TIDAK jadi rejection (promise resolve false)', async () => {
  resetAlerts();
  const fn = mockFetch(() => { throw new Error('network down'); });
  const cfg = { alertWebhookUrl: URL, deps: { fetchFn: fn } };
  // await normal — kalau sendAlert melempar, test ini gagal sendiri.
  assert.equal(await sendAlert('evt_err', {}, cfg), false);

  // juga versi fire-and-forget: unhandled rejection jangan muncul.
  resetAlerts();
  void sendAlert('evt_ff', {}, cfg);
  await new Promise((r) => setTimeout(r, 10));
});

test('sendAlert: timeout 5s dipakai (AbortSignal terpasang)', async () => {
  resetAlerts();
  let seenSignal = null;
  const fn = mockFetch();
  const origWrap = fn;
  const wrapped = async (url, opts) => { seenSignal = opts.signal; return origWrap(url, opts); };
  const cfg = { alertWebhookUrl: URL, timeoutMs: 1234, deps: { fetchFn: wrapped } };
  await sendAlert('evt_to', {}, cfg);
  assert.ok(seenSignal instanceof AbortSignal, 'AbortController wajib untuk timeout');
});

test('alertThrottled: tanpa URL = no-op; dedupe per key + window 10 menit', async () => {
  resetAlerts();
  const fn = mockFetch();
  // tanpa URL -> tidak ada fetch sama sekali (non-blocking)
  alertThrottled('usage_status_anomaly', 'm1', { status: 'disconnect' }, { alertWebhookUrl: '' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fn.calls.length, 0);

  const cfg = { alertWebhookUrl: URL, windowMs: 600_000, deps: { fetchFn: fn } };
  alertThrottled('usage_status_anomaly', 'm1', { status: 'disconnect' }, cfg);
  alertThrottled('usage_status_anomaly', 'm1', { status: 'disconnect' }, cfg); // model sama -> dedupe
  alertThrottled('usage_status_anomaly', 'm2', { status: 'disconnect' }, cfg); // model beda -> lolos
  alertThrottled('usage_status_anomaly', 'm1', { status: 'disconnect' }, cfg); // m1 masih dedupe
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fn.calls.length, 2, 'throttle 1 alert per model: m1 sekali, m2 sekali');
});