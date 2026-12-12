/**
 * src/routes/admin-providers.js — Provider CRUD + key management + model scan + latency.
 * Mount on admin router: import { mountProviderRoutes } from './admin-providers.js';
 * Usage: mountProviderRoutes(router, deps) — adds routes to existing Express Router.
 */

import {
  loadProviders, reload, buildCatalog, writeProvidersFile,
  validateProviderUrl, canonicalProviderName,
} from '../providers.js';
import { errBody } from '../auth.js';

function fail(res, status, code, message) {
  return res.status(status).json(errBody(code, code, message));
}

/** Load latest providers.json (fresh read, no cache) */
async function loadFresh(deps) {
  const config = deps.config ?? deps.state?.config ?? {};
  const file = config.providersFile || config.providers_file;
  if (file) return await loadProviders({ file, env: config });
  return await loadProviders({ env: config });
}

/** Save + reload */
async function saveAndReload(providers, deps) {
  const config = deps.config ?? deps.state?.config ?? {};
  const pf = config.providersFile || config.providers_file;
  if (pf) writeProvidersFile(pf, providers.list); else throw new Error('No providers file configured');
  // Reload runtime
  if (deps.providers?.reload) {
    await deps.providers.reload();
  }
  // Force health re-probe
  if (deps.health?.runOnce) {
    deps.health.runOnce().catch(() => {});
  }
}

export function mountProviderRoutes(router, deps) {

  // ── PROVIDER CRUD ──────────────────────────────────────────────

  /** (Moved to admin.js — use GET /admin/providers from original route) */
  router.get('/providers-list-legacy', async (req, res, next) => {
    try {
      const { list } = await loadFresh(deps);
      const health = deps.health;
      const enriched = list.map(p => {
        const h = health?.stateFor?.(p.name) ?? {};
        return {
          name: p.name,
          enabled: p.enabled !== false,
          base_url: p.base_url,
          priority: p.priority ?? 50,
          strategy: p.strategy ?? 'round_robin',
          model_count: (p.models ?? []).length,
          key_count: (p.api_keys ?? (p.api_key ? [p.api_key] : [])).length,
          status: h.status ?? 'unknown',
          latency_ms: h.latency_ms ?? null,
          last_check: h.last_check_at ?? null,
          fails: h.fails ?? 0,
        };
      });
      res.json({ ok: true, providers: enriched });
    } catch (err) { next(err); }
  });

  /** (Moved to admin.js) */
  router.post('/providers-add-legacy', async (req, res, next) => {
    try {
      const { name, base_url, api_keys = [], models = [], priority = 50, enabled = true, strategy = 'round_robin' } = req.body ?? {};
      if (!name || !base_url) return fail(res, 400, 'missing_fields', 'name and base_url required');

      // Validate URL
      try {
        const allowPrivate = deps.config?.ALLOW_PRIVATE_UPSTREAMS === 'true';
        validateProviderUrl(base_url, { allowPrivate });
      } catch (e) {
        return fail(res, 400, 'invalid_url', e.message);
      }

      const providers = await loadFresh(deps);
      const canon = canonicalProviderName(name);

      // Check duplicate
      if (providers.registry.has(canon)) {
        return fail(res, 409, 'duplicate', `Provider '${canon}' already exists`);
      }

      // Normalize models
      const normalizedModels = models.map(m => ({
        id: m.id ?? m.model ?? String(m),
        price_in: m.price_in ?? m.price_in_usd_per_1m ?? 0,
        price_out: m.price_out ?? m.price_out_usd_per_1m ?? 0,
      }));

      const newP = {
        name: canon,
        base_url: base_url.replace(/\/+$/, ''),
        api_keys: Array.isArray(api_keys) ? api_keys : (api_keys ? [String(api_keys)] : []),
        priority: Number(priority) || 50,
        enabled: enabled !== false,
        strategy: strategy ?? 'round_robin',
        models: normalizedModels,
      };

      providers.list.push(newP);
      providers.registry.set(canon, newP);
      await saveAndReload(providers, deps);

      res.json({ ok: true, provider: newP });
    } catch (err) { next(err); }
  });

  /** (Moved to admin.js) */
  router.put('/providers-update-legacy/:name', async (req, res, next) => {
    try {
      const { name } = req.params;
      const { base_url, priority, enabled, strategy } = req.body ?? {};
      const providers = await loadFresh(deps);
      const canon = canonicalProviderName(name);

      if (!providers.registry.has(canon)) {
        return fail(res, 404, 'not_found', `Provider '${canon}' not found`);
      }

      const p = providers.registry.get(canon);
      if (base_url !== undefined) {
        try {
          validateProviderUrl(base_url, { allowPrivate: deps.config?.ALLOW_PRIVATE_UPSTREAMS === 'true' });
          p.base_url = base_url.replace(/\/+$/, '');
        } catch (e) {
          return fail(res, 400, 'invalid_url', e.message);
        }
      }
      if (priority !== undefined) p.priority = Number(priority) || 50;
      if (enabled !== undefined) p.enabled = enabled !== false;
      if (strategy !== undefined) p.strategy = strategy;

      await saveAndReload(providers, deps);
      res.json({ ok: true, provider: p });
    } catch (err) { next(err); }
  });

  /** (Moved to admin.js) */
  router.delete('/providers-delete-legacy/:name', async (req, res, next) => {
    try {
      const { name } = req.params;
      const providers = await loadFresh(deps);
      const canon = canonicalProviderName(name);

      if (!providers.registry.has(canon)) {
        return fail(res, 404, 'not_found', `Provider '${canon}' not found`);
      }

      providers.list = providers.list.filter(p => p.name !== canon);
      providers.registry.delete(canon);
      await saveAndReload(providers, deps);
      res.json({ ok: true, deleted: canon });
    } catch (err) { next(err); }
  });

  // ── KEY MANAGEMENT ─────────────────────────────────────────────

  /** Add API key to provider */
  router.post('/providers/:name/keys', async (req, res, next) => {
    try {
      const { name } = req.params;
      const { key } = req.body ?? {};
      if (!key) return fail(res, 400, 'missing_key', 'api key required');

      const providers = await loadFresh(deps);
      const canon = canonicalProviderName(name);
      if (!providers.registry.has(canon)) {
        return fail(res, 404, 'not_found', `Provider '${canon}' not found`);
      }

      const p = providers.registry.get(canon);
      if (!Array.isArray(p.api_keys)) p.api_keys = [];
      p.api_keys.push(String(key));

      await saveAndReload(providers, deps);
      res.json({ ok: true, provider: canon, key_count: p.api_keys.length });
    } catch (err) { next(err); }
  });

  /** Remove API key at index */
  router.delete('/providers/:name/keys/:index', async (req, res, next) => {
    try {
      const { name, index } = req.params;
      const idx = parseInt(index, 10);
      if (isNaN(idx) || idx < 0) return fail(res, 400, 'invalid_index', 'Index must be >= 0');

      const providers = await loadFresh(deps);
      const canon = canonicalProviderName(name);
      if (!providers.registry.has(canon)) {
        return fail(res, 404, 'not_found', `Provider '${canon}' not found`);
      }

      const p = providers.registry.get(canon);
      if (!Array.isArray(p.api_keys) || idx >= p.api_keys.length) {
        return fail(res, 404, 'key_not_found', `Key index ${idx} out of range`);
      }

      p.api_keys.splice(idx, 1);
      await saveAndReload(providers, deps);
      res.json({ ok: true, provider: canon, key_count: p.api_keys.length });
    } catch (err) { next(err); }
  });

  // ── MODEL SCAN (DISCOVER) ──────────────────────────────────────

  /** Scan upstream for models */
  router.post('/providers/:name/scan', async (req, res, next) => {
    try {
      const { name } = req.params;
      const providers = await loadFresh(deps);
      const canon = canonicalProviderName(name);
      if (!providers.registry.has(canon)) {
        return fail(res, 404, 'not_found', `Provider '${canon}' not found`);
      }

      const p = providers.registry.get(canon);
      const keys = Array.isArray(p.api_keys) ? p.api_keys : (p.api_key ? [p.api_key] : []);
      if (!keys.length) return fail(res, 400, 'no_keys', 'Provider has no API keys');

      const baseUrl = p.base_url.replace(/\/+$/, '');
      let discovered = [];
      let error = null;

      // Try each key until success
      for (const key of keys) {
        try {
          const resp = await fetch(`${baseUrl}/v1/models`, {
            headers: { Authorization: `Bearer ${key}`, 'User-Agent': 'CustomIn-Gateway/2.0' },
            signal: AbortSignal.timeout(15000),
          });
          if (!resp.ok) {
            error = `HTTP ${resp.status}: ${await resp.text().catch(() => '')}`.slice(0, 200);
            continue;
          }
          const data = await resp.json();
          discovered = (data.data ?? []).map(m => ({
            id: m.id,
            owned_by: m.owned_by ?? canon,
            price_in: m.pricing?.prompt ?? m.price_in_usd_per_1m ?? 0,
            price_out: m.pricing?.completion ?? m.price_out_usd_per_1m ?? 0,
          }));
          error = null;
          break; // success — stop trying keys
        } catch (e) {
          error = e.message.slice(0, 200);
        }
      }

      if (error && !discovered.length) {
        return fail(res, 502, 'scan_failed', error);
      }

      // Merge discovered models
      const existing = new Map(p.models.map(m => [m.id, m]));
      for (const m of discovered) {
        if (!existing.has(m.id)) {
          p.models.push({
            id: m.id,
            price_in: m.price_in,
            price_out: m.price_out,
          });
          existing.set(m.id, m);
        }
      }

      await saveAndReload(providers, deps);
      res.json({
        ok: true,
        provider: canon,
        discovered: discovered.length,
        total_models: p.models.length,
        models: discovered.map(m => m.id),
      });
    } catch (err) { next(err); }
  });

  // ── LATENCY / HEALTH ───────────────────────────────────────────

  /** Provider latency */
  router.get('/health/latency', (req, res) => {
    try {
      const health = deps.health;
      const providers = deps.providers?.list ?? [];
      const data = providers.map(p => {
        const h = health?.stateFor?.(p.name) ?? {};
        return {
          provider: p.name,
          status: h.status ?? 'unknown',
          latency_ms: h.latency_ms ?? null,
          last_check_at: h.last_check_at ?? null,
          fails: h.fails ?? 0,
          last_error: h.last_error ?? null,
        };
      });
      res.json({ ok: true, data });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  /** Provider list with health */
  router.get('/health/providers', async (req, res, next) => {
    try {
      const providers = await loadFresh(deps);
      const health = deps.health;
      const data = providers.list.map(p => {
        const h = health?.stateFor?.(p.name) ?? {};
        return {
          name: p.name,
          enabled: p.enabled !== false,
          base_url: p.base_url,
          model_count: (p.models ?? []).length,
          key_count: (p.api_keys ?? (p.api_key ? [p.api_key] : [])).length,
          status: h.status ?? 'unknown',
          latency_ms: h.latency_ms ?? null,
          // Health sub-tab (dashboard): error terakhir + kapan terakhir dicek.
          // null = belum pernah ada traffic (health on-demand, TANPA probe latar).
          last_error: h.last_error ?? null,
          last_check_at: h.last_check_at ?? null,
          fails: h.fails ?? 0,
        };
      });
      res.json({ ok: true, providers: data });
    } catch (err) { next(err); }
  });

  /** Model status from reachability cache */
  router.get('/models/status', (req, res) => {
    try {
      const health = deps.health;
      const models = health?.getModels?.() ?? [];
      const search = String(req.query.search ?? '').toLowerCase();
      const filtered = search
        ? models.filter(m => m.model?.toLowerCase().includes(search) || m.provider?.toLowerCase().includes(search))
        : models;
      res.json({
        ok: true,
        total: filtered.length,
        alive: filtered.filter(m => m.status === 'alive').length,
        models: filtered.slice(0, 200).map(m => ({
          provider: m.provider,
          model: m.model,
          status: m.status ?? 'unknown',
          latency_ms: m.latency_ms ?? null,
          last_checked: m.last_checked ?? m.last_check_at,
          error_msg: m.error ?? m.error_msg,
        })),
      });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });
}