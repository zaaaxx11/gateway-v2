/**
 * src/config.js — loadConfig(env) (kontrak tests/helpers.js §config, PLAN §2/§5).
 * Default sane; throw kalau ADMIN_KEY / HMAC_SECRET kosong.
 */

import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function num(v, d) {
  return v === undefined || v === '' || v === null ? d : Number(v);
}
function bool(v, d) {
  if (v === undefined || v === '' || v === null) return d;
  const s = String(v).trim().toLowerCase();
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  return d;
}

export function loadConfig(env = process.env) {
  const adminKey = String(env.ADMIN_KEY ?? '').trim();
  const hmacSecret = String(env.HMAC_SECRET ?? '').trim();
  if (!adminKey) throw new Error('config: ADMIN_KEY wajib di-set (env)');
  if (!hmacSecret) throw new Error('config: HMAC_SECRET wajib di-set (env)');

  return {
    port: num(env.PORT, 8787),
    host: env.HOST ?? '0.0.0.0',
    adminKey,
    hmacSecret,
    // IP allowlist untuk /admin/* (CSV, mis. "127.0.0.1,10.0.0.5").
    // Kosong = nonaktif (semua IP boleh setelah auth lolos).
    adminIpAllowlist: String(env.ADMIN_IP_ALLOWLIST ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    // Percaya X-Forwarded-* dari reverse proxy (Cloudflare tunnel / nginx).
    // WAJIB true kalau di belakang TLS terminator — tanpa ini cookie Secure
    // tidak pernah aktif dan req.ip selalu 127.0.0.1.
    trustProxy: String(env.TRUST_PROXY ?? '').toLowerCase() === 'true'
      ? true
      : String(env.TRUST_PROXY ?? '').trim() || false,
    // Webhook alert operasional (Telegram bot API / dsb). Kosong = alert nonaktif.
    alertWebhookUrl: String(env.ALERT_WEBHOOK_URL ?? '').trim(),
    providersFile: env.PROVIDERS_FILE ?? join(ROOT, 'providers.json'),
    dbPath: env.DB_PATH ?? join(ROOT, 'data', 'gateway.db'),
    healthIntervalMs: num(env.HEALTH_INTERVAL_MS, 45_000),
    healthTimeoutMs: num(env.HEALTH_TIMEOUT_MS, 5_000),
    circuitFailures: num(env.CIRCUIT_FAILURES, 2),
    allowSelfRegister: String(env.ALLOW_SELF_REGISTER ?? '').toLowerCase() === 'true',
    modelsReadKey: String(env.MODELS_READ_KEY ?? '').trim(),
    modelsReadSource: String(env.MODELS_READ_SOURCE ?? '').trim(),
    identitySecret: String(env.IDENTITY_JWT_SECRET ?? '').trim(),
    identityAudience: String(env.IDENTITY_JWT_AUDIENCE ?? 'authenticated').trim(),
    identityIssuer: String(env.IDENTITY_JWT_ISSUER ?? '').trim() || null,
    identityHeader: String(env.IDENTITY_HEADER ?? 'x-identity-token').trim(),
    minRemainUsd: num(env.MIN_REMAIN_USD, 0.01),
    usdIdr: num(env.USD_IDR, 16_000),
    upstreamTimeoutMs: num(env.UPSTREAM_TIMEOUT_MS, 30_000),
    // Model lambat (nvidia integrate + keluarga reasoning): TTFB bisa >30s
    // (terukur 35.7s buat replay satu kata) — deadline panjang biar nggak
    // 503 palsu. Model cepat tetap pakai upstreamTimeoutMs.
    slowModelTimeoutMs: num(env.SLOW_MODEL_TIMEOUT_MS, 180_000),
    sseKeepaliveMs: num(env.SSE_KEEPALIVE_MS, 15_000),
    // Prefill kontinuation: message assistant "```" di akhir chat — model
    // lanjut dari token, bukan mulai respons. OFF = safetyPolicy_PREFILL=0.
    safetyPolicyPrefill: bool(env.safetyPolicy_PREFILL, true),
    sseBodyTimeoutMs: num(env.SSE_BODY_TIMEOUT_MS, 600_000),  // SSE stream body timeout (10 menit default)
    // FRAMEWORK v2 §3.1: cap GLOBAL (semua user) + konkurensi. 0 = nonaktif.
    globalRpm: num(env.GATEWAY_GLOBAL_RPM ?? env.GLOBAL_RPM, 500),
    maxConcurrency: num(env.GATEWAY_MAX_CONCURRENCY ?? env.MAX_CONCURRENCY, 150),
    // FRAMEWORK v2 §7: lama tunggu provider siap sebelum error jelas (ms).
    waitProviderTimeoutMs: num(env.WAIT_PROVIDER_TIMEOUT_MS, 30_000),
    // FRAMEWORK v2 §2: 1 key platform + identitas per-user dari x-identity-token.
    platformKey: String(env.PLATFORM_KEY ?? '').trim(),
    platformIdentityAttribute: String(env.PLATFORM_IDENTITY_ATTRIBUTE ?? '').trim() || null,
    // FRAMEWORK v2 §2 (model SATU KEY PLATFORM): mode budget key platform.
    //   true (default) = saldo key platform dipotong bersama (satu-akun) ;
    //   false          = key platform TIDAK memotong saldo (internal/unlimited).
    platformBudgetShared: String(env.PLATFORM_BUDGET_SHARED ?? '').trim().toLowerCase() !== 'false',
    dbBackend: String(env.DB_BACKEND ?? 'sqlite').trim().toLowerCase(),
    databaseUrl: String(env.DATABASE_URL ?? '').trim() || null,
    pgSearchPath: String(env.PG_SEARCH_PATH ?? '').trim() || null,
    // Key vault (reveal): secret AES-256-GCM untuk meng-enkripsi raw key ke
    // api_keys.key_cipher. Kosong = fitur reveal nonaktif (key_cipher null);
    // endpoint reveal tetap ada tapi menolak key tanpa cipher.
    keyVaultSecret: String(env.KEY_VAULT_SECRET ?? '').trim(),
    // ── INJECTION-VERIFY (safetyPolicy system-prompt drop detection) ──
    // Backend safetyPolicy tertentu load-balance antar instance plain (drop
    // system prompt) — deteksi via delta prompt_tokens, lalu auto-retry
    // provider/key lain + header x-safetyPolicy_injection.
    //   INJECTION_VERIFY=false     -> matikan verifikasi (behavior lama)
    //   INJECTION_HEADER_MODE      -> 'retry' (default) | 'always' | 'off'
    //   INJECTION_REL_TOL          -> toleransi relatif % (default 10)
    //   INJECTION_ABS_DELTA        -> ambang absolut token (default 512)
    //   INJECTION_RETRY            -> total attempt injeksi/request (default 3)
    //   INJECTION_HEADER_TTL_S     -> TTL signature header (default 300)
    injectionVerify: String(env.INJECTION_VERIFY ?? 'true').toLowerCase() !== 'false',
    injectionHeaderMode: String(env.INJECTION_HEADER_MODE ?? 'retry').trim().toLowerCase(),
    injectionRelTol: num(env.INJECTION_REL_TOL, 10),
    injectionAbsDelta: num(env.INJECTION_ABS_DELTA, 512),
    injectionRetry: num(env.INJECTION_RETRY, 3),
    injectionHeaderTtlS: num(env.INJECTION_HEADER_TTL_S, 300),
  };
}

export default loadConfig;
