/**
 * src/scheduler.js — AUTO MODEL REFRESH (1 jam) + admin trigger.
 * 
 * startScheduler(deps) → berjalan tiap 3600s:
 *   1. health.runOnce() — probe semua provider
 *   2. aggregateModelStatus({health}) — compile reachability
 *   3. persistModelStatus(db, models) — save ke DB
 * 
 * GET /admin/models/refresh  → manual trigger
 * GET /admin/models/scheduler → status (last refresh, interval)
 */

let timer = null;
let lastRefresh = { at: null, duration_ms: 0, models_alive: 0, models_dead: 0, error: null };
let refreshInterval = parseInt(process.env.MODEL_REFRESH_INTERVAL_S || '3600', 10);

export function getLastRefresh() {
  return { ...lastRefresh };
}

export function getRefreshInterval() {
  return refreshInterval;
}

async function doRefresh(deps) {
  const { health, db } = deps;
  const started = Date.now();
  try {
    // 1. Probe all providers
    if (typeof health.runOnce === 'function') {
      await health.runOnce();
    }

    // 2. Aggregate model status from health cache
    let models = [];
    try {
      const { aggregateModelStatus } = await import('./model-status.js');
      models = aggregateModelStatus({ health });
    } catch {
      // model-status.js mungkin belum ada — build manually
      const gm = health?.getModels?.() ?? [];
      models = gm.map(m => ({
        provider: m.provider,
        model: m.model,
        status: m.status ?? 'unknown',
        latency_ms: m.latency_ms ?? null,
        last_checked: new Date().toISOString(),
        error_msg: m.error ?? null,
      }));
    }

    // 3. Persist
    if (db && models.length) {
      try {
        const { persistModelStatus } = await import('./model-status.js');
        await persistModelStatus(db, models);
      } catch {
        // Best-effort: insert manual
        for (const m of models) {
          try {
            await db.query(
              `INSERT INTO model_reachability (provider, model, status, latency_ms, last_checked, error_msg)
               VALUES ($1,$2,$3,$4,NOW(),$5)
               ON CONFLICT (provider, model) DO UPDATE SET status=$3, latency_ms=$4, last_checked=NOW(), error_msg=$5`,
              [m.provider, m.model, m.status, m.latency_ms, m.error_msg]
            );
          } catch { /* skip individual failures */ }
        }
      }
    }

    const alive = models.filter(m => m.status === 'alive').length;
    const dead = models.filter(m => m.status === 'dead').length;
    const duration = Date.now() - started;

    lastRefresh = { at: new Date().toISOString(), duration_ms: duration, models_alive: alive, models_dead: dead, error: null };
    console.log(`[scheduler] refresh done: ${alive} alive / ${dead} dead / ${models.length} total — ${duration}ms`);
  } catch (err) {
    lastRefresh = { ...lastRefresh, error: err.message };
    console.error(`[scheduler] refresh failed: ${err.message}`);
  }
}

export function startScheduler(deps) {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }

  const intervalMs = refreshInterval * 1000;
  console.log(`[scheduler] starting — interval ${refreshInterval}s`);

  // Run once immediately
  doRefresh(deps).catch(() => {});

  // Schedule recurring
  timer = setInterval(() => doRefresh(deps), intervalMs);
  timer.unref?.();

  return { stop: () => { if (timer) { clearInterval(timer); timer = null; } } };
}

/**
 * Mount scheduler routes on an admin Router.
 * Call from server.js: import { mountSchedulerRoutes } from './scheduler.js'; mountSchedulerRoutes(adminRouter, deps);
 */
export function mountSchedulerRoutes(router, deps) {
  // Manual refresh trigger
  router.post('/models/refresh', async (req, res) => {
    try {
      const started = Date.now();
      await doRefresh(deps);
      res.json({
        ok: true,
        duration_ms: Date.now() - started,
        last_refresh: lastRefresh,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Scheduler status
  router.get('/models/scheduler', (req, res) => {
    res.json({
      ok: true,
      running: timer !== null,
      interval_s: refreshInterval,
      last_refresh: lastRefresh,
    });
  });
}