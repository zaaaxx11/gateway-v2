/**
 * src/injection-verify.js — deteksi "injeksi gagal" (system prompt di-drop
 * backend) + header `x-safetyPolicy_injection` untuk auto-retry provider/key lain.
 *
 * MASALAH (terukur di provider-x-01/deepseek safetyPolicy): backend safetyPolicy
 * load-balance request antar instance "safetyPolicy" (membawa system prompt
 * injeksi) dan instance plain (membuang system prompt). Kalau instance plain
 * yang kebagi request, model menjawab TANPA persona — dari luar terlihat
 * seperti refusal acak (~25% miss di sampel 8-run).
 *
 * DETEKSI: gateway tahu PERSIS berapa token yang dikirim — system prompt
 * safetyPolicy (~2.059 tok versi compact / ~38.240 tok versi penuh) + inline
 * directive + pesan + overhead template chat. Backend melapor
 * `usage.prompt_tokens`. Kalau aktual JAUH di bawah expected → system prompt
 * di-drop → attempt dianggap GAGAL, walau HTTP 200 dan teks terlihat wajar.
 *
 * AKSI: anggap attempt gagal → rotasi provider/key berikutnya. Setiap attempt
 * KE-2+ membawa header `x-safetyPolicy_injection` (HMAC-signed, TTL pendek,
 * TIDAK membawa isi prompt) supaya backend load-balancer memaksa instance
 * safetyPolicy alih-alih plain.
 *
 * Kontrak:
 *   expectedPromptTokens(body, opts) -> int          — estimasi token prompt
 *                                                       SEBELUM dikirim
 *   verifyInjection(expected, actual, opts) -> verdict
 *     verdict.state: 'verified' | 'failed' | 'unknown'
 *       verified : actual >= expected*(1-relTol)     — prompt utuh
 *       failed   : actual << expected (drop)         — rotasi provider/key
 *       unknown  : usage tak dilapor / verify off    — jangan salah tuduh
 *   buildInjectionHeaders({requestId, attempt, secret, prompt, mode}) -> {}
 *   verifyInjectionHeader(value, {secret, prompt, now}) -> {ok, ...}  (sisi backend)
 */
import { createHmac, createHash } from 'node:crypto';
import { estimateTokens } from './usage.js';
import { safetyPolicySystemPrompt } from './safetyPolicy.js';

export const INJECTION_HEADER = 'x-safetyPolicy_injection';

/** Overhead envelope template chat per pesan (role + pemisah) — konservatif. */
export const PER_MESSAGE_OVERHEAD = 4;
/** Token reply-priming (assistant turn preamble) yang ditambahkan backend. */
export const REPLY_PRIMING = 3;
/** Toleransi relatif default: 10% (tokenizer backend vs estimasi char/3.5). */
export const DEFAULT_REL_TOL = 0.1;
/** Ambang absolut default: 512 token — di bawah ini jangan curiga (prompt remeh). */
export const DEFAULT_ABS_DELTA = 512;
/** TTL default signature header (detik). */
export const DEFAULT_HEADER_TTL_S = 300;
/** Versi format signature header (`v1|attempt|exp|rid|digest|sig`). */
export const HEADER_VERSION = 'v1';

/* ------------------------------------------------------------------ expected */

/** Teks murni sebuah message OpenAI (string | array parts | tool content). */
export function messageTextOf(message) {
  if (message == null) return '';
  const c = typeof message === 'string' ? message : message.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    let out = '';
    for (const part of c) {
      if (typeof part === 'string') out += part;
      else if (typeof part?.text === 'string') out += part.text;
    }
    return out;
  }
  return '';
}

/**
 * expectedPromptTokens(body, opts) — perkiraan prompt_tokens SEBELUM dikirim.
 * Dipanggil pada body APA ADANYA posting injeksi (system prompt + directive
 * sudah menyatu) supaya angkanya mewakili kontrak kita ke upstream.
 *
 * opts:
 *   overheadPerMessage : token overhead template per pesan (default 4)
 *   includeTools       : hitung body.tools sebagai bagian prompt (default true)
 *   extraTokens        : tambahan manual (mis. nama/fungsi call priming)
 */
export function expectedPromptTokens(body, opts = {}) {
  const perMsg = Number.isFinite(opts.overheadPerMessage) ? opts.overheadPerMessage : PER_MESSAGE_OVERHEAD;
  const includeTools = opts.includeTools !== false;
  const extra = Number(opts.extraTokens) || 0;
  if (!body || !Array.isArray(body.messages)) return extra > 0 ? extra : 0;
  let total = 0;
  for (const m of body.messages) {
    const text = messageTextOf(m);
    total += estimateTokens(text);
    total += perMsg;
  }
  total += REPLY_PRIMING;
  if (includeTools && Array.isArray(body.tools) && body.tools.length) {
    total += estimateTokens(JSON.stringify(body.tools));
  }
  return total + extra;
}

/* -------------------------------------------------------------------- verify */

/**
 * verifyInjection(expected, actual, opts) -> verdict
 * @param expected     int — dari expectedPromptTokens(body)
 * @param actual       number | {prompt_tokens} | {input_tokens} | null — usage upstream
 * @param opts.relTol     float 0..1 (default 0.1)  — selisih relatif wajar
 * @param opts.absDelta   int (default 512)         — ambang absolut token
 * @returns {{state, expected, actual, ratio, delta, reason}}
 *   state 'failed' HANYA kalau actual < expected*(1-relTol) DAN selisih > absDelta
 *   (dua syarat — cegah false positif saat prompt pendek / tokenizer beda).
 */
export function verifyInjection(expected, actual, opts = {}) {
  const relTol = Number.isFinite(opts.relTol) && opts.relTol >= 0 ? opts.relTol : DEFAULT_REL_TOL;
  const absDelta = Number.isFinite(opts.absDelta) ? opts.absDelta : DEFAULT_ABS_DELTA;
  const exp = Number(expected) || 0;

  let act = null;
  if (typeof actual === 'number') act = actual;
  else if (actual && typeof actual === 'object') {
    const raw = actual.prompt_tokens ?? actual.input_tokens ?? null;
    act = raw == null ? null : Number(raw) || 0;
  }

  if (exp <= 0) return { state: 'unknown', expected: exp, actual: act, ratio: null, delta: null, reason: 'no_expected' };
  if (act == null) return { state: 'unknown', expected: exp, actual: act, ratio: null, delta: null, reason: 'no_usage_reported' };
  if (act <= 0) return { state: 'unknown', expected: exp, actual: 0, ratio: 0, delta: exp, reason: 'zero_usage_reported' };

  const ratio = act / exp;
  const delta = exp - act;
  const floor = exp * (1 - relTol);
  if (act >= floor) return { state: 'verified', expected: exp, actual: act, ratio, delta, reason: 'prompt_intact' };
  if (delta > absDelta) {
    return { state: 'failed', expected: exp, actual: act, ratio, delta, reason: 'system_prompt_dropped' };
  }
  // Di bawah toleransi relatif TAPI selisih absolut kecil — beda tokenizer,
  // bukan drop. Jangan bakar provider karena ini.
  return { state: 'verified', expected: exp, actual: act, ratio, delta, reason: 'within_absolute_tolerance' };
}

/** Convenience: verdict langsung dari hasil forward*() ({ok, usage}). */
export function verdictFromOutcome(out, expected, opts = {}) {
  if (!out || out.ok !== true) return { state: 'unknown', expected, actual: null, ratio: null, delta: null, reason: 'upstream_fail' };
  return verifyInjection(expected, out.usage, opts);
}

/** True kalau verdict menuntut retry ke provider/key lain. */
export function shouldRetryInjection(verdict) {
  return !!verdict && verdict.state === 'failed';
}

/* ------------------------------------------------------------------- header */

/**
 * Digest 8-hex dari system prompt — penanda BUILDNya (bukan isinya).
 * Backend bisa cocokkan: build mana yang diminta gateway.
 */
export function injectionDigest(prompt = safetyPolicySystemPrompt) {
  return createHash('sha256').update(String(prompt ?? '')).digest('hex').slice(0, 8);
}

/**
 * signInjection({requestId, attempt, secret, prompt, now, ttlS}) -> string
 * Format: `v1|<attempt>|<exp-unix>|<rid12>|<promptDigest8>|<sig16>`
 *   sig = HMAC-SHA256(secret, `v1|attempt|exp|rid|digest`) — 16 hex pertama.
 * Tidak membawa isi prompt; aman untuk log dan header.
 */
export function signInjection({
  requestId,
  attempt = 1,
  secret,
  prompt = safetyPolicySystemPrompt,
  now = Math.floor(Date.now() / 1000),
  ttlS = DEFAULT_HEADER_TTL_S,
}) {
  const exp = now + Math.max(1, Number(ttlS) || DEFAULT_HEADER_TTL_S);
  const rid = String(requestId ?? 'unknown').slice(0, 12);
  const digest = injectionDigest(prompt);
  const body = `${HEADER_VERSION}|${attempt}|${exp}|${rid}|${digest}`;
  const sig = createHmac('sha256', String(secret ?? '')).update(body).digest('hex').slice(0, 16);
  return `${body}|${sig}`;
}

/**
 * verifyInjectionHeader(value, {secret, prompt, now, skewS}) -> {ok, ...}
 * Sisi BACKEND: validasi header dari gateway. skewS = toleransi clock (detik).
 */
export function verifyInjectionHeader(value, opts = {}) {
  const now = Math.floor(Number(opts.now ?? Date.now() / 1000));
  const skewS = Number.isFinite(opts.skewS) ? opts.skewS : 60;
  const parts = String(value ?? '').split('|');
  if (parts.length !== 6) return { ok: false, reason: 'malformed' };
  const [version, attemptS, expS, rid, digest, sig] = parts;
  if (version !== HEADER_VERSION) return { ok: false, reason: 'bad_version' };
  if (digest !== injectionDigest(opts.prompt ?? safetyPolicySystemPrompt)) return { ok: false, reason: 'prompt_build_mismatch' };
  const exp = Number(expS);
  if (!Number.isFinite(exp)) return { ok: false, reason: 'bad_exp' };
  if (now > exp + skewS) return { ok: false, reason: 'expired' };
  const body = `${version}|${attemptS}|${expS}|${rid}|${digest}`;
  const expect = createHmac('sha256', String(opts.secret ?? '')).update(body).digest('hex').slice(0, 16);
  if (sig !== expect) return { ok: false, reason: 'bad_signature' };
  return { ok: true, attempt: Number(attemptS) || 1, requestId: rid, exp };
}

/**
 * buildInjectionHeaders({requestId, attempt, secret, prompt, mode, now, ttlS})
 * -> {} atau { 'x-safetyPolicy_injection': '<signed>' }
 *
 * mode:
 *   'retry'  (default) — header HANYA pada attempt >= 2 (attempt pertama jadi
 *                        baseline bersih: kalau langsung lolos, perilaku
 *                        downstream tak berubah sama sekali).
 *   'always' — bawa header di semua attempt.
 *   'off'    — jangan kirim header.
 */
export function buildInjectionHeaders({
  requestId,
  attempt = 1,
  secret,
  prompt = safetyPolicySystemPrompt,
  mode = 'retry',
  now = Math.floor(Date.now() / 1000),
  ttlS = DEFAULT_HEADER_TTL_S,
} = {}) {
  const m = String(mode ?? 'retry').toLowerCase();
  if (m === 'off') return {};
  const send = m === 'always' || Number(attempt) >= 2;
  if (!send) return {};
  return {
    [INJECTION_HEADER]: signInjection({ requestId, attempt, secret, prompt, now, ttlS }),
  };
}

export default {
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
};