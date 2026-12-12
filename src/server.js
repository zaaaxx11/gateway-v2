/**
 /** src/server.js — entry gateway (kontrak tests/helpers.js, PLAN §2/§7).
  * createApp(deps) -> express requestListener (TIDAK listen, TIDAK probe saat build).
  * start(opts)     -> boot penuh + listen utk produksi.
  */

 // Auto load .env di CWD saat runtime (untuk pm2/local development)
 try {
   const { existsSync } = await import('node:fs');
   const envPath = '.env';
   if (existsSync(envPath)) {
     const { config } = await import('dotenv');
     config({ path: envPath });
   }
 } catch {}
import express from 'express';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { openDb, migrate } from './db.js';
import { openPgCompat } from './store/pg/compat.js';
import { initPgSchema } from './store/pg/ddl.js';
import { migrateUp } from './migrate.js';
import { loadProviders, seedPricing, buildCatalog } from './providers.js';
import { readModelState, applyModelState, filterCatalogByState } from './model-settings.js';
import { createHealthChecker } from './health.js';
import { aggregateModelStatus, persistModelStatus, loadModelStatus } from './model-status.js';
import { v1Router } from './routes/v1.js';
import { adminRouter } from './routes/admin.js';
import { ipAllowlist } from './admin-session.js';
import { sendAlert } from './alerts.js';
import { accountRouter } from './routes/account.js';
import { errBody } from './auth.js';
import { logger, nowUnix } from './util.js';
import { startScheduler, mountSchedulerRoutes } from './scheduler.js';
import { pruneUsage, backfillCosts } from './stats.js';
import { pruneRequestLog } from './request-log.js';
import { corsMiddleware } from './parity.js';
import { refreshContextCache } from './model-context-fetch.js';
import { reloadAutoContextIndex } from './model-registry.js';
import { refreshRpmLimit } from './routes/v1.js';
import { createGlobalLimiter } from './rate-limit.js';
// Undici per-origin default: 5 connections from the Node built-in fetch.
// With health probes hitting provider-x.ai simultaneously, ALL connections
// to that origin are consumed, blocking every chat request. The npm `undici`
// shares the global dispatcher with Node's built-in fetch, so setting it
// here increases the pool for all fetch() calls, including the health checker.
try {
  const { Agent, setGlobalDispatcher } = await import('undici');
  setGlobalDispatcher(new Agent({ connections: 100 }));
} catch { /* undici npm might be absent — safe fallback */ }

// ── Realtime SSE bus (PLAN models-realtime §1/§2) ─────────────────────────────
// Bus sederhana: subscribe/publish + snapshot cache (buat event awal pas connect).
// publish('model_status') juga persist ke model_reachability (lifetime, gak ilang restart).
function makeEvents(deps) {
  const bus = { subs: new Set() };
  const live = { models: [], providers: [], usage: { recent: [], recent_stats: {} }, pricing: { byModel: {} }, model_list: [] };
  let snap = null;
  const setSnapshot = () => {
    snap = { type: 'snapshot', models: live.models, providers: live.providers, usage: live.usage, pricing: live.pricing, model_list: live.model_list };
  };
  setSnapshot();
  const emit = (type, payload) => {
    for (const fn of bus.subs) { try { fn({ type, ...payload }); } catch { /* subscriber err jangan bunuh lain */ } }
  };
  async function refreshModelStatus() {
    try {
      const models = aggregateModelStatus({ health: deps.health });
      try { await persistModelStatus(deps.db, models); } catch { /* persist best-effort */ }
      // Only emit if model list actually changed (avoid SSE spam on every health probe)
      const prev = JSON.stringify(live.models.map(m => ({ id: m.id, status: m.status, latency_ms: m.latency_ms })));
      const next = JSON.stringify(models.map(m => ({ id: m.id, status: m.status, latency_ms: m.latency_ms })));
      if (prev === next) return; // no change, skip event
      live.models = models;
      setSnapshot();
      emit('model_status', { models });
    } catch { /* best-effort */ }
  }
  let msT = null;
  function scheduleModelStatus() {
    if (msT) return;
    msT = setTimeout(() => { msT = null; refreshModelStatus(); }, 250);
    if (typeof msT?.unref === 'function') msT.unref();
  }
  function publish(type, payload) {
    if (type === 'model_status') live.models = payload?.models ?? live.models;
    else if (type === 'provider_status') live.providers = payload?.providers ?? live.providers;
    else if (type === 'usage') live.usage = { recent: payload?.recent ?? [], recent_stats: payload?.recent_stats ?? {} };
    else if (type === 'pricing') for (const c of payload?.changes ?? []) live.pricing.byModel[`${c.provider}/${c.model}`] = { price_in: c.price_in, price_out: c.price_out };
    else if (type === 'model_list') live.model_list = payload?.models ?? live.model_list;
    setSnapshot();
    emit(type, payload);
  }
  return {
    live,
    subscribe(fn) { bus.subs.add(fn); return () => bus.subs.delete(fn); },
    publish,
    snapshot: () => snap,
    scheduleModelStatus,
    refreshModelStatus,
    get size() { return bus.subs.size; },
  };
}

/** Status per provider (ProviderStatus[]) dari providers + health cache. */
function providerStatus(deps) {
  const list = (deps.providers?.list ?? []).filter((p) => p?.enabled !== false);
  const gm = deps.health?.getModels?.() ?? [];
  const countBy = {};
  for (const e of gm) countBy[e.provider] = (countBy[e.provider] || 0) + 1;
  return list.map((p) => {
    const st = deps.health?.stateFor ? deps.health.stateFor(p.name) : null;
    return {
      name: p.name,
      status: st?.status ?? 'unknown',
      alive: st?.status === 'alive',
      latency_ms: st?.latency_ms ?? null,
      last_error: st?.last_error ?? null,
      model_count: p.models?.length ?? countBy[p.name] ?? 0,
      keys_total: p.api_keys?.length ?? (p.api_key ? 1 : 0),
    };
  });
}

/** Snapshot usage realtime: N baris terakhir + recent_stats. */
async function usageSnapshot(db, n = 500) {
  const rows = (await db
    .prepare('SELECT model, provider, prompt_tokens, completion_tokens, total_tokens, cost_usd, cost_idr, latency_ms, status, created_at FROM usage ORDER BY created_at DESC LIMIT ?')
    .all(n)) || [];
  let ok = 0, fail = 0;
  for (const r of rows) { if (r.status && r.status !== 'ok') fail++; else ok++; }
  const total = rows.length;
  return {
    recent: rows,
    recent_stats: {
      request_count: total,
      success_count: ok,
      fail_count: fail,
      success_rate: total ? Math.round((ok / total) * 10000) / 100 : 0,
      newest_at: rows[0]?.created_at ?? null,
      oldest_at: rows[rows.length - 1]?.created_at ?? null,
    },
  };
}

export function createApp(deps = {}) {
  if (deps.db) migrate(deps.db);
  if (!deps.events) deps.events = makeEvents(deps);
  const app = express();
  app.use(express.json({ limit: '10mb' }));

  // ── Security headers (helmet-lite manual; CSP mengizinkan inline utk SPA) ──
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "connect-src 'self'",
        "frame-ancestors 'none'",
      ].join('; '),
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
    });
    next();
  });

  // Admin UI pakai session cookie (credentials:'include') — express harus
  // menghormai X-Forwarded-* kalau di-deploy di belakang proxy terpercaya.
  if (deps.config?.trustProxy) app.set('trust proxy', deps.config.trustProxy);

  // IP allowlist /admin/* (kosong = nonaktif). Mount SEBELUM router admin
  // supaya IP asing ditolak sebelum auth/session sempat dicapai.
  app.use('/admin', ipAllowlist(deps));

  // Static admin panel (SPA — fallback to index.html for client-side routing)
  const adminDist = '/home/ubuntu/gateway-v2/admin-ui/dist';
  app.use('/', express.static(adminDist));
  // SPA fallback: any non-API, non-file route → index.html
  app.get(/^\/(?!v1\/|admin\/|healthz).*/, (req, res, next) => {
    // Skip if the request looks like a static file
    if (path.extname(req.path)) return next();
    res.sendFile(path.join(adminDist, 'index.html'), (err) => { if (err) next(); });
  });

  app.get('/healthz', (req, res) => {
    res.json({ ok: true, uptime_s: Math.round(process.uptime()), db: 'ok' });
  });

  app.use('/v1/account', accountRouter(deps));
  app.use('/v1', corsMiddleware, v1Router(deps));
  const adminR = adminRouter(deps); mountSchedulerRoutes(adminR, { health: deps.health, db: deps.db }); app.use('/admin', adminR);

  app.use((req, res) => res.status(404).json(errBody('not_found', 'not_found', 'Endpoint tidak dikenal')));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    logger.error('unhandled:', err?.message ?? err);
    if (res.headersSent) return next(err);
    const status = err?.type === 'entity.too.large' ? 413 : err?.statusCode || 500;
    res.status(status).json(errBody('internal_error', 'internal_error', String(err?.message ?? 'internal error')));
  });
  return app;
}

/** probe default: GET {base}/v1/models + POST chat liveness (PLAN §5).
 *  Stage 1: GET /v1/models — cek auth + katalog (cepat, murah).
 *  Stage 2: POST /v1/chat/completions — cek chat liveness (max_tokens=1).
 *  Stage 2 gagal → provider dianggap DEAD (meski /v1/models sukses),
 *  karena provider yang cuma bisa list model tapi gak bisa chat = useless. */
async function defaultProbe(provider, { signal, timeoutMs } = {}) {
  const base = String(provider.base_url).replace(/\/+$/, '');
  const headers = { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' };
  if (provider.api_key) headers.authorization = `Bearer ${provider.api_key}`;

  const t0 = Date.now();

  // Stage 1: GET /v1/models (fast auth + catalog check)
  try {
    const r1 = await fetch(`${base}/v1/models`, { headers, signal: signal ?? AbortSignal.timeout(timeoutMs ?? 5000) });
    if (!r1.ok) return { ok: false, error: `http_${r1.status}`, latency_ms: Date.now() - t0 };
  } catch (err) {
    return { ok: false, error: err?.name === 'TimeoutError' ? 'timeout' : 'unreachable', latency_ms: Date.now() - t0 };
  }

  // Stage 2: POST /v1/chat/completions (chat liveness)
  // Pick the shortest model name from the provider's own catalog to minimize tokens
  const probeModel = (provider.models ?? []).sort((a, b) => (a.id?.length || 99) - (b.id?.length || 99))[0]?.id || 'gpt-3.5-turbo';
  try {
    const chatSignal = signal ?? AbortSignal.timeout(Math.min(timeoutMs ?? 15000, 15000));
    const r2 = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: probeModel, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 }),
      signal: chatSignal,
    });
    const latency_ms = Date.now() - t0;
    if (!r2.ok) return { ok: false, error: `chat_http_${r2.status}`, latency_ms };
    return { ok: true, models: (provider.models ?? []).map(m => m.id).filter(Boolean), latency_ms };
  } catch (err) {
    return { ok: false, error: err?.name === 'TimeoutError' ? 'chat_timeout' : 'chat_unreachable', latency_ms: Date.now() - t0 };
  }
}

export async function start(opts = {}) {
  console.log('[start] begin');
  const config = opts.config ?? loadConfig(opts.env ?? process.env);
  console.log('[start] config loaded, db_url:', config.database_url?.substring(0, 60));
  let db;
  if (opts.db) {
    db = opts.db;
  } else if (config.dbBackend === 'postgres' && config.databaseUrl) {
    db = await openPgCompat({ connectionString: config.databaseUrl, searchPath: config.pgSearchPath });
    await initPgSchema(db._pool, config.pgSearchPath);
    // Versioned migrations (database/migrations/gateway/*.sql) — best-effort:
    // log warn, TIDAK throw, supaya boot gateway tetap jalan walau migrasi gagal.
    // Recovery manual: `node src/migrate.js status` lalu `node src/migrate.js up`.
    try {
      const mig = await migrateUp(db, {
        log: (m) => logger.info(m),
      });
      if (mig.applied.length > 0) console.log(`[start] migrations applied: ${mig.applied.join(', ')}`);
    } catch (err) { logger.warn('migrateUp (best-effort):', err?.message ?? err); }
  } else {
    db = openDb(config.dbPath);
  }
  const providers =
    opts.providers ?? (await loadProviders({ file: config.providersFile, env: opts.env ?? process.env }));
  try {
    await seedPricing(db, providers);
  } catch (err) {
    logger.warn('seedPricing:', err.message);
  }
  // Realtime: bus SBELEUM health (biar onChange ngehimpun event + persist reachability).
  const deps = { db, config, providers, health: null };
  deps.rateLimiter = createGlobalLimiter({ rpm: config.globalRpm, maxConcurrency: config.maxConcurrency });
  deps.events = makeEvents(deps);
  const health =
    opts.health ??
    createHealthChecker({
      providers,
      probeFn: defaultProbe,
      timeoutMs: config.healthTimeoutMs,
      intervalMs: config.healthIntervalMs,
      circuitFailures: config.circuitFailures,
      onChange: () => deps.events.scheduleModelStatus(),
      // Circuit breaker provider BUKA (gagal beruntun) -> alert (best-effort,
      // dedupe 5 menit per event). sendAlert TIDAK mengganggu request.
      onCircuitOpen: (name, detail) => {
        void sendAlert('provider_circuit_open', { provider: name, ...detail }, { alertWebhookUrl: config.alertWebhookUrl, deps: { logger } });
      },
    });
  deps.health = health;
  // Apply model state: model OFF harus tetap hilang walau restart (FRAMEWORK v2 §4).
  try {
    const modelState = await readModelState(db);
    if (modelState.overlay.size > 0) {
      const filteredList = applyModelState(providers.list, modelState.overlay);
      const filteredCatalog = buildCatalog(filteredList);
      deps.providers = {
        ...providers,
        list: filteredList,
        registry: new Map(filteredList.filter((p) => p.enabled !== false).map((p) => [p.name, p])),
        catalog: filterCatalogByState(filteredCatalog, modelState.overlay),
      };
      try { deps.health?.sync?.(deps.providers); } catch { /* health opsional */ }
    }
  } catch { /* model_settings_state mungkin belum ada di DB baru */ }

  // ── Auto-generate model aliases from provider catalog ─────────────────────────
  try {
    const { autoGenerateAliases } = await import('./model-registry.js');
    const result = autoGenerateAliases(deps.providers.catalog);
    if (result.added) logger.info(`auto-aliases: ${result.added} new mapping(s) dari ${result.total} model katalog`);
  } catch (err) { logger.warn('auto-aliases gagal (diabaikan):', err?.message ?? err); }

  const app = createApp(deps);
  // ── Hot-reloadable SSE body timeout ────────────────────────────────────────
  // Default 600s (10 menit) — aman untuk tool call streaming panjang dari provider-x/NVIDIA
  try {
    const { setBodyTimeout } = await import('./proxy.js');
    setBodyTimeout(config.sseBodyTimeoutMs ?? 600_000);
    // Register into deps so admin API can hot-reload
    deps.setBodyTimeout = setBodyTimeout;
    deps.getBodyTimeoutMs = () => config.sseBodyTimeoutMs;
  } catch { /* proxy.js mungkin belum ada saat test */ }
  const server = createServer(app);
  await new Promise((resolve) => server.listen(opts.port ?? config.port, config.host ?? '0.0.0.0', resolve));
  // Graceful shutdown — drain connections, close server, cleanup
  const shutdown = async (signal) => {
    logger.warn(`gateway received ${signal}, shutting down gracefully...`);
    try { clearInterval(tCtx); clearInterval(tPrune); } catch {}
    try { await deps.health?.close?.(); } catch {}
    try { await db?.close?.(); } catch {}
    server.close(() => { logger.info('gateway closed'); process.exit(0); });
    setTimeout(() => { logger.error('forced exit after 15s'); process.exit(1); }, 15_000);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // Safety net: log + swallow unhandled rejections (F2/F3 root cause).
  // Prevents transient DB/upstream errors from killing the gateway process.
  process.on('unhandledRejection', (reason, promise) => {
    logger.error('unhandledRejection:', reason?.message ?? reason);
  });
  process.on('uncaughtException', (err) => {
    logger.error('uncaughtException:', err?.message ?? err);
  });
  // LIFETIME: restore reachability terakhir dari model_reachability sebelum probe pertama.
  try {
    const rows = await loadModelStatus(db);
    deps.events.live.models = rows.map((r) => {
      let prov = []; try { prov = JSON.parse(r.providers_serving || '[]'); } catch { prov = []; }
      return { id: r.model, status: r.status, alive: r.status === 'alive', reachable: r.status === 'alive', latency_ms: r.latency_ms, last_error: r.last_error, providers: prov };
    });
    deps.events.snapshot();
  } catch { /* tabel belum ada di DB lama → fallback ke probe */ }
  // ── Health: ON-DEMAND ONLY (no background probing) ─────────────────────────
  // Dulu: health.start() + startScheduler() → probe tiap 45s ke SEMUA provider
  // (2 request/provider) walau provider sudah dead → ~160 req/jam ke tiap upstream
  // (provider-x ~3.900/hari) = spam di dashboard provider.
  // Sekarang: status provider HANYA berubah dari traffic user nyata (v1.js memanggil
  // deps.health.observe() per hasil upstream). Tanpa request user = tanpa probe.
  // startScheduler TIDAK dijalankan (doRefresh-nya memanggil health.runOnce = probe).
  // Trigger manual tetap tersedia: POST /admin/models/refresh.

  // ── Model sync: SELALU sync model saja (tanpa health probe) ────────────────
  // Tarik GET /v1/models per provider tiap model_sync_interval_s (default 900s).
  // 1 request/provider/siklus — bukan spam. Hanya daftar model yang diubah.
  try {
    const { startModelSync } = await import('./model-sync.js');
    deps.modelSync = startModelSync(deps);
  } catch { /* model-sync opsional */ }

  // ── Context window auto-fetch ────────────────────────────────────────────────
  // Tarik /v1/models tiap provider (banyak dari mereka mengiklankan context window), simpan ke
  // data/model-context-cache.json, lalu GET /v1/models kita meneruskannya ke client. User tidak
  // perlu pin context_length di config masing-masing. Best-effort: provider yang tidak
  // mengiklankan/menolak probe tidak mengurangi apa pun — model itu tetap "tidak dikirim".
  const ctxTtlMs = Number(config.contextRefreshMs ?? 6 * 3600_000);
  const runContextRefresh = async (force) => {
    try {
      const r = await refreshContextCache(deps.providers?.list ?? providers.list, { ttlMs: ctxTtlMs, force: !!force });
      if (r.refreshed) {
        reloadAutoContextIndex();
        logger.info(`context auto-fetch: ${Object.keys(r.providers ?? {}).length} provider diperiksa, ${r.totalModels ?? 0} model punya context`);
      }
    } catch (err) { logger.warn('context auto-fetch gagal (diabaikan):', err?.message ?? err); }
  };
  runContextRefresh(false).catch(() => {});
  const tCtx = setInterval(() => { runContextRefresh(false).catch(() => {}); }, ctxTtlMs);
  if (typeof tCtx.unref === 'function') tCtx.unref();
  // SSE hanya push model_status via health.onChange (event-driven, bukan periodic).
  // Usage dan provider_status tidak di-push otomatis — client polling sendiri via REST.
  // Retensi logs (maks 5000) + auto-merge cost tiap 120s.
  const tPrune = setInterval(async () => {
    try { await pruneUsage(db, { maxRows: 5000 }); } catch { /* best-effort */ }
    try { await backfillCosts(db); } catch { /* best-effort */ }
    try { await pruneRequestLog(db, { maxAgeH: 26 }); } catch { /* best-effort */ }
    try { await refreshRpmLimit(db); } catch { /* best-effort */ }
  }, 120_000);
  if (typeof tPrune.unref === 'function') tPrune.unref();
  try { await pruneUsage(db, { maxRows: 5000 }); } catch { /* best-effort */ }
  try { await pruneRequestLog(db, { maxAgeH: 26 }); } catch { /* best-effort */ }
  // Initial snapshot: model + provider status saja, usage kosong (client poll sendiri)
  try { deps.events.publish('provider_status', { providers: providerStatus(deps) }); } catch { /* best-effort */ }
  const port = server.address().port;
  logger.info(`gateway v2 up on :${port} (providers=${(providers.list ?? []).length})`);
  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => {
      health.stop();
      clearInterval(tPrune);
      clearInterval(tCtx);
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

// ── Global error handlers (jangan biarin crash dari unhandled rejections) ──────
const __crashProof = (label) => (reason) => {
  try { logger.error('global:' + label, reason?.message ?? reason?.stack ?? String(reason)); } catch {}
};
process.on('unhandledRejection', __crashProof('unhandledRejection'));
process.on('uncaughtException', (err) => {
  if (err?.message?.includes('listen EADDRINUSE')) { logger.error('fatal: port already in use'); process.exit(1); }
  try { logger.error('global:uncaughtException', err?.message ?? String(err)); } catch {}
});


// CLI: `node src/server.js` start produksi; test import createApp tanpa efek samping.
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  start().catch((err) => {
    logger.error('fatal:', err.message);
    process.exit(1);
  });
}
