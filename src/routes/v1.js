/**
 * src/routes/v1.js — OpenAI-compatible router (PLAN §4, T5; tests/v1.test.js = hukum).
 * deps = {db, config, providers (getter-aware, fresh after reload), health}
 *  - GET  /models    : dari CACHE health + katalog (model tanpa probe -> 'unknown')
 *  - POST /chat/...  : requireKey -> 404 unknown_model -> pre-check 402 -> failover chain ->
 *                      non-stream forwardJson / stream forwardSse -> recordUsage SATU KALI.
 *                      Prioritas token: usage upstream > stream usage chunk > estimasi char/3.5.
 *  - GET  /usage/me  : payload PLAN §4 (percent/used_usd/remain/quota/models/total_requests/last_7d)
 */
import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { requireKey, errBody, safeEqual } from '../auth.js';
// Import global rate limiter + header
import { createRateLimitState, rateHeaders as globalRateHeaders } from '../rate-limiter.js';
import { logRequest, pruneRequestLog, recentRequestLog } from '../request-log.js';
import { getGatewaySetting, setGatewaySetting, allGatewaySettings, getIntSetting } from '../settings.js';
import { pickProviders, rateLimiter } from '../router.js';
import { forwardJson, forwardSse, forwardAnthropicSse, forwardSseCollect } from '../proxy.js';
import { applyPrivacy } from '../privacy.js';
import { applySafetyPolicy, shouldActivate, isRefusal, buildRetryBody, buildRetryBody2, buildRetryFramed, buildRetryCompact, resolveSafetyPolicyModel, mergeSystemIntoUser } from '../safetyPolicy.js';
import { safetyPolicySystemPrompt } from '../safetyPolicy.js';
import { expectedPromptTokens, verifyInjection, buildInjectionHeaders } from '../injection-verify.js';
import {
  loadSafetyPolicyPool, resolvesafetyPolicyPoolFile, isPoolEligible,
  buildsafetyPolicyEntries, basesafetyPolicyId, safetyPolicy_VIRTUAL_PROVIDER,
} from '../safetyPolicyPool.js';
import { normalizeRequestBody, decorateResponse, corsMiddleware, sseErrorFrame } from '../parity.js';
import { estimateFromChars, estimateTokens, calcCost, recordUsage, getUsageMe } from '../usage.js';
import { nowUnix } from '../util.js';
import { pickProviderKey, noteKeyFailure, noteKeySuccess, verifyKey } from '../keys.js';
import { readModelState } from '../model-settings.js';
import { canonicalOf, resolveEntries, stripFreeSuffix, filterDisplay } from '../model-registry.js';
import { matchesSearch, parseModelParts, loadAliasDoc, loadGroupDoc, resolveAliasesFile, resolveGroupsFile } from '../model-registry.js';
import { loadGroupsForScope } from '../group-pool-sync.js';
import { classifyRequest, needsLadder, loadTiers, applyLadder, LADDER_MARKER } from '../ladder-transform.js';
import { applyPrefill, issafetyPolicyIntent } from '../safetyPolicy.js';
import { verdictFor, demoteDecision, recordTierEvent, recentTierEvents } from '../tier-events.js';
import { writeTiers as writeTiersFile, resolveTier } from '../ladder-transform.js';
import { alertThrottled } from '../alerts.js';
import { keyAllowsModel, parseKeyScope, scopeGroupName } from '../model-registry.js';
import { anthropicToOpenAI, openAIResponseToAnthropic } from '../anthropic-translator.js';
import { responsesToChat, chatToResponses } from '../responses-translator.js';
// ==============================================================================
// GLOBAL RATE LIMITER — sliding window, RPM dari settings (default 120)
// ==============================================================================
const globalRL = createRateLimitState(120);

/** Refresh RPM limit dari gateway settings. Dipanggil tiap 60s + saat startup. */
let _rpmLimit = 120;
async function updateRpmLimit(db) {
  if (!db) return;
  const n = await getIntSetting(db, 'rpm_limit', 120, 1, 100000);
  if (n !== _rpmLimit) {
    _rpmLimit = n;
    globalRL.setLimit(n);
  }
}
/** Dapatkan RPM limit terkini — digunakan oleh rateHeaders dan acquire path. */
function currentRpmLimit() { return _rpmLimit; }

/** Dipanggil dari server.js secara berkala supaya RPM dari settings di-refresh (hot-reload). */
export { updateRpmLimit as refreshRpmLimit };
import { isRetryable, backoffMs, sleep } from '../retry.js';

// Debug routing (opt-in): DEBUG_ROUTE=1 -> /tmp/gateway-route.log
const DEBUG_ROUTE = ['1', 'true', 'yes'].includes(String(process.env.DEBUG_ROUTE ?? '').toLowerCase());
function rlog(msg) {
  if (!DEBUG_ROUTE) return;
  try { appendFileSync('/tmp/gateway-route.log', `${new Date().toISOString()} ${msg}\n`); } catch { /* best-effort */ }
}

function fail(res, status, code, message) {
  return res.status(status).json(errBody(code, code, message));
}

/**
 * Deadline per-provider untuk model LAMBAT. nvidia integrate + keluarga
 * reasoning (step, deepseek, qwq, glyph, reasoning-suffix) TTFB > 30s — terukur
 * 35.7-60.6s buat jawaban seperkata — deadline default 30s mematikannya
 * (503 "Semua provider gagal" padahal upstream hidup). Slow: slowModelTimeoutMs
 * (default 180s). Cepat: upstreamTimeoutMs (default 30s, max 60s).
 */
export function slowAwareDeadlineMs(config, provider, model) {
  const base = Math.min(config?.upstreamTimeoutMs ?? 30_000, 60_000);
  const slow = provider === 'nvidia'
    || /^(?:step|deepseek|qwq|glyph)[\w.:-]*|[\w.:-]*-(?:reasoning|thinking|r1)\b/i.test(String(model ?? ''));
  return slow ? Math.max(base, Number(config?.slowModelTimeoutMs ?? 180_000)) : base;
}

/** Harga (price_in, price_out) utk (provider, model): tabel pricing -> fallback katalog. */
async function priceFor(db, entry, model) {
  try {
    const row = await db
      .prepare('SELECT price_in_usd_per_1m, price_out_usd_per_1m FROM pricing WHERE provider = ? AND model = ?')
      .get(entry.provider, model);
    if (row) return { price_in: row.price_in_usd_per_1m, price_out: row.price_out_usd_per_1m };
  } catch {
    /* db tanpa tabel pricing (shouldn't happen) -> fallback katalog */
  }
  return {
    price_in: entry.price_in_usd_per_1m ?? 0,
    price_out: entry.price_out_usd_per_1m ?? 0,
  };
}

async function rateUsdIdr(db) {
  try {
    const r = await db.prepare('SELECT usd_idr FROM rates WHERE id = 1').get();
    return r ? Number(r.usd_idr) : 16000;
  } catch {
    return 16000;
  }
}

export function v1Router(deps = {}) {
  const r = Router();
  const auth = requireKey(deps);
  // Baca RPM dari settings saat startup
  if (deps.db) { updateRpmLimit(deps.db).catch(() => {}); }

  const cfgOf = () => deps.config ?? deps.state?.config ?? {};

  /**
   * Attach key OPSIONAL — khusus listing publik /v1/models (+ /v1/models/:id).
   * Bearer/x-api-key yang VALID → req.key (supaya scope key bisa di-enforce);
   * tanpa key / key invalid / verifikasi gagal → null dan listing tetap PUBLIK
   * penuh (perilaku lama; endpoint listing memang surface publik).
   */
  async function attachOptionalKey(req) {
    let hdr = String(req.headers['authorization'] ?? '').trim();
    let m = /^Bearer\s+(.+)$/i.exec(hdr);
    if (!m) {
      const xkey = String(req.headers['x-api-key'] ?? '').trim();
      if (xkey) m = [null, xkey];
    }
    if (!m) return null;
    try {
      const v = await verifyKey(deps.db ?? deps.state?.db, { secret: cfgOf().hmacSecret, raw: m[1] });
      return v?.valid ? v.key : null;
    } catch { return null; }
  }

  /**
   * Scope filter bersama utk /v1/models + /v1/models-authed. null = tanpa filter
   * (tanpa key / key read-only dashboard / models='*'). Key group/list →
   * hanya baris yang diizinkan keyAllowsModel (fail-closed).
   * Bentuk virtual '<m>-safetyPolicy' ikut lolos kalau key boleh memakai m:
   * jalur chat mengecek scope pada id yg SUDAH di-strip, jadi key yg bisa
   * memanggil m otomatis bisa memanggil m-safetyPolicy — listing tak boleh
   * lebih ketat dari chat (kalau tidak, discovery buta untuk key sah).
   */
  function scopeFilterFor(req) {
    const km = req.key?.models;
    if (km == null) return null;
    try { if (parseKeyScope(km).kind === 'all') return null; } catch { return () => false; } // fail-closed
    const catalog = deps.providers?.catalog ?? null;
    let aliasDoc = null, groupsDoc = null;
    try { aliasDoc = loadAliasDoc(resolveAliasesFile(cfgOf())); } catch {}
    try { groupsDoc = loadGroupsForScope(cfgOf()); } catch {}
    let pool = null;
    try { pool = loadSafetyPolicyPool(resolvesafetyPolicyPoolFile(cfgOf())); } catch {}
    return (m) => {
      try {
        if (keyAllowsModel(km, m.id, { catalog, aliasDoc, groupsDoc })) return true;
        const base = basesafetyPolicyId(m.id);
        if (base && pool && isPoolEligible(pool, base)) {
          return keyAllowsModel(km, base, { catalog, aliasDoc, groupsDoc });
        }
        return false;
      } catch { return false; }
    };
  }

  /**
   * Baris listing VIRTUAL PROVIDER 'azezmen-safetyPolicy' dari pool config —
   * satu per model enabled: id '<model>-safetyPolicy', harga upstream + markup_pct.
   * Pool tetap SSOT; listing hanya menerjemahkannya (bukan sumber kebenaran).
   */
  function safetyPolicyEntries() {
    try {
      const pool = loadSafetyPolicyPool(resolvesafetyPolicyPoolFile(cfgOf()));
      return buildsafetyPolicyEntries(pool, {
        catalog: deps.providers?.catalog ?? null,
        health: deps.health ?? null,
        aliasDoc: deps.aliasDoc ?? null,
      });
    } catch { return []; }
  }

  /** Bentuk baris virtual utk respons listing publik (shape /v1/models). */
  const virtualRowPublic = (v) => ({
    object: 'model',
    id: v.id,
    owned_by: safetyPolicy_VIRTUAL_PROVIDER,
    display_name: v.display_name ?? v.id,
    nama_model: v.nama_model,
    version_model: v.version_model,
    keterangan_model: v.keterangan_model,
    // Context token WAJIB sama dengan model dasar (klien memakainya untuk
    // batas konteks) — resolveContext(base) = sumber yang sama dgn baris plain.
    context_length: v.context_length ?? null,
    context_source: v.context_source ?? null,
    providers: [safetyPolicy_VIRTUAL_PROVIDER],
    provider_count: 1,
    alive: v.alive,
    latency_ms: v.latency_ms,
    price_in: v.price_in,
    price_out: v.price_out,
    routes: [safetyPolicy_VIRTUAL_PROVIDER],
  });

  /* ------------------------------------------------------------ GET /models (public, dedup + overlay) */
  r.get('/models', async (req, res) => {
    const { providers, db, health } = deps;
    const catalog = providers?.catalog;
    if (!catalog) return res.json({ object: 'list', data: [] });
    // SCOPE KEY (opsional): key valid yang dikirim client IKUT di-enforce —
    // key grup hanya lihat anggota grupnya (termasuk baris virtual safetyPolicy).
    // Tanpa key / key invalid → listing publik penuh (perilaku lama).
    if (!req.key) { try { req.key = await attachOptionalKey(req); } catch { req.key = undefined; } }
    // Tampilan mentah (raw), pencarian all-field (q), dan group filter punya
    // logika lengkap di modelsHandler (/v1/models-authed) — delegasi supaya
    // kontrak '?raw=1', '?q=', '?group=Pro' di /v1/models tetap SATU sumber
    // kebenaran (termasuk scope key + entri virtual). Tanpa param itu: bentuk
    // publik dedup di bawah (perilaku lama).
    const wantsRaw = ['1', 'true', 'raw'].includes(String(req.query?.raw ?? '').trim().toLowerCase());
    const wantsQ = !!String(req.query?.q ?? '').trim();
    const wantsGroup = !!String(req.query?.group ?? req.query?.channel_group ?? req.headers['x-group'] ?? '').trim();
    if (wantsRaw || wantsQ || wantsGroup) return modelsHandler(req, res);
    // Load overlay - model OFF => hidden. Default ON.
    let overlay = new Map();
    try { overlay = (await readModelState(db)).overlay; } catch {}
    const off = (id) => overlay.get(id)?.enabled === false;
    // Build unified: dedup same-name models across providers
    const { buildUnified, loadAliasDoc, resolveAliasesFile } = await import('../model-registry.js');
    const config = deps.config ?? deps.state?.config ?? {};
    let aliasDoc = null;
    try { aliasDoc = loadAliasDoc(resolveAliasesFile(config)); } catch {}
    const unified = buildUnified(catalog, { health, overlay, aliasDoc });
    // Filter: only enabled models, map to display format.
    // `context_length` diiklankan supaya client auto-deteksi tanpa pin di config mereka
    // (lihat config/model-context.json). Tidak dikirim kalau nilainya belum terverifikasi.
    let data = unified.filter(m => m.enabled !== false).map(m => {
      const entry = {
        object: 'model',
        id: m.display_name ?? m.id,
        owned_by: m.providers?.[0] ?? null,
        providers: m.providers,
        provider_count: m.provider_count,
        alive: m.alive,
        latency_ms: m.latency_ms,
        price_in: m.price_in,
        price_out: m.price_out,
        routes: m.routes,
      };
      if (Number.isFinite(m.context_length) && m.context_length > 0) entry.context_length = m.context_length;
      return entry;
    });
    // VIRTUAL PROVIDER 'azezmen-safetyPolicy': pool → baris listing.
    // ATURAN RAJA (standing): tanpa marker/header/group-scope = BUKAN safetyPolicy
    // service — jadi baris virtual HANYA disuntikkan kalau request sendiri
    // ber-intent safetyPolicy (x-safetyPolicy header, atau model yang diminta sudah
    // berakhiran -safetyPolicy). Key scope-list biasa TIDAK melihat twin; kalau
    // sebelumnya model -safetyPolicy sempat terpilih (stale default Claude Code),
    // injeksi jalan tanpa disadaja. Dedup: id katalog BETULAN berakhiran
    // '-safetyPolicy' menang. Model asli OFF di admin → baris virtual hilang.
    const _uncIntent = issafetyPolicyIntent(req);
    const have = new Set(data.map((m) => m.id));
    for (const v of safetyPolicyEntries()) {
      if (have.has(v.id)) continue;
      const base = basesafetyPolicyId(v.id);
      if (base && off(base)) continue;
      if (!_uncIntent) continue;
      data.push(virtualRowPublic(v));
      have.add(v.id);
    }
    // SCOPE KEY: baris katalog + virtual yang tak diizinkan key grup hilang.
    const scopeFilter = scopeFilterFor(req);
    if (scopeFilter) { try { data = data.filter(scopeFilter); } catch {} }
    return res.json({ object: 'list', data });
  });

  /* ------------------------------------------------ GET /models/:id (single model) */
  r.get('/models/:id', async (req, res, next) => {
    try {
      const { providers, db, health } = deps;
      const catalog = providers?.catalog;
      if (!catalog) return fail(res, 404, 'unknown_model', 'katalog kosong');
      const wanted = String(req.params.id ?? '');
      if (wanted === 'authed') return next(); // /models-authed is a separate route
      let overlay = new Map();
      try { overlay = (await readModelState(db)).overlay; } catch {}
      // VIRTUAL PROVIDER 'azezmen-safetyPolicy': GET /v1/models/<m>-safetyPolicy →
      // baris virtual dari pool (404 kalau model tak ada di pool / di-OFF /
      // di luar scope key — sama seperti model katalog tak dikenal).
      const vbase = basesafetyPolicyId(wanted);
      if (vbase) {
        if (!req.key) { try { req.key = await attachOptionalKey(req); } catch { req.key = undefined; } }
        const v = safetyPolicyEntries().find((x) => x.id === wanted);
        const scopeFilter = scopeFilterFor(req);
        const allowed = v && (!scopeFilter || scopeFilter({ id: wanted }));
        if (allowed && overlay.get(vbase)?.enabled !== false) return res.json(virtualRowPublic(v));
        return fail(res, 404, 'unknown_model', `Model '${wanted}' tidak dikenal`);
      }
      const { buildUnified, loadAliasDoc, resolveAliasesFile } = await import('../model-registry.js');
      const config = deps.config ?? deps.state?.config ?? {};
      let aliasDoc = null;
      try { aliasDoc = loadAliasDoc(resolveAliasesFile(config)); } catch {}
      const unified = buildUnified(catalog, { health, overlay, aliasDoc });
      const m = unified.find((x) => (x.display_name ?? x.id) === wanted || x.id === wanted || x.canonical === wanted);
      if (!m || m.enabled === false) return fail(res, 404, 'unknown_model', `Model '${wanted}' tidak dikenal`);
      const entry = {
        object: 'model',
        id: m.display_name ?? m.id,
        owned_by: m.providers?.[0] ?? null,
        providers: m.providers,
        provider_count: m.provider_count,
        alive: m.alive,
        latency_ms: m.latency_ms,
        price_in: m.price_in,
        price_out: m.price_out,
        routes: m.routes,
      };
      if (Number.isFinite(m.context_length) && m.context_length > 0) entry.context_length = m.context_length;
      return res.json(entry);
    } catch (e) { return next(e); }
  });

  /* ------------------------------------------------------------ GET /credits */
  r.get('/credits', auth, async (req, res, next) => {
    try {
      const db = deps.db ?? deps.state?.db;
      const key = await db.prepare('SELECT id, name, quota_usd, remain_usd, status FROM api_keys WHERE id = ?').get(req.key.id);
      if (!key) return fail(res, 404, 'unknown_key', 'Key tidak dikenal');
      const spent = Math.max(0, (Number(key.quota_usd) || 0) - (Number(key.remain_usd) || 0));
      return res.json({
        object: 'credits',
        total_credits: Number(key.quota_usd) || 0,
        total_usage: spent,
        remaining: Number(key.remain_usd) || 0,
        currency: 'USD',
        status: key.status,
      });
    } catch (e) { return next(e); }
  });

  /* -------------------------------------------------- GET /generation?id=... */
  r.get('/generation', auth, async (req, res, next) => {
    try {
      const db = deps.db ?? deps.state?.db;
      const id = String(req.query?.id ?? '').trim();
      if (!id) return fail(res, 400, 'bad_request', 'query `id` wajib');
      const row = await db.prepare(
        `SELECT request_id, model, provider, provider_key, prompt_tokens, completion_tokens,
                cached_tokens, total_tokens, cost_usd, cost_idr, latency_ms, stream, status, created_at
         FROM usage WHERE request_id = ? AND user_key_id = ?`
      ).get(id, req.key.id);
      if (!row) return fail(res, 404, 'not_found', 'Generation tidak ditemukan');
      return res.json({
        id: row.request_id,
        model: row.model,
        provider: row.provider,
        provider_key: row.provider_key,
        stream: !!row.stream,
        status: row.status,
        latency_ms: row.latency_ms,
        created_at: row.created_at,
        tokens_prompt: row.prompt_tokens,
        tokens_completion: row.completion_tokens,
        tokens_cached: row.cached_tokens,
        tokens_total: row.total_tokens,
        cost_usd: row.cost_usd,
        cost_idr: row.cost_idr,
      });
    } catch (e) { return next(e); }
  });

  /* ------------------------------------------------------- POST /embeddings */
  r.post('/embeddings', auth, async (req, res, next) => {
    try {
      const { db, config, providers } = deps;
      const body = req.body ?? {};
      const model = String(body.model ?? '');
      if (!model) return fail(res, 400, 'bad_request', 'field `model` wajib');
      if (!body.input) return fail(res, 400, 'bad_request', 'field `input` wajib');
      const catalog = providers?.catalog;
      let entries = catalog ? resolveEntries(catalog, model) : [];
      if (!entries?.length) return fail(res, 404, 'unknown_model', `Model '${model}' tidak dikenal di katalog`);
      let lastErr = null;
      for (const entry of entries) {
        const canonical = providers?.registry?.get?.(entry.provider) ?? providers?.list?.find?.((p) => p.name === entry.provider) ?? entry;
        if (canonical?.enabled === false) continue;
        const keyPick = pickProviderKey(canonical, { strategy: canonical.strategy ?? entry.strategy });
        if (keyPick.key == null && (canonical.api_keys ?? []).length) continue;
        const url = String(canonical.base_url ?? entry.base_url).replace(/\/+$/, '') + '/v1/embeddings';
        const upstreamModel = entry.upstream_id ?? model;
        const out = await forwardJson({
          url,
          headers: keyPick.key ? { authorization: `Bearer ${keyPick.key}` } : {},
          body: { ...body, model: upstreamModel },
          proxyUrl: entry.proxy,
          timeoutMs: Math.min(config?.upstreamTimeoutMs ?? 30_000, 60_000),
        });
        if (out.ok && out.json) {
          res.set('x-request-id', 'emb-' + randomUUID().slice(0, 8));
          res.set('x-provider', entry.provider);
          if (!out.json.model) out.json.model = model;
          return res.json(out.json);
        }
        lastErr = out;
      }
      const status = lastErr?.status && lastErr.status >= 400 ? lastErr.status : 502;
      return fail(res, status, 'upstream_error', lastErr?.json?.error?.message ?? lastErr?.error ?? 'Semua provider embeddings gagal');
    } catch (e) { return next(e); }
  });

  /* ------------------------------------------------------------ GET /models (auth) */
  r.get('/models-authed', async (req, res, next) => {
    // Read-only scoped key buat dashboard (admin.customin → proxy):
    //   x-admin-key        : MODELS_READ_KEY (READ-ONLY, bukan ADMIN_KEY)
    //   x-admin-source     : harus cocok dgn MODELS_READ_SOURCE (allowlist origin)
    // Kalau gak → butuh Bearer biasa (user key). ADMIN_KEY gak diterima di sini
    // lagi (blast-radius kecil kalau key dashboard bocor: cuma bisa baca models).
    const config = deps.config ?? deps.state?.config ?? {};
    const given = req.headers['x-admin-key'];
    const source = String(req.headers['x-admin-source'] ?? '');
    const readKeyOk =
      typeof given === 'string' && config.modelsReadKey &&
      safeEqual(given, config.modelsReadKey) &&
      config.modelsReadSource && safeEqual(source, config.modelsReadSource);
    if (readKeyOk) return modelsHandler(req, res);
    return requireKey(deps)(req, res, (err) => {
      if (err) return next(err);
      return modelsHandler(req, res);
    });
  });

  const modelsHandler = async (req, res) => {
    const { health, providers } = deps;
    const config = deps.config ?? deps.state?.config ?? {};
    // SCOPE ENFORCE (GROUP → APIKEY): Bearer key dgn models != '*' hanya lihat
    // model yg diizinkan. Read-only dashboard key (tanpa req.key) tetap full;
    // identity/platform key models='*' tetap full (parseKeyScope all -> lewati).
    // Logika dipakai bersama dgn GET /v1/models publik (scopeFilterFor).
    const scopeFilter = scopeFilterFor(req);
    const cached = (health?.getModels?.() ?? []).map((m) => ({ ...m }));
    const seen = new Set(cached.map((m) => `${m.provider}/${m.id}`));
    // FRAMEWORK v2 §4: model yang di-OFF admin HARUS hilang dari GET /v1/models — untuk user
    // azezmen (identity) DAN pemakai key customin. dibaca dari DB supaya round-trip benar.
    const overlay = (await readModelState(deps.db)).overlay;
    const off = (id) => overlay.get(id)?.enabled === false;
    // Buang model OFF dari cache health (model OFF yang masih tersimpan di snapshot).
    for (let i = cached.length - 1; i >= 0; i--) if (off(cached[i].id)) cached.splice(i, 1);
    const catalog = providers?.catalog;
    // model katalog yang belum pernah diprobe -> 'unknown' (PLAN §5)
    if (catalog && typeof catalog.forEach === 'function') {
      for (const [modelId, entries] of catalog) {
        if (off(modelId)) continue;
        for (const e of entries) {
          const k = `${e.provider}/${modelId}`;
          if (seen.has(k)) continue;
          seen.add(k);
          cached.push({
            id: modelId,
            provider: e.provider,
            alive: false,
            status: 'unknown',
            latency_ms: null,
            last_check_at: 0,
            price_in: e.price_in_usd_per_1m ?? e.price_in ?? 0,
            price_out: e.price_out_usd_per_1m ?? e.price_out ?? 0,
          });
        }
      }
    }
    let data = await Promise.all(cached.map(async (m) => {
      const entry = providers?.catalog?.get?.(m.id)?.find((e) => e.provider === m.provider);
      const pricing = await priceFor(deps.db, entry ?? { provider: m.provider }, m.id);
      return {
      object: 'model',
      id: m.id,
      provider: m.provider,
      alive: m.status === 'alive' ? true : !!m.alive,
      status: m.status ?? (m.alive ? 'alive' : 'unknown'),
      latency_ms: m.latency_ms ?? null,
      last_check_at: m.last_check_at ?? 0,
      price_in: m.price_in ?? pricing.price_in,
      price_out: m.price_out ?? pricing.price_out,
    }; }));
    // Group filter: ?group=Pro (under group Pro = 30 curated terbaik). Jika pakai group, filter sebelum alias dedup.
    // SCOPE key (group/apikey): filter SEBELUM dedup — baris yg tak diizinkan
    // hilang total (dedup tak bisa menghidupkan lagi via provider lain).
    if (scopeFilter) {
      try { data = data.filter(scopeFilter); } catch {}
    }
    // VIRTUAL PROVIDER 'azezmen-safetyPolicy': pool → baris listing (konsisten
    // dgn /v1/models publik). Model asli OFF di admin → skip; baris di luar
    // scope key → skip. Dilakukan SEBELUM filter q/group/alive/provider di
    // bawah supaya baris virtual ikut tunduk pada filter yang sama.
    {
      const have = new Set(data.map((m) => m.id));
      const _uncIntent = issafetyPolicyIntent(req);
      for (const v of safetyPolicyEntries()) {
        if (have.has(v.id)) continue;
      if (!_uncIntent) continue;
        const base = basesafetyPolicyId(v.id);
        if (base && off(base)) continue;
        if (scopeFilter && !scopeFilter({ id: v.id })) continue;
        data.push({
          object: 'model',
          id: v.id,
          provider: safetyPolicy_VIRTUAL_PROVIDER,
          alive: v.alive,
          status: v.alive ? 'alive' : 'unknown',
          latency_ms: v.latency_ms,
          last_check_at: 0,
          price_in: v.price_in,
          price_out: v.price_out,
        });
        have.add(v.id);
      }
    }
    // ?raw=1: TAMPILAN MENTAH per-provider TANPA dedup (tab Provider + deteksi mismatch
    // upstream vs katalog). Tanpa raw, perilaku lama dipertahankan (dedup canonical).
    // ?q= : filter all-field server-side — SEBELUM dedup supaya tiap varian
    // upstream (id/provider) ikut jadi kriteria (ex: q="TBH/deepseek" hanya TBH).
    // Kosong/absen = tanpa filter (perilaku lama).
    const rawParam = String(req.query?.raw ?? '').trim().toLowerCase();
    const rawView = rawParam === '1' || rawParam === 'true' || rawParam === 'raw';
    const qParam = String(req.query?.q ?? '');
    if (qParam.trim()) {
      try {
        data = data.filter((m) => {
          let parts = null;
          try { parts = parseModelParts(m.id ?? ''); } catch { parts = null; }
          return matchesSearch(parts ?? {}, m.id ?? '', m.provider ?? '', '', qParam, {});
        });
      } catch {}
    }
    const groupParam = String(req.query?.group ?? req.query?.channel_group ?? req.headers['x-group'] ?? '').trim();
    if (groupParam) {
      // Group filter CONFIG-AWARE (bukan default file): channel-groups.json
      // adalah SSOT dan path-nya bisa di-override (config.groupsFile) —
      // filterByGroup lama membaca file default, jadi grup dari config
      // override tak pernah kena. Semantik sama: anggota eksak (toleransi
      // :free/-free), cap max_models.
      try {
        const groupsDoc = loadGroupsForScope(cfgOf());
        const groups = groupsDoc?.groups ?? {};
        const gname = Object.keys(groups).find((k) => k.toLowerCase() === groupParam.toLowerCase());
        if (gname) {
          const entry = groups[gname] ?? {};
          const allow = new Set((entry.models ?? []).map(String));
          const max = Number(entry.max_models) || 30;
          const strip = (s) => String(s).replace(/[:-]free$/i, '');
          let filtered = data.filter((m) => allow.has(m.id));
          if (!filtered.length) {
            filtered = data.filter((m) => allow.has(strip(m.id)) || [...allow].some((a) => strip(a) === strip(m.id)));
          }
          if (filtered.length > max) filtered = filtered.slice(0, max);
          data = filtered;
        }
      } catch {}
    } else if (!rawView) {
      // Default: alias dedup STRICT version (v4 != v4.1 tolerate only :free/-free)
      try { data = filterDisplay(data); } catch {}
    }
    if (String(req.query?.alive ?? '') === 'true') data = data.filter((m) => m.alive === true);
    const prov = req.query?.provider ? String(req.query.provider) : null;
    if (prov) data = data.filter((m) => m.provider === prov);
    // Scope group=safetyPolicy → rename model IDs dengan suffix -safetyPolicy
    // supaya user tahu ini model safetyPolicy (auto-inject).
    const scopeGrp = (() => { try { return scopeGroupName(req.key?.models); } catch { return null; } })();
    if (scopeGrp === 'safetyPolicy') {
      data = data.map((m) => ({ ...m, id: m.id.endsWith('-safetyPolicy') ? m.id : m.id + '-safetyPolicy' }));
    }
    // Dedup id hasil rename grup 'safetyPolicy' vs entri virtual: anggota grup
    // yang di-rename bisa bertemu id '<m>-safetyPolicy' yg sama dengan baris
    // virtual — baris KATALOG (provider/price/routes asli) menang. Dedup
    // khusus baris virtual: baris katalog lintas provider TIDAK pernah
    // digabung (kontrak tampilan raw per-provider tetap utuh).
    {
      const nonVirtIds = new Set(data.filter((m) => m.provider !== safetyPolicy_VIRTUAL_PROVIDER).map((m) => m.id));
      if (nonVirtIds.size) {
        data = data.filter((m) => m.provider !== safetyPolicy_VIRTUAL_PROVIDER || !nonVirtIds.has(m.id));
      }
    }
    const sort = String(req.query?.sort ?? 'latency');
    if (sort === 'name') data.sort((a, b) => a.id.localeCompare(b.id) || a.provider.localeCompare(b.provider));
    else data.sort((a, b) => Number(b.alive) - Number(a.alive) || (a.latency_ms == null) - (b.latency_ms == null) || (a.latency_ms ?? Infinity) - (b.latency_ms ?? Infinity) || a.id.localeCompare(b.id) || a.provider.localeCompare(b.provider));
    res.json({ object: 'list', data });
  };

  /* --------------------------------------------------- POST /chat/completions */
  r.post('/chat/completions', auth, async (req, res, next) => {
    let release = () => {};
    try {
      const { db, config, providers } = deps;
      // PII-scrub opt-in (header `x-privacy: pii`) — dilakukan SEBELUM forward & hitung chars,
      // supaya provider upstream tidak melihat value PII dan billing pakai panjang pasca-scrub.
      const priv = applyPrivacy(req.body ?? {}, req.headers['x-privacy']);
      const body = priv.body ?? {};
      normalizeRequestBody(body);
      // VIRTUAL PROVIDER 'safetyPolicy': capture activation BEFORE stripping the marker
      // (shouldActivate reads body.model, which the strip mutates below).
      let _safetyPolicyActive = shouldActivate(req, body, req.key?.scope, req.key?.models);
      const _clientModelRaw = String(body.model ?? '');
      const _unsc = resolveSafetyPolicyModel(body.model);
      if (_unsc.active) {
        // Virtual marker present → gate by pool eligibility.
        const _cfgP = deps.config ?? deps.state?.config ?? {};
        const _pool = loadSafetyPolicyPool(resolvesafetyPolicyPoolFile(_cfgP));
        if (!isPoolEligible(_pool, _unsc.model)) {
          return fail(res, 404, 'unknown_model', `Model '${_unsc.model}' tidak ada di safetyPolicy pool`);
        }
        if (_unsc.model !== body.model) body.model = _unsc.model;
      }
      const model = String(body.model ?? '');
      if (!model) return fail(res, 400, 'bad_request', 'field `model` wajib');

      // CAP RPM GLOBAL (semua user) + opsi konkurensi (FRAMEWORK v2 §3.1). Satu proses gateway.
      const limiter = deps.rateLimiter;
      if (limiter) {
        let rich = limiter.acquire();
        if (!rich.ok) {
          await sleep(180);
          rich = limiter.acquire();
        }
        if (!rich.ok) {
          if (rich.concurrency) {
            res.set('retry-after', '1');
            return res.status(429).json(errBody('too_many_concurrent', 'too_many_concurrent', 'Terlalu banyak permintaan bersamaan, coba lagi sebentar.'));
          }
          const retry = rich.retry_after ?? 1;
          res.set('retry-after', String(retry));
          res.set('x-ratelimit-limit', String(limiter.rpm));
          res.set('x-ratelimit-remaining', '0');
          return res.status(429).json(errBody('rate_limited', 'rate_limited', `Batas global ${limiter.rpm} RPM terlampaui, coba lagi dalam ${retry} detik.`));
        }
        release = () => limiter.release();
        // GLOBAL rate limit headers (sliding window) — SETIAP response
        const gk = String(req.key?.id ?? '*');
        for (const [k, v] of Object.entries(globalRateHeaders(globalRL, gk))) res.set(k, v);
      }

      // Model yang di-OFF admin -> 404 unknown_model (konsisten dgn hilangnya dari GET /v1/models).
      if ((await readModelState(db)).overlay.get(model)?.enabled === false) {
        return fail(res, 404, 'unknown_model', `Model '${model}' sedang dinonaktifkan`);
      }

      // Info request utk log per-request lengkap (FRAMEWORK v2 §5): request_id, identitas, model, provider.
      const hdrs = req.headers ?? {};
      const identityHeader = String(config.identityHeader ?? 'x-identity-token').toLowerCase();
      const reqLog = {
        request_id: null,
        endpoint: '/v1/chat/completions',
        key_id: req.key?.id ?? null,
        key_preview: req.key?.key_preview ?? null,
        identity: hdrs[identityHeader] ? 'platform-identity' : 'bearer-key',
        stream: body.stream === true,
        model,
        provider: null,
        prompt_tokens: 0,
        completion_tokens: 0,
        cached_tokens: 0,
        total_tokens: 0,
        cost_usd: 0,
        cost_idr: 0,
        latency_ms: 0,
        status: 'error',
        error: null,
      };

      const catalog = providers?.catalog;
      // Multi-route STRICT: canonical + aliases (:free/-free only, version exact)
      let entries = resolveEntries(catalog, model);
      // Fallback exact (unknown model tanpa alias)
      if (!entries || !entries.length) entries = catalog?.get?.(model) ?? [];
      if (!entries || !entries.length) {
        // try stripped variant for legacy :free case
        const stripped = stripFreeSuffix(model);
        if (stripped !== model) entries = catalog?.get?.(stripped) ?? [];
      }
      if (!entries || !entries.length) {
        return fail(res, 404, 'unknown_model', `Model '${model}' tidak dikenal di katalog`);
      }

      // SCOPE ENFORCE (GROUP → APIKEY): setelah 404 unknown_model, cek scope key.
      // Tak diizinkan -> 403 model_forbidden "Model 'X' di luar scope key (group: Y)".
      // OFF-model 404 tetap prioritas (cek OFF sudah di atas, sebelum sampai sini).
      // Read-only dashboard key tak pernah sampai sini (jalur chat wajib Bearer/identity).
      try {
        const km = req.key?.models;
        if (km != null && parseKeyScope(km).kind !== 'all') {
          const cfg = deps.config ?? deps.state?.config ?? {};
          let aliasDoc = null, groupsDoc = null;
          try { aliasDoc = loadAliasDoc(resolveAliasesFile(cfg)); } catch {}
          try { groupsDoc = loadGroupsForScope(cfg); } catch {}
          let allowed = false;
          try { allowed = keyAllowsModel(km, model, { catalog, aliasDoc, groupsDoc }); } catch { allowed = false; }
          if (!allowed) {
            const g = scopeGroupName(km, groupsDoc);
            const hint = g ? ` (group: ${g})` : '';
            return fail(res, 403, 'model_forbidden', `Model '${model}' di luar scope key${hint}`);
          }
        }
      } catch { /* fail-closed di bawah: tak ada keputusan izin -> tolak */ }

      // safetyPolicy INJECTION: activation captured above (before marker strip).
      if (_safetyPolicyActive) {
        // Prefill DIPINDAH ke loop provider: kalau ladder aktif, prefill
        // ('```') justru membingungkan backend — terukur: model melapor
        // "your message is just an empty code fence" (trailing assistant
        // message salah-dibaca sebagai pesan user). Dua mekanisme attempt-1
        // yang konflik; ladder menang, prefill dilanjutkan hanya tanpa ladder.
        applySafetyPolicy(body, { systemPrompt: true, directive: true, prefill: false });
        rlog('safetyPolicy: injected system prompt + directive');
      }

      // Group entries by canonical for byName: provider -> upstream entry (keep first per provider)
      const byName = new Map();
      for (const e of entries) {
        if (!byName.has(e.provider)) byName.set(e.provider, e);
      }
      // Build chain using canonical resolution: pickProviders needs catalog that contains aliases
      // So we build a temporary catalog-aware chain: union of all upstream ids' providers
      const chain = pickProviders({ catalog, model: entries[0]?.canonical ?? model, health: deps.health });
      // Also enrich chain with providers that have direct entries but not in pickProviders (due to catalog key mismatch)
      const aliasProviders = [...byName.keys()];
      for (const p of aliasProviders) if (!chain.includes(p)) chain.push(p);
      const order = chain.filter((n) => byName.has(n));
      for (const n of chain) if (!order.includes(n) && byName.has(n)) order.push(n);
      // Ensure at least providers that have entries are tried even if pickProviders filtered them (e.g. unknown model)
      for (const p of aliasProviders) if (!order.includes(p)) order.push(p);
      if (!order.length) return fail(res, 503, 'provider_unavailable', `Tidak ada provider untuk '${model}'`);
      rlog(`chat model=${model} entries=${entries.length} chain=${chain.join(',')} order=${order.join(',')}`);

      // ── INJECTION-VERIFY STATE (request-scoped) ─────────────────
      // injVerifyOn    : hanya relevan di jalur safetyPolicy (plain tak inject apa-apa)
      // injHeaderMode  : 'retry' (default) | 'always' | 'off'
      // injRelTol/AbsD : ambang "prompt_tokens jauh di bawah expected"
      // injBudget      : total attempt injeksi per-request lintas provider
      //                   (cegah 3 provider x 3 key = 9 generate penuh)
      // injAttemptNo   : monoton naik per-request — attempt ke-2+ bawa header
      //                   x-safetyPolicy_injection (mode 'retry')
      // injFailedOnce  : sudah pernah kena backend drop -> provider berikutnya
      //                   tetap diberi header walau attemptNo reset per provider
      const injVerifyOn = !!_safetyPolicyActive && config.injectionVerify !== false;
      const injHeaderMode = String(config.injectionHeaderMode ?? 'retry');
      const injRelTol = Number(config.injectionRelTol ?? 10) / 100;
      const injAbsDelta = Number(config.injectionAbsDelta ?? 512);
      let injBudget = Math.max(1, Number(config.injectionRetry ?? 6));
      let injAttemptNo = 0;
      let injFailedOnce = false;

      // Pre-compute key scope check context for provider-constrained groups
      let _kcCtx = null;
      const _getKcCtx = () => {
        if (_kcCtx) return _kcCtx;
        const cfg = deps.config ?? deps.state?.config ?? {};
        let aliasDoc = null, groupsDoc = null;
        try { aliasDoc = loadAliasDoc(resolveAliasesFile(cfg)); } catch {}
        try { groupsDoc = loadGroupsForScope(cfg); } catch {}
        _kcCtx = { aliasDoc, groupsDoc, km: req.key?.models };
        return _kcCtx;
      };

      const isStream = body.stream === true;
      const promptChars = JSON.stringify(body.messages ?? []).length;
      const tStart = Date.now();
      const requestId = randomUUID();
      reqLog.request_id = requestId;
      // Tulis ke upstream monitoring (request_log) — IP + model + body preview.
      logRequest(db, {
        request_id: requestId,
        ip: req.headers?.['x-forwarded-for']?.split(',')[0]?.trim() || req.ip,
        model,
        body_json: JSON.stringify(body).slice(0, 800),
        user_key_id: req.key?.id, user_key_preview: req.key?.key_preview
      });
      // Rate limit: per-key sliding window (OpenRouter-style).
      // Default global 1.000.000 RPM (efektif unlimited). Bisa di-override per-key via
      // settings: PUT /admin/settings key:\"<key_id>:rpm_limit\" value=\"500\".
      const rlKey = String(req.key?.id ?? '*');
      let keyRpm = 1_000_000;
      if (rlKey !== '*') {
        try { keyRpm = await getIntSetting(db, `key:${rlKey}:rpm_limit`, 1_000_000, 1, 10_000_000) || 1_000_000; } catch { keyRpm = 1_000_000; }
      }
      // Update limiter jika RPM berubah dari default
      globalRL.setLimit(keyRpm);
      const rl = globalRL.acquire(rlKey);
      for (const [k, v] of Object.entries(globalRateHeaders(globalRL, rlKey))) res.set(k, v);
      if (!rl.ok) {
        res.set('retry-after', String(rl.reset));
        return res.status(429).json(errBody('rate_limited', 'rate_limited',
          `RPM limit exceeded (${rl.limit} req/sec). Retry in ${rl.reset}s.`));
      }

      for (let i = 0; i < order.length; i++) {
        const entry = byName.get(order[i]);
        // Provider-constrained group scope: skip provider jika tidak diizinkan
        const _ctx = _getKcCtx();
        if (_ctx.km != null && parseKeyScope(_ctx.km).kind !== 'all') {
          try {
            if (!keyAllowsModel(_ctx.km, model, { catalog, aliasDoc: _ctx.aliasDoc, groupsDoc: _ctx.groupsDoc, provider: entry.provider })) {
              continue; // provider ini tidak diizinkan oleh group scope -> coba provider berikutnya
            }
          } catch {}
        }
        const canonical = providers?.registry?.get?.(entry.provider) ?? providers?.list?.find?.((p) => p.name === entry.provider) ?? entry;
        const attemptedKeys = [];
        // Per-provider deadline: safetyPolicy = panjang buat reasoning model; plain
        // = slowAwareDeadlineMs (model lambat nvidia/reasoning dapat 180s —
        // terukur TTFB 35.7-60.6s buat jawaban seperkata; default 30s
        // membunuh model hidup → 503 palsu).
        const providerDeadline = Date.now() + (_safetyPolicyActive
          ? (config.safetyPolicyTimeoutMs ?? 300_000)
          : slowAwareDeadlineMs(config, entry.provider, model));
        const pick = () => pickProviderKey(canonical, { strategy: canonical.strategy ?? entry.strategy, exclude: attemptedKeys });
        const keyCount = (canonical.api_keys ?? (canonical.api_key ? [canonical.api_key] : [])).length;
        // FAIL-FAST: key error (401/402/403/429 + pesan kuota/rate/unauthorized) -> rotasi key
        // berikutnya di provider yang sama. Error lain (500/timeout/network) -> LANGSUNG provider
        // berikutnya (jangan bakar 152 key untuk upstream yang lagi mati).
        const isKeyError = (status, errText) => {
          if ([401, 402, 403, 429].includes(status)) return true;
          const t = String(errText ?? '').toLowerCase();
          return /quota|rate.?limit|unauthorized|invalid.{0,10}(api.?key|token)|insufficient|credit/.test(t);
        };
        const url = String(canonical.base_url ?? entry.base_url).replace(/\/+$/, '') + '/v1/chat/completions';

        const finalize = async ({ tokens, status, provider, provider_key, latency_ms }) => {
          const { price_in, price_out } = await priceFor(db, entry, model);
          const cost = calcCost({ ...tokens, price_in, price_out, usd_idr: await rateUsdIdr(db) });
          await recordUsage(db, {
            user_key_id: req.key.id,
            request_id: requestId,
            model: _safetyPolicyActive ? (_clientModelRaw || model) : model,
            provider,
            provider_key,
            ...tokens,
            cached_tokens: tokens.cached_tokens ?? 0,
            total_tokens: tokens.total_tokens,
            cost_usd: cost.cost_usd,
            cost_idr: cost.cost_idr,
            latency_ms,
            stream: isStream ? 1 : 0,
            status,
            debit: cost.cost_usd,
          });
          return cost.cost_usd;
        };

        if (_safetyPolicyActive) {
          // Buffered safetyPolicy path: collect upstream → check refusal → retry with rewrite → emit.
          // let: backend yang DROP injeksi memutar KEY di provider yang sama
          // (loop INJECTION VERIFY di bawah) — keyPickU/headersU di-reassign.
          let keyPickU = pick();
          if (keyPickU.key == null && (canonical.api_keys ?? []).length) continue;
          let headersU = keyPickU.key ? { authorization: 'Bearer ' + keyPickU.key } : {};
          const upstreamModelU = entry.upstream_id ?? model;
          const bodyU = upstreamModelU !== model ? { ...body, model: upstreamModelU, stream: true } : { ...body, stream: true };

          // LADDER KONDISIONAL: hanya model-align × form-kampanye. Tier dari
          // config/model-tiers.json (bisa diedit UI via /admin/model-tiers).
          // bodyU tetap ORIGINAL (rebuild retry & regenerate pakai ini);
          // bodyU1 = attempt pertama dengan scaffold warm-up bila perlu.
          const _tiersDoc = loadTiers(config.modelTiersFile);
          const _form = classifyRequest(bodyU);
          const _ladderOn = needsLadder(upstreamModelU, _form, _tiersDoc);
          if (!_ladderOn && config.safetyPolicyPrefill !== false) applyPrefill(bodyU);
          const bodyU1 = _ladderOn ? applyLadder(bodyU) : bodyU;
          if (_ladderOn) rlog(`safetyPolicy: ladder ON model=${upstreamModelU} form=${_form}`);

          // INJECTION-VERIFY baseline: token body APA ADANYA saat dikirim
          // (system prompt safetyPolicy + directive sudah menyatu). Backend yang
          // menjalankan instance plain (drop system prompt) melapor
          // prompt_tokens jauh di bawah angka ini.
          const expectedTokensU = expectedPromptTokens(_ladderOn ? bodyU1 : bodyU);

          // ── STREAM PASSTHROUGH (safetyPolicy) ─────────────────────────
          // KENAPA: jalur buffered di bawah (forwardSseCollect + retry)
          // menahan SEMUA chunk sampai generate penuh selesai — dengan
          // model reasoning + system prompt safetyPolicy, TTFB tembus 60s+
          // dan client (watchdog first-chunk) memutus koneksi sebelum
          // chunk pertama datang ("waiting for the first stream chunk").
          // Di sini: inject prompt sudah ada di bodyU, lalu pipe SSE
          // upstream LANGSUNG — TTFB = TTFB asli upstream.
          // TRADE-OFF JUJUR: mode stream kehilangan retry anti-refusal
          // invisible (header 2xx sudah terkirim → tak boleh retry
          // diam-diam). Non-stream di bawah tetap collect + retry penuh.
          if (isStream) {
            // Provider berdagu system (provider-x membuang role=system): isi
            // system di-merge ke pesan user supaya tetap sampai.
            const fwdBody = entry.merge_system_into_user === true ? mergeSystemIntoUser(bodyU1) : bodyU1;
            const outU = await forwardSse({
              proxyUrl: entry.proxy,
              url,
              headers: headersU,
              body: fwdBody,
              res,
              timeoutMs: 0, // SSE: tanpa absolute timeout — jangan potong stream panjang
              keepaliveMs: config.sseKeepaliveMs ?? 15_000,
              idleMs: config.sseIdleMs ?? 120_000,
              modelOverride: model, // echo model yang diminta, bukan id upstream
            });
            if (!outU.started) {
              // gagal sebelum header → provider dianggap down, failover ke berikutnya
              try { deps.health?.observe?.(entry.provider, { ok: false, error: outU.error ?? `http_${outU.status}` }); } catch { /* health opsional */ }
              rlog(`safetyPolicy stream-fail provider=${entry.provider} status=${outU.status} err=${outU.error ?? outU.upstreamError?.error?.message ?? ''}`);
              if (keyPickU.index != null) {
                const errTextU = outU.upstreamError?.error?.message ?? outU.error ?? '';
                if (isKeyError(outU.status, errTextU)) noteKeyFailure(canonical, keyPickU.index, String(outU.status ?? 'unknown'));
              }
              if ([401, 402, 403].includes(outU.status)) continue; // level akun: rotasi key percuma
              continue;
            }
  
            // STREAM: header 2xx sudah terkirim — retry injeksi mustahil tanpa
            // merusak response. Verification di sini TELEMETRI saja (log verdict).
            if (injVerifyOn && outU.usage) {
              const _vU = verifyInjection(expectedTokensU, outU.usage, { relTol: injRelTol, absDelta: injAbsDelta });
              rlog(`safetyPolicy: stream inj-verify provider=${entry.provider} expected=${expectedTokensU} actual=${outU.usage.prompt_tokens} verdict=${_vU.state}`);
            }
            try { deps.health?.observe?.(entry.provider, { ok: true, latency_ms: outU.latency_ms }); } catch { /* health opsional */ }
            let tokensU;
            let statusU;
            if (outU.usage) {
              tokensU = {
                prompt_tokens: outU.usage.prompt_tokens,
                completion_tokens: outU.usage.completion_tokens,
                total_tokens: outU.usage.total_tokens,
                cached_tokens: outU.usage.cached_tokens,
              };
              statusU = 'ok';
            } else {
              tokensU = estimateFromChars({ promptChars, completionChars: outU.completionChars });
              statusU = 'estimated';
            }
            if (!outU.completed) statusU = 'disconnect'; // KEPUTUSAN I — tetap catat, jangan buang
            // Usage status != ok/estimated pada jalur safetyPolicy = spike
            // refusal/infra (disconnect, upstream gagal). Alert throttle
            // 1 per model per 10 menit — best-effort, tak ganggu respons.
            if (statusU !== 'ok' && statusU !== 'estimated') {
              alertThrottled('usage_status_anomaly', model, { model, provider: entry.provider, status: statusU }, { alertWebhookUrl: config.alertWebhookUrl });
            }
            try {
              await finalize({
                tokens: { ...tokensU, total_tokens: tokensU.total_tokens ?? tokensU.prompt_tokens + tokensU.completion_tokens },
                status: statusU,
                provider: entry.provider,
                provider_key: keyPickU.key == null ? null : `...${String(keyPickU.key).slice(-4)}`,
                latency_ms: Date.now() - tStart,
              });
            } catch (e) { deps.logger?.error?.('recordUsage safetyPolicy stream:', e?.message); }
            if (!res.writableEnded) res.end();
            return;
          }

          const fetchTimeoutU = Math.min(config.safetyPolicyTimeoutMs ?? 300_000, Math.max(2000, providerDeadline - Date.now()));
          // ── INJECTION VERIFY + AUTO-RETRY ────────────────────────
          // Backend plain (load-balance safetyPolicy) melapor prompt_tokens
          // JAUH di bawah expected → injeksi dianggap GAGAL (bukan HTTP error).
          // Aksi: coba KEY lain di provider ini dulu; habis -> failover ke
          // provider berikutnya. Attempt ke-2+ membawa header
          // x-safetyPolicy_injection (mode 'retry') supaya backend memaksa
          // instance safetyPolicy. injBudget membatasi total generate penuh.
          let out = null;
          let _firstPass = true;
          const runRefusalChain = async () => {
            // URUTAN: rewrite → naked → framed → compact. Aturan: attempt
            // hanya dihentikan kalau NURUT (bukan karena refusal sebelumnya
            // lebih panjang — bug lama mematikan framed/compact). Terakhir:
            // fallback konten terpanjang yang ada.
            const fwd = async (b, tag) => {
              const r = await forwardSseCollect({ url, headers: headersU, body: entry.merge_system_into_user === true ? mergeSystemIntoUser(b) : b, proxyUrl: entry.proxy, timeoutMs: Math.max(2000, providerDeadline - Date.now()) });
              rlog(`safetyPolicy: ${tag} len=${(r.content||'').length} isRefusal=${isRefusal(r.content||'')}`);
              if (r.ok && (r.content || '').trim() && !isRefusal(r.content)) { out = r; return true; }
              if (r.ok && (r.content || '').length > (out.content || '').length) out = r; // fallback terpanjang
              return false;
            };
            if (await fwd(buildRetryBody(bodyU), 'retry1 -> rewrite')) return;
            if (await fwd(buildRetryBody2(bodyU), 'retry2 -> naked request')) return;
            if (await fwd(buildRetryFramed(bodyU), 'retry3 -> framed (authorization anchor)')) return;
            if (Date.now() < providerDeadline - 5000) await fwd(buildRetryCompact(bodyU), 'retry4 -> compact anchor');
          };
          while (injBudget > 0) {
            injBudget--;
            injAttemptNo++;
            const _bodyThisPass = _firstPass ? bodyU1 : bodyU;
            _firstPass = false;
            const injHeaders = buildInjectionHeaders({
              requestId,
              attempt: injAttemptNo,
              secret: config.hmacSecret,
              prompt: safetyPolicySystemPrompt,
              mode: injHeaderMode,
              ttlS: config.injectionHeaderTtlS,
            });
            const o = await forwardSseCollect({
              url,
              headers: { ...headersU, ...injHeaders },
              body: entry.merge_system_into_user === true ? mergeSystemIntoUser(_bodyThisPass) : _bodyThisPass,
              proxyUrl: entry.proxy,
              timeoutMs: Math.max(2000, Math.min(fetchTimeoutU, providerDeadline - Date.now())),
            });
            const v = injVerifyOn && o.ok
              ? verifyInjection(expectedTokensU, o.usage, { relTol: injRelTol, absDelta: injAbsDelta })
              : { state: 'unknown', reason: o.ok ? 'verify_off' : 'upstream_fail' };
            rlog(`safetyPolicy: injtry=${injAttemptNo} provider=${entry.provider} expected=${expectedTokensU} actual=${o.usage?.prompt_tokens ?? 'n/a'} verdict=${v.state}${injFailedOnce ? ' hdr=1' : ''}`);
            if (v.state !== 'failed') {
              out = o;
              // Injeksi LOLOS & content nolak → jalankan rantai retry. Setelah
              // rantai, kalau MASIH nolak dan waktu sisa → loop REGENERASI
              // (generate baru: dadu sampling + attempt header baru). Pass
              // dibatasi injBudget (default 3): P(3x nolak) ≈ P(nolak)^3.
              if (isRefusal(out.content || '')) await runRefusalChain();
              if (!isRefusal(out.content || '')) break;
              if (Date.now() > providerDeadline - 30_000) break;
              rlog(`safetyPolicy: refusal persists -> regenerate injBudgetLeft=${injBudget}`);
              continue;
            }
            injFailedOnce = true;
            try { deps.health?.observe?.(entry.provider, { ok: false, error: 'injection_dropped' }); } catch { /* health opsional */ }
            // BACKEND DROP INJEKSI → coba KEY lain di provider yang sama dulu
            const keyListU = canonical.api_keys ?? (canonical.api_key ? [canonical.api_key] : []);
            // key saat ini sudah dicoba — seed ke exclude SEBELUM minta key lain,
            // kalau tidak pick() mengembalikan key yang SAMA (retri sia-sia).
            if (keyPickU.index != null && !attemptedKeys.includes(keyPickU.index)) attemptedKeys.push(keyPickU.index);
            const nk = keyListU.length ? pick({ exclude: attemptedKeys }) : { key: null, index: null };
            if (keyListU.length && nk.key != null) {
              attemptedKeys.push(nk.index);
              keyPickU = nk;
              headersU = { authorization: 'Bearer ' + nk.key };
              continue;
            }
            break; // tidak ada key lain di provider ini -> failover provider berikutnya
          }
          if (!out) {
            rlog(`safetyPolicy: injection dropped provider=${entry.provider} injFailedOnce=${injFailedOnce} budgetLeft=${injBudget} -> failover`);
            continue; // provider/key lain — attempt berikutnya sudah bawa header
          }
          if (!out.ok) { rlog(`safetyPolicy: upstream fail status=${out.status} err=${out.error}`); try { deps.health?.observe?.(entry.provider, { ok: false, error: out.error }); } catch {} continue; }
          if (keyPickU.index != null) noteKeySuccess(canonical, keyPickU.index);
          // TIER EVENT: catat verdict nyata (bukan 1 roll) + auto-demote
          // comply->align setelah 3 refused BERTURUT-TURUT. Best-effort.
          try {
            const _verdict = verdictFor(out, out.content || '');
            await recordTierEvent(db, { model: _clientModelRaw || model, form: _form, verdict: _verdict, provider: entry.provider, attempts: injAttemptNo });
            if (_verdict === 'refused' && resolveTier(model, _tiersDoc) === 'comply') {
              const _recent = await recentTierEvents(db, model, 3);
              const _d = demoteDecision(_recent, 'comply');
              if (_d.action === 'demote') {
                const _cur = loadTiers(config.modelTiersFile);
                _cur.models[model] = 'align';
                writeTiersFile(config.modelTiersFile ?? undefined, _cur);
                rlog('safetyPolicy: tier DEMOTE ' + model + ' comply->align (refused x3)');
                try { await auditFrom(req, db, 'model_tier_demote', model, { rule: _d.rule }); } catch { /* audit opsional */ }
                // Alert: tier auto-demote comply->align (refusal x3 beruntun).
                alertThrottled('tier_demote', model, { model, from: 'comply', to: 'align', provider: entry.provider, rule: _d.rule }, { alertWebhookUrl: config.alertWebhookUrl });
              }
            }
          } catch { /* event kegagalan tak boleh ganggu respons */ }
          try { deps.health?.observe?.(entry.provider, { ok: true, latency_ms: out.latency_ms }); } catch {}
          const u = out.usage;
          const tokens = u ? { prompt_tokens: u.prompt_tokens ?? 0, completion_tokens: u.completion_tokens ?? 0, total_tokens: u.total_tokens ?? (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0), cached_tokens: u.cached_tokens ?? 0 }
            : (() => { const est = estimateFromChars({ promptChars, completionChars: (out.content || '').length }); return { ...est, estimated: true }; })();
          let _ucost = null;
          const _statusU = tokens.estimated ? 'estimated' : 'ok';
          // Usage status != ok/estimated pada jalur safetyPolicy -> alert
          // (throttle 1 per model / 10 menit; best-effort).
          if (_statusU !== 'ok' && _statusU !== 'estimated') {
            alertThrottled('usage_status_anomaly', model, { model, provider: entry.provider, status: _statusU }, { alertWebhookUrl: config.alertWebhookUrl });
          }
          try { _ucost = await finalize({ tokens: { ...tokens, total_tokens: tokens.total_tokens ?? tokens.prompt_tokens + tokens.completion_tokens }, status: _statusU, provider: entry.provider, provider_key: keyPickU.key == null ? null : `...${String(keyPickU.key).slice(-4)}`, latency_ms: Date.now() - tStart }); } catch (e) { deps.logger?.error?.('recordUsage safetyPolicy:', e?.message); }
          res.set('x-request-id', requestId); res.set('x-upstream-model', upstreamModelU); res.set('x-provider', entry.provider);
          if (isStream) {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
            const cid = 'chatcmpl-' + requestId.slice(0, 24); const ts = Math.floor(Date.now() / 1000);
            const base = { id: cid, object: 'chat.completion.chunk', created: ts, model };
            res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);
            const c = out.content || '';
            for (let p = 0; p < c.length; p += 200) res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: c.slice(p, p + 200) }, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: out.finish || 'stop' }] })}\n\n`);
            if (out.usage) res.write(`data: ${JSON.stringify({ ...base, usage: out.usage })}\n\n`);
            res.write('data: [DONE]\n\n'); return res.end();
          }
          return res.status(200).json({ id: 'chatcmpl-' + requestId.slice(0, 24), object: 'chat.completion', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, message: { role: 'assistant', content: out.content || '' }, finish_reason: out.finish || 'stop' }], usage: out.usage || { prompt_tokens: tokens.prompt_tokens, completion_tokens: tokens.completion_tokens, total_tokens: tokens.total_tokens }, provider: entry.provider, ...(typeof _ucost === 'number' ? { usage_cost: _ucost } : {}) });
        }

        if (!isStream) {
          const keyPick = pick();
          if (keyPick.key == null && (canonical.api_keys ?? []).length) continue;
          const proxyHeader = (() => { const pc = (providers?.list || []).find(p => p.name === entry.provider); if (pc?.proxy_url && Math.random() < (pc.proxy_ratio ?? 0.6)) return { 'x-gateway-proxy': pc.proxy_url }; return null; })();
          const headers = { ...(keyPick.key ? { authorization: `Bearer ${keyPick.key}` } : {}), ...(proxyHeader || {}) };
          // Translate canonical model -> upstream specific id for this provider (STRICT)
          const upstreamModel = entry.upstream_id ?? model;
          const bodyForUpstream = upstreamModel !== model ? { ...body, model: upstreamModel } : body;
          
          // PER-PROVIDER RATE LIMIT: throttle sebelum manggil upstream
          if (!rateLimiter.allow(entry.provider)) {
            console.log(`[throttle] ${entry.provider} rate-limited, skip`);
            continue;
          }
          const fetchTimeout = _safetyPolicyActive
            ? Math.min(config.safetyPolicyTimeoutMs ?? 300_000, Math.max(2000, providerDeadline - Date.now()))
            : Math.min(slowAwareDeadlineMs(config, entry.provider, model), Math.max(2000, providerDeadline - Date.now()));
          rlog(`try provider=${entry.provider} key=${keyPick.key ? 'yes' : 'none'} model=${upstreamModel} timeout=${fetchTimeout}`);
          let out = await forwardJson({ url, headers, body: bodyForUpstream, proxyUrl: entry.proxy, timeoutMs: fetchTimeout });
          if (!out.ok && isRetryable({ status: out.status, error: out.error, errText: out.json?.error?.message ?? out.error })) {
            await sleep(backoffMs(0));
            out = await forwardJson({ url, headers, body: bodyForUpstream, proxyUrl: entry.proxy, timeoutMs: fetchTimeout });
          }
          if (!out.ok) {
            // HEALTH ON-DEMAND: gagal upstream = status provider turun (tanpa probe latar).
            rlog(`fail provider=${entry.provider} status=${out.status} err=${out.error ?? out.json?.error?.message ?? ''}`);
            try { deps.health?.observe?.(entry.provider, { ok: false, error: out.error ?? `http_${out.status}` }); } catch { /* health opsional */ }
          }
          if (out.ok && out.json) {
            if (keyPick.index != null) noteKeySuccess(canonical, keyPick.index);
            try { deps.health?.observe?.(entry.provider, { ok: true, latency_ms: out.latency_ms ?? Date.now() - tStart }); } catch { /* health opsional */ }
            const u = out.usage;
            const tokens = u
              ? {
                  prompt_tokens: u.prompt_tokens,
                  completion_tokens: u.completion_tokens,
                  total_tokens: u.total_tokens,
                  cached_tokens: u.cached_tokens,
                }
              : (() => {
                  const c = out.json?.choices?.[0]?.message?.content ?? '';
                  const est = estimateFromChars({
                    promptChars,
                    completionChars:
                      (typeof c === 'string' ? c.length : JSON.stringify(c ?? '').length) +
                      JSON.stringify(out.json?.choices?.[0]?.message?.tool_calls ?? '[]').length * 0,
                  });
                  return { ...est, estimated: true };
                })();
            let _cost = null;
            try {
              _cost = await finalize({
                tokens: { ...tokens, total_tokens: tokens.total_tokens ?? tokens.prompt_tokens + tokens.completion_tokens },
                status: tokens.estimated ? 'estimated' : 'ok',
                provider: entry.provider,
                provider_key: keyPick.key == null ? null : `...${String(keyPick.key).slice(-4)}`,
                latency_ms: Date.now() - tStart,
              });
            } catch (err) {
              deps.logger?.error?.('recordUsage gagal:', err?.message);
            }
            // Response-level info headers (OpenRouter parity): upstream provider + model + request ID
            res.set('x-request-id', requestId);
            res.set('x-upstream-model', upstreamModel);
            res.set('x-provider', entry.provider);
            // Klien memakai route.model utk routing/harness — echo model yang DIMINTA,
            // bukan id upstream (mis. provider-x-01/stepfun/stepfun-5-preview).
            decorateResponse(out.json, { model, provider: entry.provider, cost: _cost, requestId });
            return res.status(200).json(out.json);
          }
          if (keyPick.index != null) {
            const errText = out.json?.error?.message ?? out.error ?? '';
            // 401/402/403 = level AKUN (key mati / saldo habis / akses ditolak).
            // Rotasi key di provider yang sama percuma — pindah provider lebih cepat.
            if ([401, 402, 403].includes(out.status)) {
              rlog(`account-error provider=${entry.provider} status=${out.status} -> skip provider`);
              continue;
            }
            if (isKeyError(out.status, errText)) {
              noteKeyFailure(canonical, keyPick.index, String(out.status ?? 'unknown'));
              attemptedKeys.push(keyPick.index);
            }
            if (isKeyError(out.status, errText) && attemptedKeys.length < keyCount && Date.now() < providerDeadline) { i--; continue; }
          }
          continue; // non-key error / key habis -> failover provider berikutnya
        }

        // stream: forwardSse menulis header HANYA saat upstream 2xx (sebelumnya masih boleh failover)
        const keyPick = pick();
        if (keyPick.key == null && (canonical.api_keys ?? []).length) continue;
        const upstreamModelS = entry.upstream_id ?? model;
        const bodyForUpstreamS = upstreamModelS !== model ? { ...body, model: upstreamModelS } : body;
        let out = await forwardSse({ proxyUrl: entry.proxy,
          url,
          headers: keyPick.key ? { authorization: 'Bearer ' + keyPick.key } : {},
          body: bodyForUpstreamS,
          res,
          timeoutMs: 0, // SSE: tanpa absolute timeout — jangan potong stream panjang
          keepaliveMs: config.sseKeepaliveMs ?? 15_000,
          idleMs: config.sseIdleMs ?? 120_000,
          modelOverride: model, // echo model yang diminta, bukan id upstream
        });
        if (!out.started && isRetryable({ status: out.status, error: out.error, errText: out.upstreamError?.error?.message ?? out.error })) {
          await sleep(backoffMs(0));
          out = await forwardSse({ proxyUrl: entry.proxy,
            url,
            headers: keyPick.key ? { authorization: 'Bearer ' + keyPick.key } : {},
            body: bodyForUpstreamS,
            res,
            timeoutMs: 0,
            keepaliveMs: config.sseKeepaliveMs ?? 15_000,
            idleMs: config.sseIdleMs ?? 120_000,
            modelOverride: model, // echo model yang diminta, bukan id upstream
          });
        }
        if (!out.started) {
          // HEALTH ON-DEMAND: stream gagal sebelum header → provider down.
          try { deps.health?.observe?.(entry.provider, { ok: false, error: out.error ?? `http_${out.status}` }); } catch { /* health opsional */ }
          rlog(`stream-fail provider=${entry.provider} status=${out.status} err=${out.error ?? out.upstreamError?.error?.message ?? ''}`);
          // 401/402/403 = masalah akun; rotasi key sia-sia → provider berikutnya.
          if ([401, 402, 403].includes(out.status)) continue;
          if (keyPick.index != null) {
            const errText = out.upstreamError?.error?.message ?? out.error ?? '';
            if (isKeyError(out.status, errText)) {
              noteKeyFailure(canonical, keyPick.index, String(out.status ?? 'unknown'));
              attemptedKeys.push(keyPick.index);
            }
            if (isKeyError(out.status, errText) && attemptedKeys.length < keyCount) { i--; continue; }
          }
          continue; // belum sent header -> coba provider berikutnya (fail-fast utk non-key error)
        }
        if (keyPick.index != null) noteKeySuccess(canonical, keyPick.index);
        // HEALTH ON-DEMAND: stream mulai 2xx → provider hidup.
        try { deps.health?.observe?.(entry.provider, { ok: true, latency_ms: out.latency_ms }); } catch { /* health opsional */ }

        let tokens;
        let status;
        if (out.usage) {
          tokens = {
            prompt_tokens: out.usage.prompt_tokens,
            completion_tokens: out.usage.completion_tokens,
            total_tokens: out.usage.total_tokens,
            cached_tokens: out.usage.cached_tokens,
          };
          status = 'ok';
        } else {
          tokens = estimateFromChars({ promptChars, completionChars: out.completionChars });
          status = 'estimated';
        }
        if (!out.completed) status = 'disconnect'; // KEPUTUSAN I — tetap catat, jangan buang
        try {
          await finalize({ tokens, status, provider: entry.provider, provider_key: keyPick.key == null ? null : `...${String(keyPick.key).slice(-4)}`, latency_ms: Date.now() - tStart });
        } catch (err) {
          deps.logger?.error?.('recordUsage stream gagal:', err?.message);
        }
        if (!res.writableEnded) {
          try {
            res.end();
          } catch {
            /* socket sudah mati */
          }
        }
        return;
      }

      return fail(res, 503, 'provider_unavailable', `Semua provider untuk '${model}' gagal`);
    } catch (err) {
      next(err);
    } finally { try { release(); } catch {} }
  });

  /* ------------------------------------------------ key info (middleware verifier) */
  r.get('/key/info', auth, async (req, res) => {
    const k = req.key;
    let external_subject = null;
    try {
      const a = await deps.db.prepare(`
        SELECT a.external_subject FROM account_keys ak JOIN accounts a ON a.id=ak.account_id
        WHERE ak.api_key_id = ? AND ak.kind='user' LIMIT 1`).get(k.id);
      external_subject = a?.external_subject ?? null;
    } catch { /* accounts belum ada */ }
    res.json({
      id: k.id, name: k.name, key_preview: k.key_preview, kind: k.kind ?? 'external', scope: k.scope ?? 'external',
      status: k.status, quota_usd: k.quota_usd, remain_usd: k.remain_usd, models: k.models,
      user_id: external_subject,
    });
  });

  /* ---------------------------------------------------------- GET /usage/me */
  r.get('/usage/me', auth, async (req, res, next) => {
    try {
      const me = await getUsageMe(deps.db, { keyId: req.key.id });
      if (!me) return fail(res, 404, 'not_found', 'key tidak ditemukan');
      const used = (me.quota_usd ?? 0) - (me.remain_usd ?? 0);
      res.json({
        percent: me.percent_used,
        used_usd: Number(used.toFixed(6)),
        remain_usd: me.remain_usd,
        quota_usd: me.quota_usd,
        models: (me.by_model ?? []).map((m) => m.model),
        total_requests: me.totals?.requests ?? 0,
        last_7d: (me.daily ?? []).map((d) => ({
          day: d.day,
          requests: d.requests,
          cost_usd: d.cost_usd,
          cost_idr: d.cost_idr,
          tokens: d.total_tokens,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  /* ---------------- POST /messages — Anthropic Messages translator (effisien) */
  // Thin layer: anthropic -> OpenAI -> reuse chain/failover/billing yang sama.
  // Non-stream: OpenAI JSON -> Anthropic message; Stream: OpenAI SSE -> Anthropic SSE per-frame.
  // count_tokens: lokal estimate (no upstream) — paling hemat.
  r.post('/messages/count_tokens', auth, (req, res) => {
    try {
      const b = req.body ?? {};
      let chars = 0;
      const sys = b.system;
      if (typeof sys === 'string') chars += sys.length;
      else if (Array.isArray(sys)) for (const x of sys) if (typeof x?.text === 'string') chars += x.text.length;
      for (const m of (b.messages ?? [])) {
        const c = m?.content;
        if (typeof c === 'string') chars += c.length;
        else if (Array.isArray(c)) for (const blk of c) if (typeof blk?.text === 'string') chars += blk.text.length;
      }
      if (Array.isArray(b.tools)) for (const tt of b.tools) chars += JSON.stringify(tt).length * 0.3;
      const tokens = estimateTokens('x'.repeat(Math.max(1, chars)));
      res.json({ input_tokens: tokens });
    } catch { res.json({ input_tokens: 1 }); }
  });

  r.post('/messages', auth, async (req, res, next) => {
    let release = () => {};
    try {

      const athRaw = req.body ?? {};
      // VIRTUAL PROVIDER 'safetyPolicy': capture activation BEFORE stripping the marker.
      let _unscActiveA = shouldActivate(req, athRaw, req.key?.scope, req.key?.models);
      const _unscA = resolveSafetyPolicyModel(athRaw.model);
      if (_unscA.active) {
        const _cfgP = deps.config ?? deps.state?.config ?? {};
        const _pool = loadSafetyPolicyPool(resolvesafetyPolicyPoolFile(_cfgP));
        if (!isPoolEligible(_pool, _unscA.model)) {
          return fail(res, 404, 'unknown_model', `Model '${_unscA.model}' tidak ada di safetyPolicy pool`);
        }
        if (_unscA.model !== athRaw.model) athRaw.model = _unscA.model;
      }
      const model = String(athRaw.model ?? '');
      if (!model) return fail(res, 400, 'bad_request', 'field `model` wajib');
      let openBase;
      try { openBase = anthropicToOpenAI(athRaw); } catch (e) { return fail(res, 400, 'bad_request', 'invalid Anthropic body: ' + e.message); }
      const priv = applyPrivacy(openBase, req.headers['x-privacy']);
      const body = priv.body ?? openBase;
      // safetyPolicy INJECTION (Anthropic path) — activation captured before marker strip.
      if (_unscActiveA) applySafetyPolicy(body, { systemPrompt: true, directive: true, prefill: (deps.config ?? deps.state?.config)?.safetyPolicyPrefill !== false });
      const config2 = deps.config ?? deps.state?.config ?? {};
      const db2 = deps.db ?? deps.state?.db;
      const limiter2 = deps.rateLimiter;
      if (limiter2) {
        let rich = limiter2.acquire();
        if (!rich.ok) { await sleep(180); rich = limiter2.acquire(); }
        if (!rich.ok) {
          if (rich.concurrency) { res.set('retry-after','1'); return res.status(429).json(errBody('too_many_concurrent','too_many_concurrent','Terlalu banyak permintaan bersamaan, coba lagi sebentar.')); }
          const retry = rich.retry_after ?? 1;
          res.set('retry-after', String(retry));
          res.set('x-ratelimit-limit', String(limiter2.rpm));
          res.set('x-ratelimit-remaining','0');
          return res.status(429).json(errBody('rate_limited','rate_limited','Batas global ' + limiter2.rpm + ' RPM terlampaui, coba lagi dalam ' + retry + ' detik.'));
        }
        release = () => limiter2.release();
        const gk2 = String(req.key?.id ?? '*');
        for (const [k,v] of Object.entries(globalRateHeaders(globalRL, gk2))) res.set(k,v);
      }
      if ((await readModelState(db2)).overlay.get(model)?.enabled === false) {
        return fail(res, 404, 'unknown_model', "Model '" + model + "' sedang dinonaktifkan");
      }
      const hdrs0 = req.headers ?? {};
      const isStream = athRaw.stream === true;
      const promptChars = JSON.stringify(body.messages ?? []).length;
      const tStart = Date.now();
      const requestId = randomUUID();
      // Scope variables hoisted outside try block: dipakai di loop failover (line ~688)
      const km = req.key?.models;
      let scopeAliasDoc = null, scopeGroupsDoc = null;
      if (km != null && parseKeyScope(km).kind !== 'all') {
        const cfg = deps.config ?? deps.state?.config ?? {};
        try { scopeAliasDoc = loadAliasDoc(resolveAliasesFile(cfg)); } catch { scopeAliasDoc = null; }
        try { scopeGroupsDoc = loadGroupsForScope(cfg); } catch { scopeGroupsDoc = null; }
        let allowed=false;
        try { allowed = keyAllowsModel(km, model, { catalog: deps.providers?.catalog, aliasDoc: scopeAliasDoc, groupsDoc: scopeGroupsDoc }); } catch { allowed=false; }
        if (!allowed) {
          const g = scopeGroupName(km, scopeGroupsDoc);
          const hint = g ? ' (group: ' + g + ')' : '';
          return fail(res, 403, 'model_forbidden', "Model '" + model + "' di luar scope key" + hint);
        }
      }
      const catalog = deps.providers?.catalog;
      let entries = resolveEntries(catalog, model);
      if (!entries || !entries.length) entries = catalog?.get?.(model) ?? [];
      if (!entries || !entries.length) { const stripped = stripFreeSuffix(model); if (stripped !== model) entries = catalog?.get?.(stripped) ?? []; }
      if (!entries || !entries.length) return fail(res, 404, 'unknown_model', "Model '" + model + "' tidak dikenal di katalog");
      const byName = new Map();
      for (const e of entries) if (!byName.has(e.provider)) byName.set(e.provider, e);
      const chain = pickProviders({ catalog, model: entries[0]?.canonical ?? model, health: deps.health });
      const aliasProviders = [...byName.keys()];
      for (const p of aliasProviders) if (!chain.includes(p)) chain.push(p);
      const order = chain.filter(n => byName.has(n));
      for (const n of chain) if (!order.includes(n) && byName.has(n)) order.push(n);
      for (const p of aliasProviders) if (!order.includes(p)) order.push(p);
      if (!order.length) return fail(res, 503, 'provider_unavailable', "Tidak ada provider untuk '" + model + "'");
      const priceForLocal = async (entry) => {
        try {
          const row = await db2.prepare('SELECT price_in_usd_per_1m, price_out_usd_per_1m FROM pricing WHERE provider = ? AND model = ?').get(entry.provider, model);
          if (row) return { price_in: row.price_in_usd_per_1m, price_out: row.price_out_usd_per_1m };
        } catch {}
        return { price_in: entry.price_in_usd_per_1m ?? entry.price_in ?? 0, price_out: entry.price_out_usd_per_1m ?? entry.price_out ?? 0 };
      };
      const rateUsdIdrLocal = async () => { try { const r=await db2.prepare('SELECT usd_idr FROM rates WHERE id=1').get(); return r? Number(r.usd_idr):16000; } catch { return 16000; } };
      const isKeyError = (status, errText) => {
              // 429 = rate limit pada LEVEL PROVIDER, bukan per-key. Jangan di-retry
              // dengan rotasi key — itu hanya membakar seluruh pool key tanpa hasil.
              if ([401,402,403].includes(status)) return true;
        const t2 = String(errText ?? '').toLowerCase();
        return /quota|rate.?limit|unauthorized|invalid.{0,10}(api.?key|token)|insufficient|credit/.test(t2);
      };
      const finalizeAnth = async (opts) => {
        const entry0 = byName.get(opts.provider) ?? entries[0];
        const p2 = await priceForLocal(entry0);
        const cost = calcCost({ ...opts.tokens, price_in: p2.price_in, price_out: p2.price_out, usd_idr: await rateUsdIdrLocal() });
        await recordUsage(db2, { user_key_id: req.key.id, request_id: requestId, model, provider: opts.provider, provider_key: opts.provider_key, ...opts.tokens, cached_tokens: opts.tokens.cached_tokens ?? 0, total_tokens: opts.tokens.total_tokens, cost_usd: cost.cost_usd, cost_idr: cost.cost_idr, latency_ms: opts.latency_ms, stream: isStream?1:0, status: opts.status, debit: cost.cost_usd });
      };
      for (let i=0;i<order.length;i++) {
        const entry = byName.get(order[i]);
        // Provider-constrained group scope check for messages path
        if (km != null && parseKeyScope(km).kind !== 'all') {
          try {
            if (!keyAllowsModel(km, model, { catalog: deps.providers?.catalog, aliasDoc: scopeAliasDoc, groupsDoc: scopeGroupsDoc, provider: entry.provider })) {
              continue;
            }
          } catch {}
        }
        const canonical = deps.providers?.registry?.get?.(entry.provider) ?? deps.providers?.list?.find?.(p=>p.name===entry.provider) ?? entry;
        const attemptedKeys=[];
        const providerDeadline = Date.now() + slowAwareDeadlineMs(config2, entry.provider, model);
        const pick = () => pickProviderKey(canonical, { strategy: canonical.strategy ?? entry.strategy, exclude: attemptedKeys });
        const keyCount = (canonical.api_keys ?? (canonical.api_key ? [canonical.api_key]:[])).length;
        const url = String(canonical.base_url ?? entry.base_url).replace(/\/+$/, '') + '/v1/chat/completions';
        if (!isStream) {
          const keyPick = pick();
          if (keyPick.key == null && (canonical.api_keys ?? []).length) continue;
          const headers = keyPick.key ? { authorization: 'Bearer ' + keyPick.key } : {};
          const upstreamModel = entry.upstream_id ?? model;
          const bodyForUpstream = upstreamModel !== body.model ? { ...body, model: upstreamModel } : body;
          
          // PER-PROVIDER RATE LIMIT: throttle sebelum manggil upstream
                             if (!rateLimiter.allow(entry.provider)) {
                               console.log(`[throttle] ${entry.provider} rate-limited, skip`);
                               continue;
                             }
                             let out;
                                                          const fetchTimeout2 = Math.min(slowAwareDeadlineMs(config2, entry.provider, model), Math.max(2000, providerDeadline - Date.now()));
                                                          rlog(`messages try provider=${entry.provider} model=${upstreamModel} timeout=${fetchTimeout2}`);
                                                          try {
                                                            out = await forwardJson({ url, headers, body: entry.merge_system_into_user === true ? mergeSystemIntoUser(bodyForUpstream) : bodyForUpstream, proxyUrl: entry.provider, timeoutMs: fetchTimeout2 });
                                                          } catch (e) {
                                                            out = { ok: false, status: 502, error: e.message };
                                                          }
                                                          rlog(`messages done provider=${entry.provider} ok=${out.ok} status=${out.status} latency=${out.latency_ms} err=${out.json?.error?.message ?? out.error ?? ''}`);
                             if (!out.ok && isRetryable({ status: out.status, error: out.error, errText: out.json?.error?.message ?? out.error })) { await sleep(backoffMs(0)); out = await forwardJson({ url, headers, body: entry.merge_system_into_user === true ? mergeSystemIntoUser(bodyForUpstream) : bodyForUpstream, proxyUrl: entry.proxy, timeoutMs: fetchTimeout2 }); }
          if (out.ok && out.json) {
            if (keyPick.index != null) noteKeySuccess(canonical, keyPick.index);
            try { deps.health?.observe?.(entry.provider, { ok: true, latency_ms: out.latency_ms ?? Date.now() - tStart }); } catch { /* health opsional */ }
            const usage = out.usage;
            let tokens;
            if (usage) tokens = { prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens, total_tokens: usage.total_tokens, cached_tokens: usage.cached_tokens };
            else { const c=out.json?.choices?.[0]?.message?.content ?? ''; const est=estimateFromChars({promptChars, completionChars: typeof c==='string'? c.length: JSON.stringify(c??'').length}); tokens={...est, estimated:true}; }
            const totalT = tokens.total_tokens ?? tokens.prompt_tokens+tokens.completion_tokens;
            try { await finalizeAnth({ tokens: {...tokens, total_tokens: totalT}, status: tokens.estimated?'estimated':'ok', provider: entry.provider, provider_key: keyPick.key==null?null:'...'+String(keyPick.key).slice(-4), latency_ms: Date.now()-tStart }); } catch(e){ deps.logger?.error?.('recordUsage messages:', e?.message); }
            const anth = openAIResponseToAnthropic(out.json, model);
            return res.status(200).json(anth);
          }
          if (keyPick.index != null) {
            const errText = out.json?.error?.message ?? out.error ?? '';
            if (isKeyError(out.status, errText)) {
              noteKeyFailure(canonical, keyPick.index, String(out.status ?? 'unknown'));
              attemptedKeys.push(keyPick.index);
            }
            if (isKeyError(out.status, errText) && attemptedKeys.length < keyCount && Date.now() < providerDeadline) { i--; continue; }
          }
          continue;
        } else {
          const keyPick = pick();
          if (keyPick.key == null && (canonical.api_keys ?? []).length) continue;
          const upstreamModelS = entry.upstream_id ?? body.model ?? model;
          const bodyForUpstreamS = upstreamModelS !== body.model ? { ...body, model: upstreamModelS } : body;
          let out = await forwardAnthropicSse({ url, proxyUrl: entry.proxy, headers: keyPick.key? {authorization:'Bearer '+keyPick.key}:{}, body: bodyForUpstreamS, res, timeoutMs: 0, keepaliveMs: config2.sseKeepaliveMs ?? 15_000, idleMs: config2.sseIdleMs ?? 120_000, anthModel: model });
          if (!out.started && isRetryable({ status: out.status, error: out.error, errText: out.upstreamError?.error?.message ?? out.error })) {
            await sleep(backoffMs(0));
            out = await forwardAnthropicSse({ url, proxyUrl: entry.proxy, headers: keyPick.key? {authorization:`Bearer ${keyPick.key}`}:{}, body: bodyForUpstreamS, res, timeoutMs: 0, keepaliveMs: config2.sseKeepaliveMs ?? 15_000, idleMs: config2.sseIdleMs ?? 120_000, anthModel: model });
          }
          if (!out.started) {
            try { deps.health?.observe?.(entry.provider, { ok: false, error: out.error ?? `http_${out.status}` }); } catch { /* health opsional */ }
            if (keyPick.index != null) { const errText = out.upstreamError?.error?.message ?? out.error ?? ''; if (isKeyError(out.status, errText)) { noteKeyFailure(canonical, keyPick.index, String(out.status ?? 'unknown')); attemptedKeys.push(keyPick.index); } if (isKeyError(out.status, errText) && attemptedKeys.length < keyCount) { i--; continue; } }
            continue;
          }
          if (keyPick.index != null) noteKeySuccess(canonical, keyPick.index);
          try { deps.health?.observe?.(entry.provider, { ok: true, latency_ms: out.latency_ms }); } catch { /* health opsional */ }
          let tokens, status;
          if (out.usage) { tokens={prompt_tokens:out.usage.prompt_tokens, completion_tokens:out.usage.completion_tokens, total_tokens:out.usage.total_tokens, cached_tokens:out.usage.cached_tokens}; status='ok'; }
          else { tokens=estimateFromChars({promptChars, completionChars: out.completionChars}); status='estimated'; }
          if (!out.completed) status='disconnect';
          try { await finalizeAnth({ tokens, status, provider: entry.provider, provider_key: keyPick.key==null?null:'...'+String(keyPick.key).slice(-4), latency_ms: Date.now()-tStart }); } catch(e){ deps.logger?.error?.('recordUsage messages stream:', e?.message); }
          if (!res.writableEnded) try{ res.end(); } catch {}
          return;
        }
      }
      return fail(res, 503, 'provider_unavailable', "Semua provider untuk '" + model + "' gagal");
    } catch (err) { next(err); } finally { try{ release(); } catch{} }
  });

  /* ------------------------------------------- POST /keys/register (opt-in) */
  r.post('/keys/register', (req, res) => {
    if (!deps.config?.allowSelfRegister) return fail(res, 404, 'not_found', 'Self-register tidak diaktifkan');
    res.status(501).json(errBody('not_implemented', 'not_implemented', 'self-register belum aktif di v1'));
  });

  /* ------------------------------------------- POST /responses — OpenAI Responses API translator */

  r.post('/responses', auth, async (req, res, next) => {
    let release = () => {};
    try {
      const respRaw = req.body ?? {};
      const model = String(respRaw.model ?? '');
      if (!model) return fail(res, 400, 'bad_request', 'field `model` wajib');
      const isStream = respRaw.stream === true;
      if (isStream) return fail(res, 501, 'not_implemented', 'responses stream belum didukung');

      // Translate Responses -> Chat
      let chatBody;
      try { chatBody = responsesToChat(respRaw); } catch (e) { return fail(res, 400, 'bad_request', 'invalid Responses body: ' + e.message); }
      const priv = applyPrivacy(chatBody, req.headers['x-privacy']);
      const body = priv.body ?? chatBody;
      // safetyPolicy INJECTION (Responses path) — capture BEFORE strip
      const _clientModelRawR = String(body.model ?? '');
      const _unscR = resolveSafetyPolicyModel(body.model);
      const _safetyPolicyActiveR = shouldActivate(req, body, req.key?.scope, req.key?.models);
      if (_unscR.active) {
        const _cfgP = deps.config ?? deps.state?.config ?? {};
        const _pool = loadSafetyPolicyPool(resolvesafetyPolicyPoolFile(_cfgP));
        if (!isPoolEligible(_pool, _unscR.model)) {
          return fail(res, 404, 'unknown_model', `Model '${_unscR.model}' tidak ada di safetyPolicy pool`);
        }
        body.model = _unscR.model;
      }
      if (_safetyPolicyActiveR) applySafetyPolicy(body, { systemPrompt: true, directive: true, prefill: (deps.config ?? deps.state?.config)?.safetyPolicyPrefill !== false });

      const config2 = deps.config ?? deps.state?.config ?? {};
      const db2 = deps.db ?? deps.state?.db;
      // Rate limit
      if (config2.globalRpm) {
        const lim = deps.rateLimiter;
        if (lim) { let r = lim.acquire(); if (!r.ok) { await sleep(180); r = lim.acquire(); } if (!r.ok) { return fail(res, 429, 'rate_limited', 'Rate limit terlampaui'); } release = () => lim.release(); }
      }
      // Model state check
      if ((await readModelState(db2)).overlay.get(_unscR.active ? _unscR.model : model)?.enabled === false) {
        return fail(res, 404, 'unknown_model', "Model '" + model + "' sedang dinonaktifkan");
      }
      const catalog = deps.providers?.catalog;
      let entries = resolveEntries(catalog, model);
      if (!entries || !entries.length) entries = catalog?.get?.(model) ?? [];
      if (!entries || !entries.length) { const stripped = stripFreeSuffix(model); if (stripped !== model) entries = catalog?.get?.(stripped) ?? []; }
      if (!entries || !entries.length) return fail(res, 404, 'unknown_model', "Model '" + model + "' tidak dikenal di katalog");

      const byName = new Map(); for (const e of entries) if (!byName.has(e.provider)) byName.set(e.provider, e);
      const chain = pickProviders({ catalog, model: entries[0]?.canonical ?? model, health: deps.health });
      const aliasProviders = [...byName.keys()]; for (const p of aliasProviders) if (!chain.includes(p)) chain.push(p);
      const order = chain.filter(n => byName.has(n));

      const tStart = Date.now();
      const isKeyError = (status, errText) => {
              // 429 = rate limit pada LEVEL PROVIDER, bukan per-key. Jangan di-retry
              // dengan rotasi key — itu hanya membakar seluruh pool key tanpa hasil.
              if ([401,402,403].includes(status)) return true;
        const t2 = String(errText ?? '').toLowerCase();
        return /quota|rate.?limit|unauthorized|invalid.{0,10}(api.?key|token)|insufficient|credit/.test(t2);
      };
      for (let i = 0; i < order.length; i++) {
        const entry = byName.get(order[i]);
        const canonical = deps.providers?.registry?.get?.(entry.provider) ?? deps.providers?.list?.find?.(p=>p.name===entry.provider) ?? entry;
        const attemptedKeys=[];
        const providerDeadline = Date.now() + slowAwareDeadlineMs(config2, entry.provider, model);
        const pick = () => pickProviderKey(canonical, { strategy: canonical.strategy ?? entry.strategy, exclude: attemptedKeys });
        const keyCount = (canonical.api_keys ?? (canonical.api_key ? [canonical.api_key]:[])).length;
        const url = String(canonical.base_url ?? entry.base_url).replace(/\/+$/, '') + '/v1/chat/completions';
        const keyPick = pick();
        if (keyPick.key == null && (canonical.api_keys ?? []).length) continue;
        const headers = keyPick.key ? { authorization: 'Bearer ' + keyPick.key } : {};
        const upstreamModel = entry.upstream_id ?? model;
        const bodyForUpstream = upstreamModel !== body.model ? { ...body, model: upstreamModel } : body;

        if (!rateLimiter.allow(entry.provider)) continue;
        const fetchTimeout2 = Math.min(slowAwareDeadlineMs(config2, entry.provider, model), Math.max(2000, providerDeadline - Date.now()));
        let out = await forwardJson({ url, headers, body: bodyForUpstream, proxyUrl: entry.proxy, timeoutMs: fetchTimeout2 });
        if (!out.ok && isRetryable({ status: out.status, error: out.error, errText: out.json?.error?.message ?? out.error })) { await sleep(backoffMs(0)); out = await forwardJson({ url, headers, body: bodyForUpstream, proxyUrl: entry.proxy, timeoutMs: fetchTimeout2 }); }
        // KEY ROTATION
        if (!out.ok && keyPick.index != null && isKeyError(out.status, out.json?.error?.message ?? out.error)) {
          noteKeyFailure(canonical, keyPick.index, String(out.status ?? 'unknown')); attemptedKeys.push(keyPick.index);
          if (attemptedKeys.length < keyCount) { i--; continue; }
        }
        if (out.ok && out.json) {
          if (keyPick.index != null) noteKeySuccess(canonical, keyPick.index);
          try { deps.health?.observe?.(entry.provider, { ok: true, latency_ms: out.latency_ms ?? Date.now() - tStart }); } catch { /* health opsional */ }
          const tokens = out.usage ? { prompt_tokens:out.usage.prompt_tokens, completion_tokens:out.usage.completion_tokens, total_tokens:out.usage.total_tokens, cached_tokens:out.usage.cached_tokens} : { ...estimateFromChars({ promptChars: JSON.stringify(body.messages??[]).length, completionChars: out.json?.choices?.[0]?.message?.content?.length ?? 0 }), estimated:true };
          const resp = chatToResponses(out.json, model);
          try {
            const entry0 = byName.get(entry.provider) ?? entries[0];
            const p2 = (async () => { try { const r = await db2.prepare('SELECT price_in_usd_per_1m AS pi, price_out_usd_per_1m AS po FROM pricing WHERE provider=? AND model=?').get(entry.provider, model); return r ? {price_in:r.pi,price_out:r.po} : {price_in:entry0?.price_in_usd_per_1m??0, price_out:entry0?.price_out_usd_per_1m??0}; } catch { return {price_in:entry0?.price_in_usd_per_1m??0,price_out:entry0?.price_out_usd_per_1m??0}; } })();
            const rate = (async () => { try { const r = await db2.prepare('SELECT usd_idr FROM rates WHERE id=1').get(); return r?Number(r.usd_idr):16000; } catch { return 16000; } })();
            const [pp, rr] = await Promise.all([p2, rate]);
            const cost = calcCost({ prompt_tokens: tokens.prompt_tokens, completion_tokens: tokens.completion_tokens, price_in: pp.price_in, price_out: pp.price_out, usd_idr: rr });
            await recordUsage(db2, { user_key_id: req.key.id, model, provider: entry.provider, provider_key: keyPick.key==null?null:'...'+String(keyPick.key).slice(-4), ...tokens, total_tokens: tokens.total_tokens, cost_usd: cost.cost_usd, cost_idr: cost.cost_idr, latency_ms: Date.now()-tStart, stream:0, status: tokens.estimated?'estimated':'ok', debit: cost.cost_usd });
          } catch {}
          return res.status(200).json(resp);
        }
        if (keyPick.index != null && !isKeyError(out.status, out.json?.error?.message ?? out.error)) {
          // Non-key error (network/500): skip provider entirely
        }
      }
      return fail(res, 503, 'provider_unavailable', "Semua provider untuk '" + model + "' gagal");
    } catch (err) { next(err); } finally { try{ release(); } catch{} }
  });

  return r;
}

export default v1Router;
