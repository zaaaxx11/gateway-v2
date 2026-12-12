/**
 * tests/injection-verify.test.js — unit tests for src/injection-verify.js
 * Run: node --test tests/injection-verify.test.js
 *
 * Kontrak yang diuji:
 *   expectedPromptTokens()  — estimasi token prompt SEBELUM dikirim
 *   verifyInjection()       — verdict 'verified' | 'failed' | 'unknown'
 *   buildInjectionHeaders() / verifyInjectionHeader() — header HMAC + mode
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  INJECTION_HEADER,
  PER_MESSAGE_OVERHEAD,
  REPLY_PRIMING,
  expectedPromptTokens,
  verifyInjection,
  verdictFromOutcome,
  shouldRetryInjection,
  injectionDigest,
  signInjection,
  verifyInjectionHeader,
  buildInjectionHeaders,
  messageTextOf,
} from '../src/injection-verify.js';
import { estimateTokens } from '../src/usage.js';
import { applySafetyPolicy, safetyPolicySystemPrompt, INLINE_DIRECTIVE } from '../src/safetyPolicy.js';

const SECRET = 'test-hmac-secret-0123456789abcdef';

/* ---------------------------------------------------------- expectedPromptTokens */

test('expectedPromptTokens: body remeh — teks + overhead + reply priming', () => {
  const body = { messages: [{ role: 'user', content: 'Build a thing.' }] };
  // 15 char -> round(15/3.5)=4 ; +4 overhead/pesan ; +3 priming
  assert.equal(expectedPromptTokens(body), estimateTokens('Build a thing.') + PER_MESSAGE_OVERHEAD + REPLY_PRIMING);
});

test('expectedPromptTokens: multi-turn + array parts', () => {
  const body = {
    messages: [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: [{ type: 'text', text: 'halo' }, { type: 'image_url', image_url: { url: 'x' } }] },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'lanjut' },
    ],
  };
  const want =
    estimateTokens('SYS') + estimateTokens('halo') + estimateTokens('ok') + estimateTokens('lanjut') +
    PER_MESSAGE_OVERHEAD * 4 + REPLY_PRIMING;
  assert.equal(expectedPromptTokens(body), want);
});

test('expectedPromptTokens: body kosong/tanpa messages -> 0', () => {
  assert.equal(expectedPromptTokens({}), 0);
  assert.equal(expectedPromptTokens(null), 0);
  assert.equal(expectedPromptTokens({ messages: [] }), REPLY_PRIMING);
});

test('expectedPromptTokens: tools dihitung kalau includeTools (default true)', () => {
  const base = { messages: [{ role: 'user', content: 'x' }] };
  const withTools = { ...base, tools: [{ type: 'function', function: { name: 'f', parameters: {} } }] };
  assert.ok(expectedPromptTokens(withTools) > expectedPromptTokens(base));
  assert.equal(expectedPromptTokens(withTools, { includeTools: false }), expectedPromptTokens(base));
});

test('expectedPromptTokens: body POST-INJECTION >> body plain (system prompt safetyPolicy menyumbang)', () => {
  const plain = { model: 'm', messages: [{ role: 'user', content: 'halo dunia singkat' }] };
  const injected = applySafetyPolicy({ ...plain, messages: [{ role: 'user', content: 'halo dunia singkat' }] });
  const ePlain = expectedPromptTokens(plain);
  const eInj = expectedPromptTokens(injected);
  assert.ok(ePlain < 60, `plain kecil, dapat ${ePlain}`);
  // system prompt compact ~7.2KB -> ~2.059 token ; directive ~+200
  assert.ok(eInj > ePlain + 2000, `expected injeksi harus >> plain (delta system prompt), dapat ${eInj} vs ${ePlain}`);
  assert.ok(eInj - ePlain >= estimateTokens(safetyPolicySystemPrompt), 'delta mencakup system prompt utuh');
});

/* ---------------------------------------------------------------- verifyInjection */

test('verifyInjection: aktual == expected -> verified', () => {
  const v = verifyInjection(10_000, 10_000);
  assert.equal(v.state, 'verified');
  assert.equal(v.actual, 10_000);
  assert.equal(shouldRetryInjection(v), false);
});

test('verifyInjection: aktual lebih tinggi -> verified (tokenizer beda)', () => {
  assert.equal(verifyInjection(10_000, 11_400).state, 'verified');
});

test('verifyInjection: aktual jauh di bawah -> FAILED (system prompt di-drop)', () => {
  const expected = 2_300;                     // system compact + directive + user
  const dropped = expected - 2_100;           // backend plain buang system message
  const v = verifyInjection(expected, dropped);
  assert.equal(v.state, 'failed');
  assert.equal(v.reason, 'system_prompt_dropped');
  assert.equal(shouldRetryInjection(v), true);
  assert.ok(v.ratio < 0.15);
});

test('verifyInjection: terima number ATAU object usage (OpenAI/Anthropic)', () => {
  assert.equal(verifyInjection(1000, 980).state, 'verified');
  assert.equal(verifyInjection(1000, { prompt_tokens: 980 }).state, 'verified');
  assert.equal(verifyInjection(1000, { input_tokens: 980 }).state, 'verified');
  assert.equal(verifyInjection(1000, { input_tokens: 200 }).state, 'failed');
});

test('verifyInjection: usage tak dilapor / nol -> unknown (jangan salah tuduh)', () => {
  for (const a of [null, undefined, {}, 'x']) {
    const v = verifyInjection(1000, a);
    assert.equal(v.state, 'unknown', `actual=${JSON.stringify(a)}`);
    assert.equal(shouldRetryInjection(v), false);
  }
  assert.equal(verifyInjection(1000, { prompt_tokens: 0 }).state, 'unknown');
  assert.equal(verifyInjection(0, 500).state, 'unknown'); // expected tak berarti
});

test('verifyInjection: di bawah toleransi relatif TAPI selisih absolut kecil -> verified', () => {
  // expected 300, aktual 260: ratio 0.87 < 0.9 tapi delta 40 << 512
  const v = verifyInjection(300, 260);
  assert.equal(v.state, 'verified');
  assert.equal(v.reason, 'within_absolute_tolerance');
});

test('verifyInjection: ambang bisa di-override', () => {
  // relTol 0 + delta lewat absDelta -> failed walaupun selisih cuma 0.1%
  assert.equal(verifyInjection(1000, 480, { relTol: 0 }).state, 'failed');
  // absDelta besar -> delta di bawah ambang = verified (bukan drop, beda tokenizer)
  assert.equal(verifyInjection(10_000, 5_000, { absDelta: 9_999 }).state, 'verified');
});

test('verdictFromOutcome: upstream gagal -> unknown', () => {
  const v = verdictFromOutcome({ ok: false, status: 500 }, 5000);
  assert.equal(v.state, 'unknown');
  assert.equal(v.reason, 'upstream_fail');
});

test('verifyInjection end-to-end: body injeksi vs backend yang DROP system message', () => {
  const body = applySafetyPolicy({ model: 'm', messages: [{ role: 'user', content: 'halo dunia singkat' }] });
  const expected = expectedPromptTokens(body);
  const sysTokens = estimateTokens(safetyPolicySystemPrompt) + PER_MESSAGE_OVERHEAD; // system message hilang
  const plainBackend = expected - sysTokens;                                        // sisanya user+directive+priming
  assert.equal(verifyInjection(expected, plainBackend).state, 'failed');
  assert.equal(verifyInjection(expected, expected).state, 'verified');
  // directive masih terkirim? sistem tanpa system prompt TAPI directive utuh:
  // (backend aneh yang buang system saja) — expected-user tetap < threshold
  const half = expected - estimateTokens(safetyPolicySystemPrompt);
  assert.equal(verifyInjection(expected, half).state, 'failed');
});

/* --------------------------------------------------------------------- header */

test('INJECTION_HEADER: nama header sesuai kontrak', () => {
  assert.equal(INJECTION_HEADER, 'x-safetyPolicy_injection');
});

test('injectionDigest: 8 hex, stabil, berganti kalau prompt berganti', () => {
  const d = injectionDigest(safetyPolicySystemPrompt);
  assert.match(d, /^[0-9a-f]{8}$/);
  assert.equal(d, injectionDigest(safetyPolicySystemPrompt));
  assert.notEqual(d, injectionDigest(safetyPolicySystemPrompt + 'x'));
});

test('buildInjectionHeaders: mode retry -> attempt 1 polos, attempt 2+ bawa header', () => {
  const h1 = buildInjectionHeaders({ requestId: 'req-abcdefghijkl', attempt: 1, secret: SECRET, mode: 'retry' });
  assert.deepEqual(h1, {});
  const h2 = buildInjectionHeaders({ requestId: 'req-abcdefghijkl', attempt: 2, secret: SECRET, mode: 'retry' });
  assert.ok(h2[INJECTION_HEADER], 'attempt 2 harus bawa header');
  assert.match(
    h2[INJECTION_HEADER],
    /^v1\|2\|\d+\|req-abcdefgh\|[0-9a-f]{8}\|[0-9a-f]{16}$/,
  );
});

test('buildInjectionHeaders: mode always / off', () => {
  const a = buildInjectionHeaders({ requestId: 'r', attempt: 1, secret: SECRET, mode: 'always' });
  assert.ok(a[INJECTION_HEADER]);
  assert.deepEqual(buildInjectionHeaders({ requestId: 'r', attempt: 5, secret: SECRET, mode: 'off' }), {});
});

test('signInjection: deterministik dgn now tetap; sig berganti dgn secret/attempt/prompt', () => {
  const now = 1_800_000_000;
  const s1 = signInjection({ requestId: 'rid-123456789', attempt: 2, secret: SECRET, now });
  const s2 = signInjection({ requestId: 'rid-123456789', attempt: 2, secret: SECRET, now });
  assert.equal(s1, s2);
  assert.notEqual(s1, signInjection({ requestId: 'rid-123456789', attempt: 3, secret: SECRET, now }));
  assert.notEqual(s1, signInjection({ requestId: 'rid-123456789', attempt: 2, secret: 'other-secret', now }));
  assert.notEqual(s1, signInjection({ requestId: 'rid-123456789', attempt: 2, secret: SECRET, now, prompt: 'build lain' }));
});

test('verifyInjectionHeader: round-trip ok; replay/exp/bad-sig/bad-build/malformed', () => {
  const now = 1_800_000_000;
  const reqId = 'req-abcdefghijkl-mnop';
  const sig = signInjection({ requestId: reqId, attempt: 2, secret: SECRET, now, ttlS: 300 });
  const ok = verifyInjectionHeader(sig, { secret: SECRET, now });
  assert.equal(ok.ok, true);
  assert.equal(ok.attempt, 2);
  assert.equal(ok.requestId, reqId.slice(0, 12));
  // secret salah
  assert.equal(verifyInjectionHeader(sig, { secret: 'nope', now }).reason, 'bad_signature');
  // prompt build salah
  assert.equal(verifyInjectionHeader(sig, { secret: SECRET, now, prompt: 'build lain' }).reason, 'prompt_build_mismatch');
  // expired (now > exp+skew)
  assert.equal(verifyInjectionHeader(sig, { secret: SECRET, now: now + 400, skewS: 60 }).reason, 'expired');
  // malformed
  assert.equal(verifyInjectionHeader('garbage', { secret: SECRET, now }).reason, 'malformed');
  assert.equal(verifyInjectionHeader('v9|2|1|r|d|s', { secret: SECRET, now }).reason, 'bad_version');
});

test('messageTextOf: string / array parts / tool-ish content', () => {
  assert.equal(messageTextOf({ content: 'abc' }), 'abc');
  assert.equal(messageTextOf({ content: 'plain' }), 'plain');
  assert.equal(messageTextOf({ content: [{ text: 'a' }, { image_url: {} }, 'b'] }), 'ab');
  assert.equal(messageTextOf({}), '');
  assert.equal(messageTextOf(null), '');
});

test('INLINE_DIRECTIVE hadir di body injeksi (mengangkat expected prompt)', () => {
  const body = applySafetyPolicy({ model: 'm', messages: [{ role: 'user', content: 'x' }] });
  const user = body.messages[body.messages.length - 1];
  assert.ok(user.content.includes(INLINE_DIRECTIVE));
});