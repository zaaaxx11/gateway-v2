/**
 * tests/admin-session.test.js — hardening admin auth (session cookie + IP allowlist).
 * Kontrak:
 *   POST   /admin/session {key} benar  -> 200 {ok:true} + Set-Cookie gw_admin_session
 *                                        (HttpOnly, SameSite=Strict, Max-Age=43200)
 *   POST   /admin/session {key} salah  -> 403 forbidden ; >5x/menit per-IP -> 403
 *   DELETE /admin/session             -> 200 {ok:true} + cookie dibuang (Max-Age=0)
 *   verifyAdminSession: cookie valid ATAU header x-admin-key (compat) -> lolos;
 *                       keduanya salah -> 403 (fail-closed seperti requireAdmin lama)
 *   ipAllowlist: kosong -> nonaktif ; IP terdaftar -> lolos ; IP asing -> 403
 *   signSessionCookie -> verifySessionCookie: valid / expired / signature-dipalsukan -> null
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  signSessionCookie,
  verifySessionCookie,
  verifyAdminSession,
  ipAllowlist,
  sessionEndpoints,
  resetLoginLimiter,
  SESSION_COOKIE,
} from '../src/admin-session.js';
import { loadConfig } from '../src/config.js';

const TEST_KEY = 'test-admin-key-please-change-32chars-min';

function req(method) {
  return { method, headers: {}, app: {}, socket: { remoteAddress: '203.0.113.7' } };
}
function res() {
  return {
    statusCode: 200, headers: {}, body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    set(k, v) { this.headers[k.toLowerCase()] = v; return this; },
  };
}

/* ── sign/verify ─────────────────────────────────────────────────────────── */
test('session: cookie valid lolos, expired/palsukan -> 403 (fail-closed)', () => {
  const now = 1_700_000_000_000;
  const cookie = signSessionCookie(TEST_KEY, 12 * 3600 * 1000, now);
  assert.ok(cookie.startsWith(String(Math.floor((now + 12 * 3600 * 1000) / 1000)) + '.'), 'format <expiry>.<hmac>');

  // valid (12h TTL — cookie disign dengan waktu NYATA supaya belum kedaluwarsa)
  const liveCookie = signSessionCookie(TEST_KEY);
  const mw = verifyAdminSession({ config: { adminKey: TEST_KEY } });
  const rNone = res();
  mw(req('GET'), rNone, () => { throw new Error('next TIDAK boleh dipanggil tanpa sesi'); });
  assert.equal(rNone.statusCode, 403, 'fail-closed tanpa cookie/header');

  const reqOk = req('GET');
  reqOk.headers.cookie = `${SESSION_COOKIE}=${liveCookie}`;
  assert.equal(mw(reqOk, res(), () => 'next-ok'), 'next-ok');

  // expired (ttl 0 -> expiry <= now)
  const expCookie = signSessionCookie(TEST_KEY, 0, now);
  const reqExp = req('GET');
  reqExp.headers.cookie = `${SESSION_COOKIE}=${expCookie}`;
  const rExp = res();
  mw(reqExp, rExp, () => { throw new Error('next TIDAK boleh dipanggil untuk cookie kedaluwarsa'); });
  assert.equal(rExp.statusCode, 403, 'cookie kedaluwarsa -> 403');

  // signature dipalsukan
  const bad = cookie.slice(0, cookie.indexOf('.')) + '.deadbeef';
  const reqBad = req('GET');
  reqBad.headers.cookie = `${SESSION_COOKIE}=${bad}`;
  const rBad = res();
  mw(reqBad, rBad, () => { throw new Error('next TIDAK boleh dipanggil untuk HMAC palsu'); });
  assert.equal(rBad.statusCode, 403, 'HMAC salah -> 403');

  // header x-admin-key lama tetap jalan (compat)
  const reqHdr = req('GET');
  reqHdr.headers['x-admin-key'] = TEST_KEY;
  assert.equal(mw(reqHdr, res(), () => 'hdr-next'), 'hdr-next', 'compat header harus lolos');

  // verifySessionCookie langsung
  assert.equal(verifySessionCookie(cookie, TEST_KEY, now + 3600_000), Math.floor((now + 12 * 3600 * 1000) / 1000));
  assert.equal(verifySessionCookie(expCookie, TEST_KEY), null, 'expired');
  assert.equal(verifySessionCookie(bad, TEST_KEY), null, 'signature salah');
  assert.equal(verifySessionCookie('garbage', TEST_KEY), null, 'format rusak');
  assert.equal(verifySessionCookie(cookie, 'other-key'), null, 'key beda');
});

/* ── HTTP: session endpoints ─────────────────────────────────────────────── */
test('http: POST /admin/session benar -> Set-Cookie HttpOnly; salah -> 403', async () => {
  const resOk = res();
  sessionEndpoints({ config: { adminKey: TEST_KEY } }).login(
    { ...req('POST'), body: { key: TEST_KEY } }, resOk,
  );
  assert.equal(resOk.statusCode, 200);
  assert.equal(resOk.body?.ok, true);
  const setCookie = resOk.headers['set-cookie'];
  assert.ok(setCookie, 'Set-Cookie wajib ada');
  for (const part of [SESSION_COOKIE, 'HttpOnly', 'SameSite=Strict', 'Max-Age=43200', 'Path=/']) {
    assert.ok(setCookie.includes(part), `Set-Cookie harus mengandung ${part}: ${setCookie}`);
  }

  const resBad = res();
  sessionEndpoints({ config: { adminKey: TEST_KEY } }).login(
    { ...req('POST'), body: { key: 'salah' } }, resBad,
  );
  assert.equal(resBad.statusCode, 403);
  assert.equal(resBad.body?.ok, undefined);
});

test('http: rate-limit login 5/menit per-IP -> percobaan ke-6 ditolak 403', () => {
  resetLoginLimiter();
  const ep = sessionEndpoints({ config: { adminKey: TEST_KEY } });
  const ip = req('POST');
  ip.socket.remoteAddress = '203.0.113.9';
  for (let i = 0; i < 5; i++) ep.login({ ...ip, body: { key: 'salah' } }, res());
  const sixth = res();
  ep.login({ ...ip, body: { key: TEST_KEY } }, sixth);
  assert.equal(sixth.statusCode, 403, 'limiter harus menahan walau key benar');
  assert.match(String(sixth.body?.error?.message ?? ''), /Terlalu banyak/);
});

test('http: DELETE /admin/session -> {ok:true} + cookie dibuang (Max-Age=0)', () => {
  const r = res();
  sessionEndpoints({ config: { adminKey: TEST_KEY } }).logout(req('DELETE'), r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body?.ok, true);
  const setCookie = r.headers['set-cookie'];
  assert.ok(setCookie.includes(SESSION_COOKIE) && setCookie.includes('Max-Age=0'), 'cookie harus di-clear');
});

/* ── IP allowlist ───────────────────────────────────────────────────────── */
test('ipAllowlist: kosong -> nonaktif; IP terdaftar -> lolos; asing -> 403', () => {
  // kosong (config tanpa adminIpAllowlist) -> pass-through (next dipanggil)
  let passed = false;
  ipAllowlist({ config: {} })(req('GET'), res(), () => { passed = true; });
  assert.equal(passed, true, 'allowlist kosong = nonaktif (next dipanggil)');

  // set -> IP kenal lolos
  const cfg = { adminIpAllowlist: ['203.0.113.7'] };
  const mw = ipAllowlist({ config: cfg });
  passed = false;
  mw(req('POST'), res(), () => { passed = true; });
  assert.equal(passed, true, 'IP terdaftar lolos');

  // set -> IP asing 403
  const rDeny = res();
  const stranger = req('GET');
  stranger.socket.remoteAddress = '198.51.100.3';
  mw(stranger, rDeny, () => { throw new Error('IP asing harus ditolak'); });
  assert.equal(rDeny.statusCode, 403);

  // IPv4-mapped IPv6 dinormalisasi
  const mapped = req('GET');
  mapped.socket.remoteAddress = '::ffff:203.0.113.7';
  assert.equal(mw(mapped, res(), () => 'next'), 'next', '::ffff: prefix dinormalkan');
});

/* ── loadConfig env ─────────────────────────────────────────────────────── */
test('config: ADMIN_IP_ALLOWLIST CSV -> array, ALERT_WEBHOOK_URL dibaca', () => {
  const cfg = loadConfig({
    ADMIN_KEY: 'x'.repeat(32),
    HMAC_SECRET: 'y'.repeat(32),
    ADMIN_IP_ALLOWLIST: ' 10.0.0.1 , 10.0.0.2 ',
    ALERT_WEBHOOK_URL: ' https://example.test/hook ',
  });
  assert.deepEqual(cfg.adminIpAllowlist, ['10.0.0.1', '10.0.0.2']);
  assert.equal(cfg.alertWebhookUrl, 'https://example.test/hook');

  const cfg2 = loadConfig({ ADMIN_KEY: 'x'.repeat(32), HMAC_SECRET: 'y'.repeat(32) });
  assert.deepEqual(cfg2.adminIpAllowlist, [], 'default kosong = nonaktif');
  assert.equal(cfg2.alertWebhookUrl, '');
});