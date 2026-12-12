/**
 * src/routes/admin.js — admin API (PLAN §4, T6; tests/admin.test.js = hukum).
 * Semua di belakang requireAdmin (x-admin-key, timingSafeEqual, 403). deps dibaca FRESH
 * tiap request (reload mengganti deps.providers tanpa restart).
 */
import { Router } from 'express';
import { copyFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { requireAdmin, errBody } from '../auth.js';
import { verifyAdminSession, sessionEndpoints } from '../admin-session.js';
import { createKey, bulkCreate, generateKey, hashKey, previewOf, keyHealth, keyPreview, encryptKey, decryptKey, pickProviderKey, noteKeyFailure, noteKeySuccess } from '../keys.js';
import { getAdminUsage, getUsageMe } from '../usage.js';
import { forwardJson, forwardSse, forwardSseCollect } from '../proxy.js';
import { shouldActivate, applySafetyPolicy, isRefusal, buildRetryBody, buildRetryBody2, buildRetryFramed, buildRetryCompact, resolveSafetyPolicyModel, mergeSystemIntoUser } from '../safetyPolicy.js';
import { safetyPolicySystemPrompt } from '../safetyPolicy.js';
import { expectedPromptTokens, verifyInjection, buildInjectionHeaders } from '../injection-verify.js';
import { normalizeRequestBody, decorateResponse } from '../parity.js';
import { pickProviders } from '../router.js';
import { isRetryable, backoffMs, sleep } from '../retry.js';
import { slowAwareDeadlineMs } from './v1.js';
import { loadProviders, seedPricing, reload as reloadProviders, validateProviderUrl, buildCatalog, writeProvidersFile, canonicalProviderName } from '../providers.js';
import { isProviderKeyStored } from '../provider-vault.js';
import { transaction } from '../db.js';
import { readModelState, writeModelState, applyModelState, filterCatalogByState } from '../model-settings.js';
import { reloadAliases, resolveEntries, stripFreeSuffix } from '../model-registry.js';
import { reloadGroups } from '../model-registry.js';
import {
  resolveAliasesFile, resolveGroupsFile,
  loadAliasDoc, loadGroupDoc, writeAliasDoc, writeGroupDoc,
  buildUnified, buildRaw, applyAliasChanges, buildDisplayModels,
  matchesSearch, applySearchToUnified, applySearchToRaw,
} from '../model-registry.js';
import { auditFrom, listAudit } from '../audit.js';
import { getModelUsageWindows } from '../stats.js';
import { mountProviderRoutes } from './admin-providers.js';
import { getStatsSummary, getProviderRanking, pruneUsage, syncOpenRouterPrices, backfillCosts } from '../stats.js';
import { parseKeyScope, findGroup, scopeGroupName } from '../model-registry.js';
import {
  isValidKind,
  defaultScopeForKind,
  createPlatformKey,
  rotatePlatformKey,
  platformKeyMetadata,
  PLATFORM_KIND,
} from '../platform.js';
import { loadSafetyPolicyPool, writesafetyPolicyPool, resolvesafetyPolicyPoolFile, isPoolEligible } from '../safetyPolicyPool.js';
import { loadTiers, writeTiers, DEFAULT_TIERS_FILE } from '../ladder-transform.js';
import { tierEventsByModels, ratesFor } from '../tier-events.js';

function fail(res, status, code, message) {
  return res.status(status).json(errBody(code, code, message));
}

/* ── KEY VAULT helper ────────────────────────────────────────────────────────
 * storeKeyCipher(db, config, id, raw): enkripsi raw key -> api_keys.key_cipher.
 *   - config.keyVaultSecret kosong -> cipher null + warn SEKALI per proses
 *     (create/rotate TETAP jalan; reveal akan menolak key tanpa cipher).
 *   - encrypt/UPDATE gagal -> warn, TIDAK gagalkan request (key sudah keluar
 *     sekali di respons; gagal simpan cipher hanya mematikan reveal untuk
 *     key itu, bukan membatalkan pembuatan key).
 * Dekripsi TIDAK lewat sini — hanya endpoint reveal (ber-audit).
 */
let vaultWarned = false;

async function storeKeyCipher(db, config, id, raw) {
  const secret = config?.keyVaultSecret;
  if (!secret) {
    if (!vaultWarned) {
      vaultWarned = true;
      console.warn('[keys-vault] KEY_VAULT_SECRET kosong — key_cipher tidak disimpan; key baru tidak bisa di-reveal (rotate setelah secret di-set memulihkan)');
    }
    return null;
  }
  if (raw == null || id == null) return null;
  let cipher = null;
  try {
    cipher = encryptKey(raw, secret);
  } catch (err) {
    console.warn(`[keys-vault] encrypt gagal utk key id=${id}: ${err?.message ?? err}`);
    return null;
  }
  try {
    await db.prepare('UPDATE api_keys SET key_cipher = ? WHERE id = ?').run(cipher, id);
    return cipher;
  } catch (err) {
    // Kolom key_cipher belum ada (migrasi belum diterapkan) — jangan gagalkan create.
    console.warn(`[keys-vault] gagal simpan key_cipher id=${id} (kolom ada?): ${err?.message ?? err}`);
    return null;
  }
}

export function adminRouter(deps = {}) {
  const r = Router();

  // ── Session (publik: dipanggil SEBELUM punya cookie) ──────────────────────
  // POST {key} -> Set-Cookie gw_admin_session (HttpOnly, SameSite=Strict, 12h);
  // DELETE -> clear. IP allowlist + rate-limit login di src/admin-session.js.
  const session = sessionEndpoints(deps);
  r.post('/session', session.login);
  r.delete('/session', session.logout);

  // Auth: cookie gw_admin_session ATAU header x-admin-key (compat sementara).
  r.use(verifyAdminSession(deps));

  // ── Realtime SSE (PLAN models-realtime §1) — event stream (snapshot + delta + ping) ──
  r.get('/events', (req, res) => {
    const ev = deps.events;
    if (!ev) return res.status(503).json(errBody('unavailable', 'unavailable', 'event bus unavailable'));
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });
    res.write(`event: snapshot\ndata: ${JSON.stringify(ev.snapshot())}\n\n`);
    const unsub = ev.subscribe((frame) => {
      try { res.write(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`); } catch { /* client already gone */ }
    });
    const ping = setInterval(() => {
      try { res.write(`event: ping\ndata: ${JSON.stringify({ ts: Math.floor(Date.now() / 1000) })}\n\n`); } catch { /* noop */ }
    }, 15000);
    if (typeof ping.unref === 'function') ping.unref();
    req.on('close', () => { clearInterval(ping); unsub(); });
  });

  // ── Reachability per model (persist, lifetime) ──
  r.get('/models/reachability', async (req, res) => {
    const models = deps.events ? deps.events.snapshot().models : [];
    res.json({ models, source: 'cache' });
  });

  // ── Pricing per model (persist ke tabel pricing) ──
  r.get('/models/pricing', async (req, res) => {
    try {
      const rows = (await deps.db.prepare('SELECT provider, model, price_in_usd_per_1m AS price_in, price_out_usd_per_1m AS price_out FROM pricing').all()) || [];
      // Filter to only active providers
      const activeProviders = new Set((providerState().list ?? []).filter(p => p.enabled !== false).map(p => p.name));
      const byModel = {};
      for (const rr of rows) {
        if (!activeProviders.has(rr.provider)) continue; // skip deleted/inactive providers
        byModel[`${rr.provider}/${rr.model}`] = { price_in: rr.price_in, price_out: rr.price_out };
      }
      res.json({ byModel });
    } catch (e) { res.status(500).json(errBody('internal_error', 'internal_error', e?.message ?? 'gagal baca pricing')); }
  });

  r.put('/models/pricing', async (req, res) => {
    const { models } = req.body ?? {};
    if (!Array.isArray(models)) return fail(res, 400, 'bad_request', 'body.models harus array');
    const now = Math.floor(Date.now() / 1000);
    const changes = [];
    for (const m of models) {
      const provider = String(m?.provider ?? '').trim();
      const model = String(m?.model ?? '').trim();
      const pin = Number(m?.price_in), pout = Number(m?.price_out);
      if (!provider || !model || !Number.isFinite(pin) || pin < 0 || !Number.isFinite(pout) || pout < 0) continue;
      await deps.db
        .prepare('INSERT INTO pricing(provider, model, price_in_usd_per_1m, price_out_usd_per_1m, updated_at) VALUES (?,?,?,?,?) ' +
                 'ON CONFLICT(provider, model) DO UPDATE SET price_in_usd_per_1m=excluded.price_in_usd_per_1m, price_out_usd_per_1m=excluded.price_out_usd_per_1m, updated_at=excluded.updated_at')
        .run(provider, model, pin, pout, now);
      changes.push({ provider, model, price_in: pin, price_out: pout });
    }
    deps.events?.publish('pricing', { changes });
    res.json({ ok: true, changes, count: changes.length });
  });

  r.get('/settings/models', async (req, res) => {
    const { db, providers } = deps;
    // FRAMEWORK v2 §4: baca status dari PENYIMPANAN (bukan hardcode enabled:true) supaya
    // model yang di-OFF terbaca kembali & round-trip GET<->PUT benar. Model di luar overlay = ON.
    const state = await readModelState(db);
    const overlay = state.overlay;
    const catalog = providers?.catalog ?? new Map();
    const models = [];
    const seen = new Set();
    for (const [id, entries] of catalog) {
      const first = entries[0] ?? {};
      const st = overlay.get(id);
      seen.add(id);
      models.push({
        id,
        enabled: st ? st.enabled !== false : true, // eksplisit true/false, BUKAN undefined
        providers: st?.providers?.length ? st.providers : entries.map((e) => e.provider),
        price_in: first.price_in_usd_per_1m ?? st?.price_in ?? 0,
        price_out: first.price_out_usd_per_1m ?? st?.price_out ?? 0,
        max_context: null,
        capabilities: { stream: true },
      });
    }
    // Model OFF yang providernya hilang dari katalog tetap dilaporkan (agar status tidak hilang).
    for (const [id, st] of overlay) {
      if (seen.has(id)) continue;
      models.push({ id, enabled: st.enabled !== false, providers: st.providers ?? [], price_in: st.price_in ?? 0, price_out: st.price_out ?? 0, max_context: null, capabilities: { stream: true } });
    }
    res.json({ version: state.version, source: state.source, models });
  });

  r.put('/settings/models', async (req, res) => {
    const body = req.body ?? {};
    if (!Array.isArray(body.models) || !Number.isInteger(Number(body.expected_version))) return fail(res, 400, 'bad_request', 'settings tidak valid');
    const { db } = deps;
    const providers = deps.providers?.list ? deps.providers : await loadProviders({ file: deps.config?.providersFile, env: {} });
    const byName = new Map((providers?.list ?? []).map((p) => [p.name, p]));
    const nextCatalog = new Map();
    const enabled = [];
    const disabled = [];
    try {
      for (const model of body.models) {
        if (!model || typeof model.id !== 'string' || !model.id || nextCatalog.has(model.id) || !Array.isArray(model.providers) || !model.providers.length) throw new Error('model settings malformed');
        const pin = Number(model.price_in), pout = Number(model.price_out);
        if (!Number.isFinite(pin) || pin < 0 || !Number.isFinite(pout) || pout < 0) throw new Error('model pricing malformed');
        if (model.enabled === false) { disabled.push(model.id); continue; } // OFF ikut tersimpan (overlay) tapi keluar dari katalog
        const entries = model.providers.map((name) => {
          const p = byName.get(name);
          if (!p || p.enabled === false) throw new Error('model provider unavailable');
          validateProviderUrl(p.base_url, { allowPrivate: process.env.NODE_ENV !== 'production' });
          return { provider: name, priority: p.priority ?? 50, base_url: p.base_url, api_key: p.api_key ?? '', price_in_usd_per_1m: pin, price_out_usd_per_1m: pout };
        });
        enabled.push(model.id);
        nextCatalog.set(model.id, entries);
      }
      // Satu transaksi: simpan overlay ON/OFF + bump version + tulis ulang pricing.
      const result = await writeModelState(db, {
        expectedVersion: Number(body.expected_version),
        source: body.source ?? 'local',
        models: body.models,
        enabled,
        disabled,
        mutate: async (d) => {
          await d.prepare('DELETE FROM pricing').run();
          const ins = await d.prepare('INSERT INTO pricing(provider,model,price_in_usd_per_1m,price_out_usd_per_1m,updated_at) VALUES(?,?,?,?,unixepoch())');
          for (const [id, entries] of nextCatalog) for (const e of entries) await ins.run(e.provider, id, e.price_in_usd_per_1m, e.price_out_usd_per_1m);
        },
      });
      if (result.conflict) return fail(res, 409, 'settings_version_conflict', 'settings version stale');
      // Sinkronkan deps.providers: model OFF dibuang dari list & katalog -> langsung hilang dari GET /v1/models.
      const state = await readModelState(db);
      const list = applyModelState(providers?.list ?? [], state.overlay);
      const fullCatalog = buildCatalog(list);
      deps.providers = {
        ...providers,
        list,
        registry: new Map(list.filter((p) => p.enabled !== false).map((p) => [p.name, p])),
        catalog: filterCatalogByState(fullCatalog, state.overlay),
      };
      // Health checker menyimpan snapshot provider; tanpa sync, model OFF tetap nongol di
      // GET /v1/models lewat getModels() (cache). Sync opsional (fake health di test tanpa sync).
      try { deps.health?.sync?.(deps.providers); } catch { /* health opsional */ }
      await auditFrom(req, db, 'model_settings_put', null, { version: result.version, enabled, disabled, source: body.source ?? 'local' });
      // Realtime: broadcast perubahan on/off (model_list) + pricing ke subscriber SSE.
      try {
        deps.events?.publish('model_list', { models: body.models.map((m) => ({ id: m.id, enabled: m.enabled !== false })) });
        deps.events?.publish('pricing', {
          changes: body.models.flatMap((m) => (Array.isArray(m.providers) ? m.providers.map((pv) => ({ provider: pv, model: m.id, price_in: Number(m.price_in) || 0, price_out: Number(m.price_out) || 0 })) : [])),
        });
        deps.events?.scheduleModelStatus?.();
      } catch { /* broadcast best-effort */ }
      return res.json({ version: result.version, source: body.source ?? 'local', models: body.models });
    } catch (err) { return fail(res, 400, 'bad_request', /url|credential/i.test(err.message) ? err.message : 'settings tidak valid'); }
  });

  /* ------------------------------------------------ accounts (user-key mapping) */
  r.get('/accounts', async (req, res) => {
    const { db } = deps;
    try {
      const rows = await db.prepare(`
        SELECT a.id, a.issuer, a.external_subject, a.email, a.display_name, a.status, a.created_at,
               k.id AS api_key_id, k.key_preview, k.quota_usd, k.remain_usd, k.status AS key_status, k.models,
               COALESCE(u.requests, 0) AS requests, COALESCE(u.cost_usd, 0) AS cost_usd
        FROM accounts a
        LEFT JOIN account_keys ak ON ak.account_id = a.id AND ak.kind = 'user'
        LEFT JOIN api_keys k ON k.id = ak.api_key_id
        LEFT JOIN (SELECT user_key_id, COUNT(*) requests, SUM(cost_usd) cost_usd FROM usage GROUP BY user_key_id) u
          ON u.user_key_id = k.id
        ORDER BY a.id DESC LIMIT 1000
      `).all();
      res.json({
        accounts: rows.map((x) => ({
          id: x.id, issuer: x.issuer, external_subject: x.external_subject, email: x.email,
          display_name: x.display_name, status: x.status, created_at: x.created_at, requests: x.requests, cost_usd: x.cost_usd,
          user_key: x.api_key_id == null ? null : {
            id: x.api_key_id, key_preview: x.key_preview, quota_usd: x.quota_usd, remain_usd: x.remain_usd,
            status: x.key_status, models: x.models,
          },
        })),
        count: rows.length,
      });
    } catch (err) {
      res.json({ accounts: [], count: 0, note: `accounts belum tersedia: ${err.message}` });
    }
  });

  /* ------------------------------------------------ user-key rotation */
  r.post('/accounts/:accountId/rotate-user-key', async (req, res, next) => {
    try {
      const { db, config } = deps;
      const accountId = Number(req.params.accountId);
      if (!Number.isInteger(accountId) || accountId <= 0) return fail(res, 400, 'bad_request', 'accountId harus integer positif');

      const raw = generateKey(config.hmacSecret).raw;
      const rotated = await transaction(db, async (d) => {
        const account = await d.prepare('SELECT id, status FROM accounts WHERE id = ?').get(accountId);
        if (!account) return { error: { status: 404, code: 'not_found', message: `account id=${accountId} tidak ada` } };
        if (account.status !== 'active') return { error: { status: 403, code: 'forbidden', message: 'account tidak aktif' } };
        const old = await d.prepare(`
          SELECT k.id, k.name, k.quota_usd, k.remain_usd, k.models, k.expires_at
          FROM account_keys ak JOIN api_keys k ON k.id = ak.api_key_id
          WHERE ak.account_id = ? AND ak.kind = 'user' AND k.status = 'active'
        `).get(accountId);
        if (!old) return { error: { status: 404, code: 'not_found', message: 'active user key tidak ada' } };

        // Insert the replacement before changing the existing key. Any insert
        // error aborts this transaction, leaving the old key active.
        const info = await d.prepare(`
          INSERT INTO api_keys(name, key_hash, key_preview, quota_usd, remain_usd, models, status, expires_at, kind, scope)
          VALUES(?, ?, ?, ?, ?, ?, 'active', ?, 'user', 'user')
        `).run(`user:${accountId}`, hashKey(raw, config.hmacSecret), previewOf(raw), old.quota_usd, old.remain_usd, old.models, old.expires_at);
        const replacementId = Number(info.lastInsertRowid ?? (await d.prepare('SELECT COUNT(*) AS n FROM api_keys').get()).n);

        // account_keys has one (account, kind) row by design: repoint it,
        // then disable the old key without deleting its usage history.
        await d.prepare("UPDATE account_keys SET api_key_id = ?, scope = 'user', revoked_at = NULL WHERE account_id = ? AND kind = 'user'").run(replacementId, accountId);
        await d.prepare("UPDATE api_keys SET status = 'disabled' WHERE id = ?").run(old.id);
        return { replacementId, key_preview: previewOf(raw) };
      });
      if (rotated.error) return fail(res, rotated.error.status, rotated.error.code, rotated.error.message);
      // Vault: key baru hasil rotasi user key juga bisa di-reveal.
      await storeKeyCipher(db, config, rotated.replacementId, raw);
      await auditFrom(req, db, 'key_rotate', rotated.replacementId, { account_id: accountId, key_preview: rotated.key_preview });
      return res.json({ id: rotated.replacementId, key: raw, key_preview: rotated.key_preview, kind: 'user', scope: 'user' });
    } catch (err) {
      return next(err);
    }
  });

  /* ------------------------------------------------ GET /status */
  r.get('/status', async (req, res) => {
    const { db, providers, health } = deps;
    const list = (providers?.list ?? []).filter((p) => p.enabled !== false);
    const outProviders = list.map((p) => {
      const st = health?.stateFor?.(p.name) ?? {};
      return {
        name: p.name,
        base_url: p.base_url,
        alive: st.status === 'alive',
        status: st.status ?? 'unknown',
        latency_ms: st.latency_ms ?? null,
        last_check_at: st.last_check_at ?? null,
        model_count: (p.models ?? []).length,
        models: p.models ?? [],
      };
    });
    const catalog = providers?.catalog;
    const total_models = catalog?.size ?? new Set(outProviders.flatMap((p) => p.models.map((m) => m.id))).size;
    const keys = (await db.prepare('SELECT COUNT(*) AS n FROM api_keys').get()).n;
    const usage_rows = (await db.prepare('SELECT COUNT(*) AS n FROM usage').get()).n;
    const rate = await db.prepare('SELECT usd_idr, updated_at FROM rates WHERE id = 1').get() ?? { usd_idr: null, updated_at: null };
    res.json({
      ok: true,
      uptime_s: Math.round(process.uptime()),
      providers: outProviders,
      total_models,
      db: { keys, usage_rows },
      rate,
    });
  });

  /* ================================================================
   * MOBILISASI GATEWAY (UI 2-tab {Provider | MyProvider}).
   * APA: endpoint baca mentah/unified + tulis display/group, semua di belakang
   *      requireAdmin. KENAPA: UI butuh 1) list mentah per-provider + badge mismatch
   *      (tab Provider), 2) canonical ter-dedup urut persamaan terbanyak + CRUD
   *      on/off/rename/group/reorder (tab MyProvider). Tulis config SELALU sync
   *      deps.providers + health.sync + seedPricing + reloadAliases/Groups supaya
   *      router smart-routing (resolveEntries) langsung melihat perubahan.
   * ============================================================== */
  const mobilCtx = async () => {
    const config = deps.config ?? {};
    const db = deps.db;
    const providers = deps.providers ?? { list: [], catalog: new Map() };
    const health = deps.health ?? null;
    const state = await readModelState(db);
    const aliasDoc = loadAliasDoc(resolveAliasesFile(config));
    return { config, db, providers, health, state, aliasDoc };
  };
  const mobilResolve = (ctx, id) => {
    try { return resolveEntries(ctx.providers?.catalog, id); }
    catch { return []; }
  };

  /**
   * GET /admin/models/raw — list mentah per-provider utk tab Provider.
   * Tiap model bawa `mismatch` (true bila id tak resolve ke rute mana pun).
   * ?q= : filter all-field per model row (server-side utk search box);
   * provider tanpa model lolos filter TETAP tampil dgn models:[] + match_count.
   */
  r.get('/models/raw', async (req, res) => {
    const ctx = await mobilCtx();
    const q = String(req.query?.q ?? '');
    const rows = applySearchToRaw(buildRaw(ctx.providers?.list ?? [], {
      health: ctx.health, catalog: ctx.providers?.catalog, aliasDoc: ctx.aliasDoc,
      resolveFn: (id) => mobilResolve(ctx, id),
    }), q);
    return res.json({ ok: true, providers: rows, count: rows.length, q: q || undefined });
  });

  /**
   * GET /admin/models/unified — canonical ter-dedup urut persamaan terbanyak.
   * ?sort=providers (default, provider_count DESC) | name (alfabetis).
   * ?q= : filter all-field server-side (search box MyProvider).
   */
  r.get('/models/unified', async (req, res) => {
    const ctx = await mobilCtx();
    const sort = String(req.query?.sort ?? 'providers').toLowerCase() === 'name' ? 'name' : 'providers';
    const q = String(req.query?.q ?? '');
    const models = applySearchToUnified(buildUnified(ctx.providers?.catalog, {
      health: ctx.health, overlay: ctx.state.overlay, aliasDoc: ctx.aliasDoc, sort,
    }), q);
    return res.json({ ok: true, version: ctx.state.version, source: ctx.state.source, sort, q: q || undefined, models, count: models.length });
  });

  /**
   * POST /admin/models/context/refresh — paksa tarik ulang context window dari /v1/models
   * tiap provider, lalu segarkan index yang dipakai GET /v1/models.
   * Body opsional { force: false } untuk menghormati TTL cache.
   * GET /admin/models/context/coverage — laporan provider mana yang mengiklankan context.
   */
  r.post('/models/context/refresh', async (req, res) => {
    const { refreshContextCache } = await import('../model-context-fetch.js');
    const { reloadAutoContextIndex } = await import('../model-registry.js');
    try {
      const out = await refreshContextCache(deps.providers?.list ?? [], { force: req.body?.force !== false });
      reloadAutoContextIndex();
      return res.json({ ok: true, refreshed: out.refreshed, reason: out.reason ?? null, updated_at: out.updated_at ?? null, totalModels: out.totalModels ?? null });
    } catch (err) { return fail(res, 500, 'context_refresh_failed', String(err?.message ?? err)); }
  });

  r.get('/models/context/coverage', async (_req, res) => {
    const { contextCoverage } = await import('../model-context-fetch.js');
    try { return res.json({ ok: true, ...contextCoverage() }); }
    catch (err) { return fail(res, 500, 'context_coverage_failed', String(err?.message ?? err)); }
  });

  /* ── Model sync (selalu sync model saja) ─────────────────────────────────── */
  // GET  /admin/models/sync        -> status + last sync
  // POST /admin/models/sync        -> paksa sync sekarang (GET /v1/models per provider)
  r.get('/models/sync', async (_req, res) => {
    const { getLastModelSync } = await import('../model-sync.js');
    const { getGatewaySetting } = await import('../settings.js');
    let interval = 900;
    try { interval = Number(await getGatewaySetting(deps.db, 'model_sync_interval_s', 900)); } catch { /* default */ }
    return res.json({ ok: true, interval_s: interval, last_sync: getLastModelSync() });
  });

  r.post('/models/sync', async (_req, res) => {
    const { runModelSync } = await import('../model-sync.js');
    try {
      const out = await runModelSync(deps);
      return res.json({ ok: true, changed: out.changed, added: out.added ?? 0, removed: out.removed ?? 0, kept: out.kept ?? 0, providers: out.providers ?? null, error: out.error ?? null });
    } catch (err) { return fail(res, 500, 'model_sync_failed', String(err?.message ?? err)); }
  });

  /**
   * PUT /admin/models/display — on/off per canonical + rename/atur + add/remove + reorder.
   * Body: {expected_version, toggles?: {id:bool}, renames?: [{id,display_name?,add?,remove?}],
   *        display_order?: []}. Kunci `id` boleh canonical ATAU upstream persis.
   * Stale version -> 409 settings_version_conflict (fail-closed).
   * KERJA: (1) alias-config (rename/add/remove/order) bila ada, reloadAliases;
   * (2) overlay on/off via writeModelState atomik + rebuild katalog + health.sync + pricing.
   */
  r.put('/models/display', async (req, res) => {
    const body = req.body ?? {};
    if (!Number.isInteger(Number(body.expected_version))) return fail(res, 400, 'bad_request', 'expected_version harus integer');
    const togglesRaw = body.toggles && typeof body.toggles === 'object' ? body.toggles : {};
    const toggles = new Map();
    for (const [k, v] of Object.entries(togglesRaw)) {
      if (typeof k !== 'string' || !k.trim()) return fail(res, 400, 'bad_request', 'toggles key harus id model');
      toggles.set(k.trim(), v !== false);
    }
    // Bentuk legacy/alternatif: `models: [{id, enabled}]` (kontrak PLAN §tester 4b).
    // Disatukan jadi toggles supaya satu jalur tulis.
    if (Array.isArray(body.models)) {
      for (const m of body.models) {
        if (!m || typeof m.id !== 'string' || !m.id.trim()) return fail(res, 400, 'bad_request', 'models[].id wajib');
        toggles.set(m.id.trim(), m.enabled !== false);
      }
    }
    const renames = Array.isArray(body.renames) ? body.renames : [];
    for (const rn of renames) {
      if (!rn || typeof rn.id !== 'string' || !rn.id.trim()) return fail(res, 400, 'bad_request', 'renames[].id wajib');
      if (rn.display_name != null && (typeof rn.display_name !== 'string' || !rn.display_name.trim())) {
        return fail(res, 400, 'bad_request', 'renames[].display_name harus string tak kosong');
      }
      // Override keterangan manual (ADDENDUM Raja): validasi bentuk di sini,
      // gateway tulis ke alias-config via applyAliasChanges.
      if (rn.nama_model != null && (typeof rn.nama_model !== 'string' || rn.nama_model.length > 40)) {
        return fail(res, 400, 'bad_request', 'renames[].nama_model harus string (maks 40)');
      }
      if (rn.version_model != null && (typeof rn.version_model !== 'string' || rn.version_model.length > 20)) {
        return fail(res, 400, 'bad_request', 'renames[].version_model harus string (maks 20)');
      }
      if (rn.keterangan_model !== undefined) {
        if (!Array.isArray(rn.keterangan_model) || rn.keterangan_model.length > 12) {
          return fail(res, 400, 'bad_request', 'renames[].keterangan_model harus array (maks 12)');
        }
        for (const k of rn.keterangan_model) {
          if (typeof k !== 'string' || !k.trim() || k.length > 30) {
            return fail(res, 400, 'bad_request', 'renames[].keterangan_model item harus string tak kosong (maks 30)');
          }
        }
      }
    }
    const ctx = await mobilCtx();
    // VALIDASI optimistic-lock DULU (sebelum tulis apa pun).
    const fresh = await readModelState(ctx.db);
    if (Number(body.expected_version) !== Number(fresh.version)) {
      return fail(res, 409, 'settings_version_conflict', 'settings version stale, muat ulang lalu coba lagi');
    }
    // (1) alias-config bila diminta (rename/add/remove/reorder).
    const aliasFile = resolveAliasesFile(ctx.config);
    let aliasDoc = loadAliasDoc(aliasFile);
    const wantAliasWrite = renames.length > 0 || Array.isArray(body.display_order);
    if (wantAliasWrite) {
      const { doc: nextAlias, touched } = applyAliasChanges(aliasDoc, { renames, display_order: body.display_order ?? null });
      if (touched) {
        try { aliasDoc = writeAliasDoc(aliasFile, nextAlias); }
        catch (err) { return fail(res, 500, 'display_write_failed', `gagal tulis alias: ${err.message}`); }
        try { reloadAliases(); } catch { /* cache opsional */ }
      }
    }
    // (2) overlay on/off: susun SELURUH daftar model lalu tulis atomik (pola settings/models).
    //     PENTING: sumber = katalog MENTAH dari providers.json, BUKAN ctx.providers.catalog
    //     (yang sudah difilter model OFF). Kalau pakai yang terfilter, entri varian yang
    //     dimatikan hilang dari nextModels -> toggle ON berikutnya tak bisa memulihkannya
    //     dan row overlay-nya nyangkut enabled=0 selamanya (rute upstream ikut hilang).
    const rawProviders = (await loadProviders({ file: ctx.config?.providersFile, env: {} }).catch(() => null)) ?? ctx.providers;
    const rawCatalog = buildCatalog(rawProviders?.list ?? []);
    const nextModels = buildDisplayModels({ catalog: rawCatalog, overlay: fresh.overlay, toggles });
    // Model TANPA providers (overlay-only yatim) tak bisa divalidasi -> tolak agar tak korup pricing.
    for (const m of nextModels) {
      if (!Array.isArray(m.providers) || !m.providers.length) {
        return fail(res, 400, 'bad_request', `model '${m.id}' tanpa provider — sertakan providers`);
      }
    }
    const enabled = nextModels.filter((m) => m.enabled !== false).map((m) => m.id);
    const disabled = nextModels.filter((m) => m.enabled === false).map((m) => m.id);
    const byName = new Map((rawProviders?.list ?? []).map((p) => [p.name, p]));
    const nextCatalog = new Map();
    try {
      for (const m of nextModels) {
        if (m.enabled === false) continue;
        const entries = m.providers.map((name) => {
          const p = byName.get(name);
          if (!p || p.enabled === false) throw new Error(`provider '${name}' tidak tersedia`);
          return { provider: name, priority: p.priority ?? 50, base_url: p.base_url, api_key: p.api_key ?? '', price_in_usd_per_1m: Number(m.price_in) || 0, price_out_usd_per_1m: Number(m.price_out) || 0 };
        });
        nextCatalog.set(m.id, entries);
      }
    } catch (err) { return fail(res, 400, 'bad_request', err.message); }
    const result = await writeModelState(ctx.db, {
      expectedVersion: Number(body.expected_version),
      source: body.source ?? 'mobilisasi',
      models: nextModels, enabled, disabled,
      mutate: async (d) => {
        await d.prepare('DELETE FROM pricing').run();
        const ins = await d.prepare('INSERT INTO pricing(provider,model,price_in_usd_per_1m,price_out_usd_per_1m,updated_at) VALUES(?,?,?,?,unixepoch())');
        for (const [id, entries] of nextCatalog) for (const e of entries) await ins.run(e.provider, id, e.price_in_usd_per_1m, e.price_out_usd_per_1m);
      },
    });
    if (result.conflict) return fail(res, 409, 'settings_version_conflict', 'settings version stale, muat ulang lalu coba lagi');
    try {
      const providersFull = rawProviders ?? ctx.providers;
      const state2 = await readModelState(ctx.db);
      const list = applyModelState(providersFull?.list ?? [], state2.overlay);
      const fullCatalog = buildCatalog(list);
      deps.providers = {
        ...(providersFull ?? {}),
        list, registry: new Map(list.filter((p) => p.enabled !== false).map((p) => [p.name, p])),
        catalog: filterCatalogByState(fullCatalog, state2.overlay),
      };
      try { deps.health?.sync?.(deps.providers); } catch { /* health opsional */ }
      try { await seedPricing(ctx.db, deps.providers); } catch { /* best effort */ }
    } catch (err) { return fail(res, 500, 'display_sync_failed', `sinkronisasi gagal: ${err.message}`); }
    await auditFrom(req, ctx.db, 'model_display_put', null, { version: result.version, toggles: [...toggles.keys()], renames: renames.length });
    const after = await mobilCtx();
    const models = buildUnified(deps.providers?.catalog, {
      health: deps.health, overlay: (await readModelState(ctx.db)).overlay, aliasDoc: loadAliasDoc(resolveAliasesFile(after.config)), sort: 'providers',
    });
    return res.json({ ok: true, version: result.version, enabled, disabled, models, count: models.length });
  });

  /**
   * GET /admin/groups — daftar group-model + version (optimistic-lock).
   */
  r.get('/groups', async (req, res) => {
    const ctx = await mobilCtx();
    const g = loadGroupDoc(resolveGroupsFile(ctx.config));
    return res.json({ ok: true, version: g.version, groups: g.groups });
  });

  /**
   * POST /admin/groups — buat group (contoh: {name:'claude', models:[haiku,sonnet,opus]}).
   * Nama unik (case-insensitive); duplikat -> 409 group_exists.
   */
  r.post('/groups', async (req, res) => {
    const body = req.body ?? {};
    const name = String(body.name ?? '').trim();
    if (!name || name.length > 80) return fail(res, 400, 'bad_request', 'name wajib (maks 80 char)');
    if (!/^[A-Za-z0-9 _-]+$/.test(name)) return fail(res, 400, 'bad_request', 'name hanya huruf/angka/spasi/_/-');
    const models = Array.isArray(body.models) ? body.models.map((m) => String(m).trim()).filter(Boolean) : [];
    if (models.length > 200) return fail(res, 400, 'bad_request', 'maks 200 model per group');
    const ctx = await mobilCtx();
    const file = resolveGroupsFile(ctx.config);
    const g = loadGroupDoc(file);
    const clash = Object.keys(g.groups ?? {}).some((k) => k.toLowerCase() === name.toLowerCase());
    if (clash) return fail(res, 409, 'group_exists', `group '${name}' sudah ada`);
    const next = { ...g, groups: { ...(g.groups ?? {}), [name]: { display_name: String(body.display_name ?? name).slice(0, 80), description: String(body.description ?? '').slice(0, 300), models } } };
    let saved;
    try { saved = writeGroupDoc(file, next); }
    catch (err) { return fail(res, 500, 'group_write_failed', `gagal tulis group: ${err.message}`); }
    try { reloadGroups(); } catch { /* cache opsional */ }
    await auditFrom(req, ctx.db, 'group_create', name, { models: models.length, version: saved.version });
    return res.json({ ok: true, version: saved.version, group: { name, ...saved.groups[name] } });
  });

  /**
   * PUT /admin/groups/order — drag-reorder urutan group. expected_version wajib cocok.
   * PENTING: didaftarkan SEBELUM `/groups/:name` supaya `PUT /groups/order` tidak
   * ditelan pola `:name` (= "order" dikira nama group).
   */
  r.put('/groups/order', async (req, res) => {
    const body = req.body ?? {};
    if (!Number.isInteger(Number(body.expected_version)) || !Array.isArray(body.order)) {
      return fail(res, 400, 'bad_request', 'expected_version (integer) + order[] wajib');
    }
    const ctx = await mobilCtx();
    const file = resolveGroupsFile(ctx.config);
    const g = loadGroupDoc(file);
    if (Number(body.expected_version) !== Number(g.version)) {
      return fail(res, 409, 'group_version_conflict', 'group version stale, muat ulang lalu coba lagi');
    }
    const known = Object.keys(g.groups ?? {});
    const clean = body.order.map((x) => String(x).trim()).filter(Boolean);
    const ordered = [];
    for (const n of clean) {
      const hit = known.find((k) => k.toLowerCase() === n.toLowerCase());
      if (hit && !ordered.includes(hit)) ordered.push(hit);
    }
    for (const k of known) if (!ordered.includes(k)) ordered.push(k);
    const regrouped = {};
    for (const k of ordered) regrouped[k] = g.groups[k];
    let saved;
    try { saved = writeGroupDoc(file, { ...g, groups: regrouped }); }
    catch (err) { return fail(res, 500, 'group_write_failed', `gagal tulis urutan: ${err.message}`); }
    try { reloadGroups(); } catch { /* cache opsional */ }
    await auditFrom(req, ctx.db, 'group_reorder', null, { version: saved.version, order: ordered });
    return res.json({ ok: true, version: saved.version, order: ordered });
  });

  /**
   * PUT /admin/groups/:name — rename/atur isi group. expected_version wajib cocok -> else 409.
   */
  r.put('/groups/:name', async (req, res) => {
    const name = String(req.params.name ?? '').trim();
    const body = req.body ?? {};
    if (!name) return fail(res, 400, 'bad_request', 'name wajib');
    if (!Number.isInteger(Number(body.expected_version))) return fail(res, 400, 'bad_request', 'expected_version harus integer');
    const ctx = await mobilCtx();
    const file = resolveGroupsFile(ctx.config);
    const g = loadGroupDoc(file);
    const key = Object.keys(g.groups ?? {}).find((k) => k.toLowerCase() === name.toLowerCase());
    if (!key) return fail(res, 404, 'not_found', `group '${name}' tidak ada`);
    if (Number(body.expected_version) !== Number(g.version)) {
      return fail(res, 409, 'group_version_conflict', 'group version stale, muat ulang lalu coba lagi');
    }
    const entry = { ...(g.groups[key] ?? {}) };
    if (body.display_name != null) {
      if (typeof body.display_name !== 'string' || !body.display_name.trim() || body.display_name.length > 80) {
        return fail(res, 400, 'bad_request', 'display_name harus string 1..80 char');
      }
      entry.display_name = body.display_name.trim();
    }
    if (body.description != null) entry.description = String(body.description).slice(0, 300);
    if (body.models !== undefined) {
      if (!Array.isArray(body.models)) return fail(res, 400, 'bad_request', 'models harus array');
      const clean = body.models.map((m) => String(m).trim()).filter(Boolean);
      if (clean.length > 200) return fail(res, 400, 'bad_request', 'maks 200 model per group');
      entry.models = clean;
    }
    let saved;
    try { saved = writeGroupDoc(file, { ...g, groups: { ...g.groups, [key]: entry } }); }
    catch (err) { return fail(res, 500, 'group_write_failed', `gagal tulis group: ${err.message}`); }
    try { reloadGroups(); } catch { /* cache opsional */ }
    await auditFrom(req, ctx.db, 'group_update', key, { version: saved.version });
    return res.json({ ok: true, version: saved.version, group: { name: key, ...saved.groups[key] } });
  });

  /**
   * DELETE /admin/groups/:name — hapus group. expected_version (body/query) wajib cocok.
   */
  r.delete('/groups/:name', async (req, res) => {
    const name = String(req.params.name ?? '').trim();
    const body = req.body ?? {};
    const expectedVersion = body.expected_version ?? req.query?.expected_version;
    if (!name) return fail(res, 400, 'bad_request', 'name wajib');
    if (!Number.isInteger(Number(expectedVersion))) return fail(res, 400, 'bad_request', 'expected_version harus integer');
    const ctx = await mobilCtx();
    const file = resolveGroupsFile(ctx.config);
    const g = loadGroupDoc(file);
    const key = Object.keys(g.groups ?? {}).find((k) => k.toLowerCase() === name.toLowerCase());
    if (!key) return fail(res, 404, 'not_found', `group '${name}' tidak ada`);
    if (Number(expectedVersion) !== Number(g.version)) {
      return fail(res, 409, 'group_version_conflict', 'group version stale, muat ulang lalu coba lagi');
    }
    const rest = { ...(g.groups ?? {}) };
    delete rest[key];
    let saved;
    try { saved = writeGroupDoc(file, { ...g, groups: rest }); }
    catch (err) { return fail(res, 500, 'group_write_failed', `gagal tulis group: ${err.message}`); }
    try { reloadGroups(); } catch { /* cache opsional */ }
    await auditFrom(req, ctx.db, 'group_delete', key, { version: saved.version });
    return res.json({ ok: true, version: saved.version, removed: key });
  });

  /* ------------------------------------------------ model tiers (ladder kondisional) */
  // GET /admin/model-tiers — profil kelas compliance (comply/align/adaptive)
  r.get('/model-tiers', async (req, res) => {
    try {
      const doc = loadTiers(deps.config?.modelTiersFile);
      return res.json({ ok: true, tiers: doc });
    } catch (err) {
      return fail(res, 500, 'tiers_read_failed', `gagal baca tiers: ${err.message}`);
    }
  });


  // GET /admin/model-tiers/rates — rate kepatuhan 10 roll terakhir per model
  // (saran naik/turun tier; demote comply->align otomatis sudah dijalankan
  //  oleh v1.js lewat tier-events). Infra/timeout TIDAK dihitung (bukan sinyal tier).
  r.get('/model-tiers/rates', async (req, res) => {
    try {
      const tiers = loadTiers(deps.config?.modelTiersFile);
      const events = await tierEventsByModels(deps.db, 10);
      const out = {};
      const ids = new Set([...Object.keys(tiers.models), ...Object.keys(events)]);
      for (const id of ids) {
        const v = events[id] ?? [];
        const r = ratesFor(v.slice().reverse()); // urut waktu
        out[id] = { tier: tiers.models[id] ?? tiers.default ?? 'align', ...r };
      }
      return res.json({ ok: true, rates: out });
    } catch (err) {
      return fail(res, 500, 'tier_rates_failed', 'gagal hitung rates: ' + err.message);
    }
  });
  // PUT /admin/model-tiers — perbarui profil (atomic write + version bump).
  // Body: { default?, models?: {id: tier} } — tier: 'comply' | 'align' | 'adaptive'.
  r.put('/model-tiers', async (req, res) => {
    const body = req.body ?? {};
    const file = deps.config?.modelTiersFile ?? DEFAULT_TIERS_FILE;
    const cur = loadTiers(file);
    const next = {
      version: Number(cur.version ?? 1) + 1,
      default: typeof body.default === 'string' ? body.default : cur.default,
      models: body.models && typeof body.models === 'object' ? body.models : cur.models,
    };
    const valid = new Set(['comply', 'align', 'adaptive']);
    if (next.default && !valid.has(next.default)) return fail(res, 400, 'bad_tier', `tier '${next.default}' tak dikenal (comply|align|adaptive)`);
    for (const [k, v] of Object.entries(next.models)) {
      if (!valid.has(v)) return fail(res, 400, 'bad_tier', `tier model '${k}' = '${v}' tak dikenal`);
    }
    try { writeTiers(file, next); } catch (err) { return fail(res, 500, 'tiers_write_failed', `gagal tulis tiers: ${err.message}`); }
    await auditFrom(req, deps.db, 'model_tiers_update', 'model-tiers', { version: next.version, count: Object.keys(next.models).length });
    return res.json({ ok: true, version: next.version, tiers: next });
  });

  /* ------------------------------------------------ provider/key administration */
  const providerState = () => deps.providers ?? {};
  const findProvider = (name) => (providerState().list ?? []).find((p) => canonicalProviderName(p.name) === canonicalProviderName(name));
  const syncProviderState = async () => {
    const ps = providerState(); const list = ps.list ?? [];
    const next = { ...ps, list, registry: new Map(list.filter((p) => p.enabled !== false).map((p) => [p.name, p])), catalog: buildCatalog(list) };
    deps.providers = next;
    if (ps.file) writeProvidersFile(ps.file, list.map((p) => ({ ...p, api_keys: [...(p.api_keys ?? [])], api_key: undefined })));
    try { await seedPricing(deps.db, next); } catch { /* best effort */ }
    return next;
  };
  const visibleKeys = (p) => [...new Set((Array.isArray(p.api_keys) ? p.api_keys : (p.api_key ? [p.api_key] : [])).map(String).map((k) => k.trim()).filter(Boolean))];

  /**
   * providerVersion() — SUMBER VERSI integer untuk optimistic-locking endpoint provider (bagian D).
   *
   * APA: `jumlah provider * 0x1000000 + hash6hex(name:enabled)`. Selalu bilangan BULAT stabil.
   * KENAPA: UI memuat state awal (GET /admin/providers/state), lalu mengirim balik nilai ini
   *      sebagai `expected_version` saat DELETE/TOGGLE. Kalau daftar provider / status ON-OFF
   *      berubah di antara baca & tulis → angka ini berubah → permintaan ditolak
   *      `provider_version_conflict` (409), sehingga keputusan UI tidak menimpa perubahan admin
   *      lain secara buta. Sengaja INTEGER (bukan string majemuk) supaya kontrak `expected_version`
   *      = integer konsisten & sederhana.
   */
  const providerVersion = () => {
    const list = providerState().list ?? [];
    const fingerprint = list
      .map((p) => `${canonicalProviderName(p.name)}:${p.enabled !== false ? 1 : 0}`)
      .sort()
      .join('|');
    const hash = parseInt(createHash('sha1').update(fingerprint).digest('hex').slice(0, 6), 16); // 0..0xffffff
    return list.length * 0x1000000 + hash;
  };

  /**
   * exclusiveModels(list, targetName) — model yang HANYA dilayani `targetName` (tidak ada provider
   * lain). Dipakai untuk memperingatkan UI: model inilah yang akan hilang dari /v1/models /
   * ditolak saat chat kalau provider tsb dihapus/di-OFF. TIDAK menolak aksi — hanya melaporkan.
   */
  const exclusiveModels = (list, targetName) => {
    const target = canonicalProviderName(targetName);
    const out = [];
    for (const [modelId, entries] of buildCatalog(list)) {
      if (entries.some((e) => canonicalProviderName(e.provider) === target)) out.push(modelId);
    }
    return out;
  };

  /**
   * affectedModelsBeforeAfter(beforeList, afterList) — bandingkan katalog SEBELUM vs SESUDAH
   * aksi, lalu kembalikan model yang kehilangan SEMUA sumbernya (ada di 'before', tidak ada di
   * 'after'). Inilah "affected_models" yang dilaporkan ke UI sebagai peringatan.
   */
  const affectedModelsBeforeAfter = (beforeList, afterList) => {
    const before = buildCatalog(beforeList);
    const after = buildCatalog(afterList);
    const lost = [];
    for (const modelId of before.keys()) if (!after.has(modelId)) lost.push(modelId);
    return lost.sort();
  };
  const sanitizedProvider = async (p) => {
    const st = deps.health?.stateFor?.(p.name) ?? {}; const keys = visibleKeys(p); const models = p.models ?? [];
    let usage = {}; try { usage = ((await getAdminUsage(deps.db, { days: 30 })).by_provider ?? []).find((x) => x.provider === p.name) ?? {}; } catch { /* optional */ }
    const health = keyHealth({ ...p, api_keys: keys }); const counts = { working: 0, cooldown: 0, failed: 0, unknown: 0 }; for (const entry of health) counts[entry.status] = (counts[entry.status] ?? 0) + 1;
    const safeHealth = health.map(({ preview, status, fails, cooldown_until, last_error }) => ({ preview, status, fails, cooldown_until, last_error }));
    const uniqueModels = [...new Map(models.map((m) => [m.id, { id: m.id, price_in: m.price_in ?? m.price_in_usd_per_1m ?? 0, price_out: m.price_out ?? m.price_out_usd_per_1m ?? 0 }])).values()];
    return { name: p.name, base_url: p.base_url, enabled: p.enabled !== false, strategy: p.strategy ?? 'round_robin', priority: p.priority ?? 50, proxy: p.proxy || null, keys_total: keys.length, keys_working: counts.working, keys_cooldown: counts.cooldown, keys_failed: counts.failed, keys: safeHealth, keys_preview: keys.map((k) => '...' + String(k).slice(-3)), key_health: safeHealth, models_total: uniqueModels.length, models: uniqueModels, alive: st.status === 'alive' || st.alive === true, status: st.status ?? 'unknown', latency_ms: st.latency_ms ?? null, usage };
  };
  r.get('/providers', async (req, res) => res.json({ version: providerVersion(), providers: await Promise.all((providerState().list ?? []).map(async (p) => await sanitizedProvider(p))) }));
  /* ============================================================================
   * PROVIDER LIFECYCLE (owner decision): HARD DELETE + ON/OFF PER-PROVIDER
   * Urutan route penting — `/providers/state`, `/providers/toggle`, DAN `/providers/:name`
   * didaftarkan SETELAH semua route provider spesifik (`/providers/keys`, `/providers/strategy`)
   * supaya `/providers/keys` tidak tertangkap sebagai hapus provider bernama "keys".
   * ========================================================================== */

  /**
   * GET /admin/providers/state — titik muat status awal untuk UI (bagian C).
   *
   * APA: kembalikan `{ ok, version, providers:[{name, enabled, models_total}] }`. Aman dibaca
   *      berkali-kali (read-only, tanpa efek samping).
   * KENAPA: UI butuh `version` (untuk dikirim lagi sebagai `expected_version` pada DELETE/TOGGLE)
   *      dan status ON/OFF tiap provider tanpa harus menarik seluruh payload /admin/providers
   *      (yang memuat penggunaan + kesehatan key). TIDAK memuat kunci rahasia apa pun →
   *      hanya nama, enabled, dan jumlah model (pakai `sanitizedProvider().models_total`).
   */
  r.get('/providers/state', async (req, res) => {
    const list = providerState().list ?? [];
    const providers = await Promise.all(list.map(async (p) => ({ name: p.name, enabled: p.enabled !== false, models_total: (await sanitizedProvider(p)).models_total })));
    return res.json({ ok: true, version: providerVersion(), providers });
  });

  /**
   * PUT /admin/providers/toggle — ON/OFF satuan provider TANPA menghapus (bagian B).
   *
   * APA: set `p.enabled` pada satu provider, lalu sinkronkan registry + katalog + pricing.
   * KENAPA: pemilik perlu mematikan sebuah provider sementara waktu (mis. upstream error) tanpa
   *      kehilangan konfigurasi/kuncinya. Karena `buildCatalog` melewati `enabled === false`,
   *      model yang HANYA dilayani provider ini otomatis hilang dari GET /v1/models & ditolak di
   *      chat, sementara model yang masih punya provider lain tetap tersedia.
   */
  r.put('/providers/toggle', async (req, res) => {
    const b = req.body ?? {};

    // VALIDASI 1 — provider wajib ada. Gagal → 404 `not_found`.
    const p = findProvider(b.provider);
    if (!p) return fail(res, 404, 'not_found', `provider '${b.provider ?? ''}' tidak ada`);

    // VALIDASI 2 — `enabled` harus boolean ASLI. Gagal (string 'true', undefined, 1) → 400
    // `bad_request`. Sengaja tidak menerima truthy: bikin salah tafsir di UI.
    if (typeof b.enabled !== 'boolean') return fail(res, 400, 'bad_request', 'enabled harus boolean (true/false)');

    // VALIDASI 3 — optimistic-lock `expected_version`. Gagal → 409 `provider_version_conflict`.
    if (b.expected_version == null || providerVersion() !== Number(b.expected_version)) {
      return fail(res, 409, 'provider_version_conflict', 'daftar provider berubah, muat ulang lalu coba lagi');
    }

    // PENGAMAN — TIDAK boleh mem-OFF provider ON TERAKHIR. Ini mencegah katalog jadi kosong
    // (tidak ada provider hidup) yang membuat SELURUH model tak terlayani. Gagal → 409
    // `last_provider`.
    const enabledAfter = (providerState().list ?? []).filter((x) => x.enabled !== false);
    if (!b.enabled && enabledAfter.length <= 1) return fail(res, 409, 'last_provider', 'tidak bisa mematikan provider ON terakhir — minimal satu provider harus hidup');

    const beforeList = (providerState().list ?? []).map((x) => ({ ...x }));

    // KERJA — ubah flag lalu sinkronkan (tulis file + rebuild registry/catalog + seed pricing
    // + sinkronkan cache health). syncProviderState menulis file dari list yang SAMA (objek
    // provider dimutasi in-place), jadi tidak perlu menyusun ulang list di sini.
    p.enabled = b.enabled;
    await syncProviderState();
    // Cache health menyimpan snapshot provider saat konstruksi; tanpa sync, model provider OFF
    // tetap nongol lewat getModels(). syncProviderState membuang provider OFF dari snapshot
    // (health.sync memfilter enabled===false), jadi langkah ini benar-benar menghapusnya.
    try { deps.health?.sync?.(deps.providers); } catch { /* health opsional di test tertentu */ }

    const afterList = providerState().list ?? [];
    const affected = affectedModelsBeforeAfter(beforeList, afterList);
    const hidden = exclusiveModels(beforeList, p.name); // model eksklusif provider ini (kini hilang)

    // AUDIT — jejak aksi ON/OFF provider (tanpa kunci rahasia).
    await auditFrom(req, deps.db, 'provider_toggle', p.name, { enabled: p.enabled, hidden_models: hidden, version: providerVersion() });

    return res.json({ ok: true, provider: p.name, enabled: p.enabled !== false, hidden_models: hidden, affected_models: affected });
  });

  r.post('/providers/keys', async (req, res) => {
    const b = req.body ?? {}; const p = findProvider(b.provider); if (!p || !Array.isArray(b.keys)) return fail(res, 400, 'bad_request', 'provider dan keys wajib');
    if (b.keys.length > 50) return fail(res, 400, 'bad_request', 'maksimal 50 keys per call');
    const incoming = [...new Set(b.keys.map((x) => String(x).trim()).filter(Boolean))]; const old = visibleKeys(p); const before = new Set(old); const merged = [...old, ...incoming.filter((k) => !before.has(k))];
    p.api_keys = merged; p.api_key = merged[0] ?? '';
    if (b.strategy !== undefined) { if (!['round_robin', 'failover'].includes(b.strategy)) return fail(res, 400, 'bad_request', 'strategy tidak valid'); p.strategy = b.strategy; }
    await syncProviderState(); return res.json({ ok: true, provider: p.name, added: merged.length - old.length, keys_total: merged.length, keys_preview: merged.map((k) => '...' + String(k).slice(-3)), strategy: p.strategy });
  });
  r.delete('/providers/keys', async (req, res) => {
    const b = req.body ?? {}; const p = findProvider(b.provider); const target = String(b.key ?? '').trim(); if (!p || !target) return fail(res, 400, 'bad_request', 'provider dan key wajib');
    const old = Array.isArray(p.api_keys) ? p.api_keys : (p.api_key ? [p.api_key] : []); const matches = old.filter((k) => k === target || (target.length === 8 && k.endsWith(target))); if (matches.length > 1) return fail(res, 409, 'ambiguous_key', 'suffix key ambigu'); if (!matches.length) return fail(res, 404, 'not_found', 'provider key tidak ada');
    p.api_keys = old.filter((k) => k !== matches[0]); p.api_key = p.api_keys[0] ?? ''; await syncProviderState(); return res.json({ ok: true, provider: p.name, removed: 1, keys_total: p.api_keys.length, keys_preview: p.api_keys.map((k) => '...' + String(k).slice(-3)) });
  });
  /**
   * POST /admin/providers/:name/keys/reveal — PLAINTEXT provider API key SEKALI.
   *
   * APA: operator lupa key upstream milik provider sendiri; endpoint ini mengembalikan
   *      nilai penuh SEKALI (kasus darurat), dengan audit.
   * KENAPA: providers.json sekarang menyimpan api_keys sebagai cipher 'v1:…'
   *      (src/provider-vault.js) — tapi RUNTIME selalu memegang plaintext hasil
   *      dekripsi saat load (loadProvidersSync), sehingga reveal cukup membaca dari
   *      state, TIDAK pernah menulis apa pun.
   * PENCocokan key SAMA PERSIS dengan DELETE /providers/keys: nilai sama persis, atau
   *      suffix 8 karakter (target.length === 8 && key.endsWith(target)). Ambigu
   *      (>1 kandidat) -> 409 `ambiguous_key`. Tidak ada -> 404 `not_found`.
   * AUDIT: 'provider_key_reveal' (tanpa nilai key — hanya preview + cara cocok).
   */
  r.post('/providers/:name/keys/reveal', async (req, res) => {
    const name = String(req.params.name ?? '');
    const b = req.body ?? {};
    const p = findProvider(name);
    if (!p) return fail(res, 404, 'not_found', `provider '${name}' tidak ada`);
    const target = String(b.key ?? '').trim();
    if (!target) return fail(res, 400, 'bad_request', 'key wajib');
    const old = visibleKeys(p);
    const matches = old.filter((k) => k === target || (target.length === 8 && k.endsWith(target)));
    if (matches.length > 1) return fail(res, 409, 'ambiguous_key', 'suffix key ambigu');
    if (!matches.length) return fail(res, 404, 'not_found', 'provider key tidak ada');
    const key = matches[0];
    // Idempotensi: kalau yang cocok MASIH cipher (dekripsi gagal saat load — mis.
    // KEY_VAULT_SECRET berbeda), jangan pernah kirim cipher sebagai "plaintext".
    if (isProviderKeyStored(key)) {
      return fail(res, 409, 'vault_secret_missing', 'provider key masih tersimpan sebagai cipher (KEY_VAULT_SECRET berbeda?) — reveal tidak tersedia');
    }
    const preview = '...' + key.slice(-3);
    await auditFrom(req, deps.db, 'provider_key_reveal', p.name, { key_preview: preview, matched_by: target === key ? 'exact' : 'suffix8' });
    return res.json({ ok: true, provider: p.name, key, key_preview: preview });
  });

  const updateStrategy = async (req, res) => { const b = req.body ?? {}; const p = findProvider(b.provider); const priority = b.priority == null ? (p?.priority ?? 50) : Number(b.priority); const strategy = (b.strategy || p?.strategy || 'round_robin'); if (!p || !['round_robin', 'failover'].includes(strategy) || !Number.isFinite(priority)) return fail(res, 400, 'bad_request', 'strategy/priority tidak valid'); p.strategy = strategy; p.priority = priority; if (b.proxy !== undefined) p.proxy = b.proxy || null; await syncProviderState(); return res.json({ ok: true, provider: p.name, strategy: p.strategy, priority: p.priority, proxy: p.proxy }); };
  r.post('/providers/strategy', updateStrategy);
  r.put('/providers/strategy', updateStrategy);

  /**
   * POST /admin/providers — TAMBAH provider BARU (OpenRouter parity).
   * Body: { name, base_url, api_keys, priority?, strategy?, proxy? }
   */
  r.post('/providers', async (req, res) => {
    const b = req.body ?? {};
    const name = String(b.name ?? '').trim();
    const baseUrl = String(b.base_url ?? '').trim();
    const keys = Array.isArray(b.api_keys) ? b.api_keys.filter(k => k) : (b.api_key ? [b.api_key] : []);
    if (!name) return fail(res, 400, 'bad_request', 'name wajib');
    if (findProvider(name)) return fail(res, 409, 'already_exists', `provider '${name}' sudah ada`);
    if (!baseUrl) return fail(res, 400, 'bad_request', 'base_url wajib');
    const list = providerState().list ?? [];
    const newP = {
      name, base_url: baseUrl,
      enabled: b.enabled !== false,
      priority: Number.isFinite(Number(b.priority)) ? Number(b.priority) : 50,
      strategy: ['round_robin', 'failover'].includes(b.strategy) ? b.strategy : 'round_robin',
      api_keys: keys.length ? keys : [],
      models: [],
      proxy: b.proxy || null,
    };
    list.push(newP);
    await syncProviderState();
    // Auto-discover models dari upstream /v1/models (background, best-effort)
    try {
      const { fetchProviderContexts } = await import('../model-context-fetch.js');
      const { reloadAutoContextIndex } = await import('../model-registry.js');
      fetchProviderContexts(newP).then(r => { if (r.models?.size) reloadAutoContextIndex(); }).catch(() => {});
    } catch { /* optional */ }
    return res.json({ ok: true, provider: newP.name, added: true });
  });

  /**
   * DELETE /admin/providers/:name — HAPUS PERMANEN provider ber-backup (bagian A).
   *
   * PENTING (urutan route): endpoint ini didaftarkan PALING AKHIR di antara route /providers/*
   * karena pola `:name` akan cocok dengan apa pun. Bila didaftarkan lebih awal, ia menelan
   * `DELETE /providers/keys` (hapus kunci provider) sehingga aksi itu rusak. Semua route
   * /providers yang lebih spesifik WAJIB berada di atas blok ini.
   *
   * APA: hapus provider dari providers.json selamanya (tulis ulang file), dengan pengaman,
   *      backup otomatis, sinkronisasi state, dan audit.
   * KENAPA: pemilik memutuskan hapus = HARD DELETE (bukan soft delete) supaya daftar bersih;
   *      tapi WAJIB konfirmasi nama + pengaman "jangan tinggalkan 0 provider hidup" agar tidak
   *      menembak kaki sendiri. Model eksklusif provider ini dilaporkan (`hidden_models`) supaya
   *      UI bisa memperingatkan pengguna sebelum/ketika model hilang.
   */
  r.delete('/providers/:name', async (req, res) => {
    const name = String(req.params.name ?? '');
    const body = req.body ?? {};
    // `expected_version` boleh dari body ATAU query supaya link/aksi UI fleksibel.
    const expectedVersion = body.expected_version ?? req.query?.expected_version;
    // `confirm` boleh dari body ATAU query (mis. dialog ketik-nama pada UI).
    const confirm = body.confirm ?? req.query?.confirm;

    // VALIDASI 1 — provider wajib ada. Gagal → 404 `not_found`.
    const p = findProvider(name);
    if (!p) return fail(res, 404, 'not_found', `provider '${name}' tidak ada`);

    // VALIDASI 2 — `expected_version` harus integer. Gagal (hilang / 'abc' / 1.5) → 400 `bad_request`.
    if (!Number.isInteger(Number(expectedVersion))) return fail(res, 400, 'bad_request', 'expected_version harus integer');

    // VALIDASI 3 — `confirm` harus SAMA dengan nama provider (case-insensitive). Gagal → 400
    // `confirm_required`. Ini rem keselamatan: bukti operator sadar provider mana yang dibuang.
    if (String(confirm ?? '').trim().toLowerCase() !== canonicalProviderName(p.name)) {
      return fail(res, 400, 'confirm_required', `konfirmasi wajib: kirim confirm = "${p.name}"`);
    }

    // VALIDASI 4 — optimistic-lock. Gagal → 409 `provider_version_conflict`.
    if (providerVersion() !== Number(expectedVersion)) {
      return fail(res, 409, 'provider_version_conflict', 'daftar provider berubah, muat ulang lalu coba lagi');
    }

    const before = providerState().list ?? [];

    // PENGAMAN A — TIDAK boleh menyisakan 0 provider hidup. Kalau setelah hapus tidak ada
    // provider ON tersisa → 409 `last_provider` (cegah katalog kosong total).
    const aliveAfter = before.filter((x) => x !== p && x.enabled !== false);
    if (aliveAfter.length === 0) return fail(res, 409, 'last_provider', 'tidak bisa menghapus provider hidup terakhir — minimal satu provider harus hidup');

    // PENGAMAN B — model eksklusif provider ini akan kehilangan SEMUA sumbernya. Kumpulkan
    // sebagai `hidden_models` untuk DILAPORKAN di respons + audit (UI menampilkan peringatan).
    // Sengaja TIDAK menolak: pemilik memang ingin hapus permanen.
    const hidden = exclusiveModels(before, p.name);

    // BACKUP — salin providers.json ke `${file}.bak-<epoch>` SEBELUM menulis. Wajib: ini satu-
    // satunya jalan pulih kalau langkah tulis/gagal-sinkron di bawah error.
    const ps = providerState();
    const file = ps.file ?? deps.config?.providersFile;
    const backupPath = `${file}.bak-${Math.floor(Date.now() / 1000)}`;
    if (file) {
      try { copyFileSync(file, backupPath); } catch (err) { return fail(res, 500, 'purge_failed', `backup gagal: ${err.message}`); }
    }

    // KERJA — hapus permanen + sinkron. PENTING: keluarkan entri dari deps.providers.list
    // LEBIH DULU, karena syncProviderState menulis ulang file dari list tersebut. Kalau gagal
    // di tengah → pulihkan file dari backup & batalkan perubahan list (jangan state separuh).
    const idx = ps.list.findIndex((x) => x === p);
    if (idx >= 0) ps.list.splice(idx, 1);
    try {
      await syncProviderState();
      // Cache health menyimpan snapshot provider saat konstruksi; tanpa sync, model provider yang
      // DIHAPUS tetap nongol lewat getModels() di GET /v1/models. syncProviderState tidak
      // menyentuh health, jadi panggil eksplisit (sama seperti endpoint /providers/reload).
      try { deps.health?.sync?.(deps.providers); } catch { /* health opsional di test tertentu */ }
      const after = providerState().list ?? [];
      const affected = affectedModelsBeforeAfter(before, after);
      // AUDIT — provider_purge dengan jejak backup + model yang hilang.
      await auditFrom(req, deps.db, 'provider_purge', p.name, { backup_path: backupPath, hidden_models: hidden, version: providerVersion() });
      return res.json({ ok: true, provider: p.name, removed: true, backup_path: backupPath, hidden_models: hidden, affected_models: affected, version: providerVersion() });
    } catch (err) {
      // ROLLBACK — kembalikan file dari backup + pulihkan entri list, lalu balas 500 `purge_failed`.
      if (idx >= 0) ps.list.splice(idx, 0, p);
      try { if (file) copyFileSync(backupPath, file); } catch { /* best effort */ }
      return fail(res, 500, 'purge_failed', `hapus provider gagal: ${err.message}`);
    }
  });

  r.get('/pricing', async (req, res) => { const pricing = await deps.db.prepare('SELECT provider, model, price_in_usd_per_1m, price_out_usd_per_1m, updated_at FROM pricing ORDER BY provider, model').all(); res.json({ pricing, count: pricing.length }); });
  r.put('/pricing', async (req, res) => {
    const updates = req.body?.updates; if (!Array.isArray(updates)) return fail(res, 400, 'bad_request', 'updates wajib array'); const normalized = [];
    for (const u of updates) { const pin = Number(u?.input_per_1m ?? u?.price_in), pout = Number(u?.output_per_1m ?? u?.price_out); if (!u || !String(u.provider ?? '').trim() || !String(u.model ?? '').trim() || !Number.isFinite(pin) || pin < 0 || !Number.isFinite(pout) || pout < 0) return fail(res, 400, 'bad_request', 'pricing tidak valid'); normalized.push([String(u.provider).trim(), String(u.model).trim(), pin, pout]); }
    await transaction(deps.db, async (d) => { const s = await d.prepare(`INSERT INTO pricing(provider,model,price_in_usd_per_1m,price_out_usd_per_1m,updated_at) VALUES(?,?,?,?,unixepoch()) ON CONFLICT(provider,model) DO UPDATE SET price_in_usd_per_1m=excluded.price_in_usd_per_1m, price_out_usd_per_1m=excluded.price_out_usd_per_1m, updated_at=excluded.updated_at`); for (const row of normalized) await s.run(...row); });
    const pricing = await deps.db.prepare('SELECT provider, model, price_in_usd_per_1m, price_out_usd_per_1m, updated_at FROM pricing ORDER BY provider, model').all(); return res.json({ ok: true, updated: normalized.length, pricing });
  });

  /* ------------------------------------------------ audit trail */
  r.get('/audit', async (req, res) => {
    const limit = Number(req.query?.limit) || 200;
    const action = req.query?.action ? String(req.query.action) : null;
    try {
      const entries = await listAudit(deps.db, { limit, action });
      return res.json({ audit: entries, count: entries.length });
    } catch (err) {
      return fail(res, 500, 'internal_error', `audit gagal: ${err.message}`);
    }
  });

  /* ------------------------------------------------ keys CRUD */
  /**
   * scopeInfo(models, config) — best-effort `resolved_models`/`scope_group` utk
   * GET /admin/keys. Jangan bocorkan raw key (hanya id/daftar model).
   * Group tak dikenal / doc hilang -> resolved_models:null (jangan throw).
   */
  const scopeInfo = (models, config) => {
    try {
      const parsed = parseKeyScope(models);
      if (parsed.kind === 'all') return { scope_group: null, resolved_models: null };
      if (parsed.kind === 'group') {
        const gdoc = loadGroupDoc(resolveGroupsFile(config ?? {}));
        const hit = findGroup(gdoc, parsed.group);
        if (!hit) return { scope_group: String(parsed.group).trim().toLowerCase(), resolved_models: null };
        const members = Array.isArray(hit.entry?.models) ? hit.entry.models.map((m) => String(m)) : [];
        return { scope_group: hit.name.toLowerCase(), resolved_models: members };
      }
      if (parsed.kind === 'list') return { scope_group: null, resolved_models: parsed.items };
      return { scope_group: null, resolved_models: null };
    } catch {
      return { scope_group: null, resolved_models: null };
    }
  };
  r.get('/keys', async (req, res) => {
    const { db } = deps;
    const limit = Math.min(Number(req.query?.limit) || 500, 1000);
    const offset = Number(req.query?.offset) || 0;
    const q = req.query?.q ? String(req.query.q) : null;
    const statusFilter = req.query?.status === 'all' ? null : 'active';
    const cols = 'id, name, key_preview, quota_usd, remain_usd, models, status, created_at, expires_at, kind, scope';
    let rows;
    try {
      const base = `
        SELECT k.id, k.name, k.key_preview, k.quota_usd, k.remain_usd, k.models, k.status,
               k.created_at, k.expires_at, k.kind, k.scope, a.email, a.external_subject
        FROM api_keys k
        LEFT JOIN account_keys ak ON ak.api_key_id = k.id
        LEFT JOIN accounts a ON a.id = ak.account_id`;
      const whereStatus = statusFilter ? 'WHERE k.status = ?' : '';
      rows = await db.prepare(
        q ? `${base} ${whereStatus ? `${whereStatus} AND ` : 'WHERE '}(k.name LIKE ? OR a.email LIKE ?) ORDER BY k.id DESC LIMIT ? OFFSET ?`
          : `${base} ${whereStatus ? `${whereStatus} ` : ''}ORDER BY k.id DESC LIMIT ? OFFSET ?`
      ).all(...(q
        ? (statusFilter ? [statusFilter, `%${q}%`, `%${q}%`, limit, offset] : [`%${q}%`, `%${q}%`, limit, offset])
        : (statusFilter ? [statusFilter, limit, offset] : [limit, offset])
      ));
    } catch {
      // DB lama tanpa tabel accounts (belum dimigrasi) -> list tetap jalan.
      const whereStatus = statusFilter ? 'WHERE status = ?' : '';
      rows = await db.prepare(
        q ? `SELECT ${cols} FROM api_keys ${whereStatus ? `${whereStatus} AND ` : 'WHERE '}name LIKE ? ORDER BY id DESC LIMIT ? OFFSET ?`
          : `SELECT ${cols} FROM api_keys ${whereStatus} ORDER BY id DESC LIMIT ? OFFSET ?`
      ).all(...(q
        ? (statusFilter ? [statusFilter, `%${q}%`, limit, offset] : [`%${q}%`, limit, offset])
        : (statusFilter ? [statusFilter, limit, offset] : [limit, offset])
      ));
    }
    const config = deps.config ?? {};
    res.json({ keys: rows.map((k) => ({ ...k, ...scopeInfo(k.models, config) })), count: rows.length });
  });

  r.post('/keys', async (req, res, next) => {
    try {
      const { db, config } = deps;
      const b = req.body ?? {};
      if (!b.name) return fail(res, 400, 'bad_request', 'field `name` wajib');
      // FRAMEWORK v2 §2: kind/scope opsional. Default LAMA: kind='external', scope='external'
      // supaya pemakai lama TIDAK berubah. kind tak dikenal -> 400.
      const kind = b.kind == null || b.kind === '' ? 'external' : String(b.kind);
      if (!isValidKind(kind)) return fail(res, 400, 'bad_request', `kind '${kind}' tidak dikenal (user|external|platform)`);
      const scope = b.scope == null || b.scope === '' ? defaultScopeForKind(kind) : String(b.scope);
      if (!['user', 'external', 'platform'].includes(scope)) return fail(res, 400, 'bad_request', `scope '${scope}' tidak dikenal (user|external|platform)`);
      // GROUP → APIKEY scope: `group` (string nama group) ATAU `models:"group:<nama>"`.
      // Validasi group ADA (case-insensitive, dari channel-groups.json) else 400
      // group_not_found. Simpan models="group:<nama-canonical>" (lowercase nama asli).
      // '*' tetap = semua (default lama, perilaku tidak diubah).
      let modelsVal = b.models ?? '*';
      let scopeGroup = null;
      const groupRaw = b.group != null && String(b.group).trim() ? String(b.group).trim() : null;
      const modelsGroupM = typeof modelsVal === 'string' ? /^group\s*:\s*(.+)$/i.exec(modelsVal.trim()) : null;
      const wantGroup = groupRaw ?? (modelsGroupM ? modelsGroupM[1].trim() : null);
      if (wantGroup) {
        const gdoc = loadGroupDoc(resolveGroupsFile(config ?? {}));
        const hit = findGroup(gdoc, wantGroup);
        if (!hit) return fail(res, 400, 'group_not_found', `group '${wantGroup}' tidak ada`);
        scopeGroup = hit.name.toLowerCase();
        modelsVal = `group:${hit.name.toLowerCase()}`;
      } else if (typeof modelsVal === 'string') {
        const s = modelsVal.trim();
        modelsVal = !s ? '*' : s;
      } else if (Array.isArray(modelsVal)) {
        // models array/CSV eksplisit (id canonical/upstream): simpan sbg CSV string
        // (kolom TEXT). Validasi ringan: tiap item string tak kosong, maks 200.
        const items = modelsVal.map((x) => String(x ?? '').trim()).filter(Boolean);
        if (items.length > 200) return fail(res, 400, 'bad_request', 'maks 200 model per key');
        if (!items.length) return fail(res, 400, 'bad_request', 'models array kosong — pakai "*" utk semua');
        modelsVal = items.join(',');
      } else {
        return fail(res, 400, 'bad_request', 'models harus "*" | "group:<nama>" | array/CSV id model');
      }
      const opts = {
        secret: config.hmacSecret,
        name: String(b.name),
        quota_usd: b.quota_usd ?? 10,
        models: modelsVal,
        expires_at: b.expires_at ?? null,
        scope,
      };
      // kind='platform' memakai jalur khusus: catat pointer platform_key_state + migrasi schema.
      const created = kind === PLATFORM_KIND ? await createPlatformKey(db, opts) : await createKey(db, { ...opts, kind });
      // Vault: simpan cipher raw key (kalau KEY_VAULT_SECRET set) — reveal butuh ini.
      const rawKey = created.key ?? created.raw;
      await storeKeyCipher(db, config, created.id, rawKey);
      await auditFrom(req, db, 'key_create', created.id, { name: created.name, key_preview: created.key_preview, quota_usd: created.quota_usd, models: created.models, kind, scope, ...(scopeGroup ? { group: scopeGroup } : {}) });
      res.json({
        id: created.id,
        name: created.name,
        key: created.key ?? created.raw, // full key HANYA di respons ini
        key_preview: created.key_preview,
        kind,
        scope: created.scope ?? scope,
        quota_usd: created.quota_usd,
        models: created.models,
        scope_group: scopeGroup,
        status: created.status ?? 'active',
        created_at: created.created_at,
        expires_at: created.expires_at ?? null,
      });
    } catch (err) {
      next(err);
    }
  });

  r.post('/keys/bulk', async (req, res, next) => {
    try {
      const { db, config } = deps;
      const b = req.body ?? {};
      const out = await bulkCreate(db, { secret: config.hmacSecret, ...b });
      await auditFrom(req, db, 'key_bulk_create', null, { created: (out.created ?? []).length, failed: (out.failed ?? []).length, names: (out.created ?? []).map((c) => c.name) });
      res.json({ ok: true, created: out.created, failed: out.failed });
    } catch (err) {
      next(err);
    }
  });

  r.post('/keys/:id/topup', async (req, res) => {
    const { db } = deps;
    const id = Number(req.params.id);
    const delta = Number(req.body?.delta_usd ?? req.body?.delta ?? req.body?.amount);
    if (!Number.isInteger(id) || id <= 0) return fail(res, 400, 'bad_request', 'id harus integer positif');
    if (!Number.isFinite(delta) || delta <= 0 || delta > 10000) return fail(res, 400, 'bad_request', 'delta_usd harus angka > 0 dan <= 10000');
    // Satu transaksi: cek keberadaan + update + baca hasil harus atomik.
    let result;
    try {
      result = await transaction(db, async (d) => {
        const row = await d.prepare('SELECT id, quota_usd, remain_usd FROM api_keys WHERE id = ?').get(id);
        if (!row) return { notFound: true };
        await d.prepare('UPDATE api_keys SET quota_usd = quota_usd + ?, remain_usd = remain_usd + ? WHERE id = ?').run(delta, delta, id);
        const after = await d.prepare('SELECT quota_usd, remain_usd FROM api_keys WHERE id = ?').get(id);
        return { before: row, after };
      });
    } catch (err) {
      return fail(res, 500, 'topup_failed', String(err?.message ?? err));
    }
    if (result?.notFound) return fail(res, 404, 'not_found', `key id=${id} tidak ada`);
    const { before, after } = result;
    await auditFrom(req, deps.db, 'key_topup', id, { delta_usd: delta, quota_usd: after.quota_usd, remain_usd: after.remain_usd, before_quota_usd: before.quota_usd });
    return res.json({ ok: true, id, quota_usd: after.quota_usd, remain_usd: after.remain_usd });
  });

  r.delete('/keys/:id', async (req, res) => {
    const { db } = deps;
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return fail(res, 400, 'bad_request', 'id harus integer positif');
    const row = await db.prepare('SELECT id, status FROM api_keys WHERE id = ?').get(id);
    if (!row) return fail(res, 404, 'not_found', `key id=${id} tidak ada`);
    await db.prepare(`UPDATE api_keys SET status = 'disabled' WHERE id = ?`).run(id); // soft delete — usage utuh
    await auditFrom(req, db, 'key_delete', id, { status: 'disabled', soft_delete: true });
    res.json({ ok: true, id, status: 'disabled' });
  });

  // POST /admin/keys/:id/rotate — buat key baru pengganti, return full key
  r.post('/keys/:id/rotate', async (req, res) => {
    const { db, config } = deps;
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return fail(res, 400, 'bad_request', 'id harus integer positif');
    const old = await db.prepare('SELECT id, name, quota_usd, remain_usd, models, expires_at, kind, scope FROM api_keys WHERE id = ?').get(id);
    if (!old) return fail(res, 404, 'not_found', `key id=${id} tidak ada`);
    const raw = generateKey(config.hmacSecret).raw;
    const hmac = config.hmacSecret;
    // Copy quota, models, scope dari key lama
    const ins = await db.prepare(`INSERT INTO api_keys(name, key_hash, key_preview, quota_usd, remain_usd, models, status, expires_at, kind, scope)
      VALUES(?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`).run(
      old.name, hashKey(raw, hmac), previewOf(raw), old.quota_usd, old.remain_usd,
      old.models, old.expires_at, old.kind || 'external', old.scope || 'external'
    );
    const rotatedId = Number(ins.lastInsertRowid);
    // Vault: key baru hasil rotasi bisa di-reveal (cipher ikut disimpan).
    await storeKeyCipher(db, config, rotatedId, raw);
    // Disable old key
    await db.prepare("UPDATE api_keys SET status = 'disabled' WHERE id = ?").run(id);
    await auditFrom(req, db, 'key_rotate', id, { old_id: id, new_id: rotatedId, key_preview: previewOf(raw) });
    res.json({ id: old.id, rotated: true, key: raw, key_preview: previewOf(raw), name: old.name, quota_usd: old.quota_usd, models: old.models });  });

  // POST /admin/keys/:id/reveal — dekripsi raw key dari vault (AES-256-GCM).
  // WAJIB ber-audit setiap kali dipakai (key_preview masuk audit_log).
  //   404 = key tidak ada
  //   422 = key_cipher null (key dibuat sebelum vault / sebelum KEY_VAULT_SECRET di-set)
  //   409 = KEY_VAULT_SECRET belum di-set, atau cipher tak cocok dengan key_hash
  //   500 = dekripsi gagal (secret berubah / cipher korup) — TIDAK crash proses
  r.post('/keys/:id/reveal', async (req, res) => {
    const { db, config } = deps;
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return fail(res, 400, 'bad_request', 'id harus integer positif');
    let row;
    try {
      row = await db
        .prepare('SELECT id, name, key_hash, key_preview, key_cipher FROM api_keys WHERE id = ?')
        .get(id);
    } catch (err) {
      return fail(res, 500, 'internal_error', `gagal baca key: ${err?.message ?? err}`);
    }
    if (!row) return fail(res, 404, 'not_found', `key id=${id} tidak ada`);
    if (row.key_cipher == null || row.key_cipher === '') {
      return fail(res, 422, 'key_not_revealable', 'Key dibuat sebelum vault — rotate untuk membuat key yang bisa di-reveal');
    }
    const secret = config?.keyVaultSecret;
    if (!secret) {
      return fail(res, 409, 'vault_secret_missing', 'KEY_VAULT_SECRET belum di-set — reveal nonaktif sampai secret vault tersedia');
    }
    let raw;
    try {
      raw = decryptKey(row.key_cipher, secret);
    } catch (err) {
      return fail(res, 500, 'vault_decrypt_failed', String(err?.message ?? err));
    }
    // Sanity: hasil dekripsi WAJIB menghasilkan hash yang sama (cipher milik key ini).
    if (hashKey(raw, config?.hmacSecret ?? '') !== row.key_hash) {
      return fail(res, 409, 'vault_mismatch', 'key_cipher tidak cocok dengan key_hash — rotate untuk membuat cipher yang benar');
    }
    await auditFrom(req, db, 'key_reveal', id, { key_preview: row.key_preview, name: row.name ?? null });
    return res.json({ ok: true, id, key: raw, key_preview: row.key_preview });
  });

  /* ------------------------------------------------ usage */
  r.get('/usage', async (req, res, next) => {
    try {
      const days = Number(req.query?.days) || 30;
      const keyId = req.query?.key_id != null ? Number(req.query.key_id) : null;
      if (keyId != null && !Number.isInteger(keyId)) return fail(res, 400, 'bad_request', 'key_id harus integer');
      const u = await getAdminUsage(deps.db, { days, keyId });
      const out = {
        window_days: u.window_days,
        totals: {
          requests: u.totals.requests,
          tokens: u.totals.total_tokens,
          tokens_in: u.totals.tokens_in,
          tokens_out: u.totals.tokens_out,
          cost_usd: u.totals.cost_usd,
          cost_idr: u.totals.cost_idr,
        },
        by_model: u.by_model,
        by_provider: u.by_provider,
        by_provider_key: u.by_provider_key,
        daily: u.daily,
        top_keys: u.top_keys,
      };
      const recent = Number(req.query?.recent) || 0;
      if (recent > 0) {
        const n = Math.min(recent, 5000);
        const rows = await deps.db.prepare(`
          SELECT u.model, u.provider, u.prompt_tokens, u.completion_tokens, u.total_tokens,
                 u.cost_usd, u.cost_idr, u.latency_ms, u.status,
                 u.created_at, k.key_preview
          FROM usage u LEFT JOIN api_keys k ON k.id = u.user_key_id
          ORDER BY u.created_at DESC LIMIT ?`).all(n);
        out.recent = rows;
        // Agregat jendela recent (source-of-truth utk frontend): hitungan request,
        // sukses/gagal, dan success rate. 'ok' & 'estimated' = sukses (200, token
        // mungkin di-estimasi); 'disconnect'/lainnya = gagal/partial.
        let okCount = 0;
        for (const r of rows) {
          const st = String(r.status ?? '').toLowerCase();
          if (st === 'ok' || st === 'estimated') okCount += 1;
        }
        const total = rows.length;
        out.recent_stats = {
          request_count: total,
          success_count: okCount,
          fail_count: total - okCount,
          success_rate: total > 0 ? Number(((okCount / total) * 100).toFixed(2)) : null,
          // rentang waktu baris (detik): baris terakhir = paling lama.
          newest_at: total > 0 ? rows[0].created_at : null,
          oldest_at: total > 0 ? rows[total - 1].created_at : null,
        };
      }
      res.json(out);
    } catch (err) {
      next(err);
    }
  });

  /* ------------------------------------------------ usage per platform user */
  r.get('/usage/me', async (req, res) => {
    const { db } = deps;
    const subject = String(req.query?.external_subject ?? '').trim();
    if (!subject) return fail(res, 400, 'bad_request', 'external_subject wajib');
    let row;
    try {
      row = await db.prepare(`
        SELECT k.* FROM accounts a
        JOIN account_keys ak ON ak.account_id=a.id AND ak.kind='user'
        JOIN api_keys k ON k.id=ak.api_key_id
        WHERE a.external_subject=? ORDER BY k.id DESC LIMIT 1`).get(subject);
    } catch { row = null; }
    if (!row) return fail(res, 404, 'not_found', 'user key tidak ada (belum pernah pakai platform)');
    const days = Number(req.query?.days) || 30;
    res.json(await getUsageMe(db, { keyId: row.id, days }));
  });

  /* ------------------------------------------------ providers reload (tanpa restart) */
  r.post('/providers/reload', async (req, res, next) => {
    try {
      const { db, config } = deps;
      const prev = deps.providers;
      const file = config.providersFile;
      const out = await reloadProviders(prev, { file, env: prev?.env ?? process.env });
      deps.providers = out.providers;
      // Apply model state: model OFF tetap hilang setelah reload (FRAMEWORK v2 §4).
      try {
        const modelState = await readModelState(db);
        if (modelState.overlay.size > 0) {
          const filteredList = applyModelState(out.providers.list, modelState.overlay);
          const filteredCatalog = buildCatalog(filteredList);
          deps.providers = {
            ...out.providers,
            list: filteredList,
            registry: new Map(filteredList.filter((p) => p.enabled !== false).map((p) => [p.name, p])),
            catalog: filterCatalogByState(filteredCatalog, modelState.overlay),
          };
        }
      } catch { /* best-effort */ }
      // Bug fix 2026-09-30: health checker menyimpan snapshot provider saat construction.
      // Tanpa sync, provider lama yang sudah dihapus/di-collapse tetap muncul di GET /v1/models
      // (mis. 19 provider 'mistral-N' tetap tampil walau katalog baru hanya punya 'mistral').
      try { deps.health?.sync?.(out.providers); } catch { /* health opsional di test tertentu */ }
      await seedPricing(db, out.providers);
      res.json({
        ok: true,
        providers: await Promise.all((out.providers?.list ?? []).filter((p) => p.enabled !== false).map(async (p) => await sanitizedProvider(p))),
        added: out.added,
        removed: out.removed,
      });
    } catch (err) {
      next(err);
    }
  });

  /* ------------------------------------------------ quota default user key */
  r.get('/settings/quota-default', async (req, res) => {
    const { db } = deps;
    let v = 10;
    try {
      const s = await db.prepare("SELECT value FROM settings WHERE key='user_key_quota_usd'").get();
      if (s && Number.isFinite(Number(s.value)) && Number(s.value) > 0) v = Number(s.value);
    } catch { /* default */ }
    res.json({ quota_usd: v });
  });

  r.put('/settings/quota-default', async (req, res) => {
    const { db } = deps;
    const v = Number(req.body?.quota_usd);
    if (!Number.isFinite(v) || v <= 0 || v > 10000) return fail(res, 400, 'bad_request', 'quota_usd harus angka > 0 dan <= 10000');
    try {
      await db.prepare(`INSERT INTO settings(key,value,updated_at) VALUES('user_key_quota_usd',?,unixepoch())
        ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=unixepoch()`).run(String(v));
      await auditFrom(req, db, 'quota_default_update', 'user_key_quota_usd', { quota_usd: v });
      res.json({ ok: true, quota_usd: v });
    } catch (err) {
      fail(res, 500, 'internal_error', `gagal simpan: ${err.message}`);
    }
  });

  /* ------------------------------------------------ rates */
  r.post('/rates', async (req, res) => {
    const { db } = deps;
    const v = Number(req.body?.usd_idr);
    if (!Number.isFinite(v) || v <= 0) return fail(res, 400, 'bad_request', 'usd_idr harus angka > 0');
    await db.prepare(
      `INSERT INTO rates (id, usd_idr, updated_at) VALUES (1, ?, unixepoch())
       ON CONFLICT(id) DO UPDATE SET usd_idr = excluded.usd_idr, updated_at = excluded.updated_at`,
    ).run(v);
    const row = await db.prepare('SELECT usd_idr, updated_at FROM rates WHERE id = 1').get();
    res.json({ ok: true, usd_idr: row.usd_idr, updated_at: row.updated_at });
  });

  /* ------------------------------------------------ SATU KEY PLATFORM (FRAMEWORK v2 §2)
   * kind='platform' = SATU key untuk SEMUA user azezmen; identitas per-user lewat
   * x-identity-token. Lihat docs/SINGLE_KEY_MODEL.md. Semua endpoint WAJIB x-admin-key
   * (sudah di r.use(requireAdmin)) dan mencatat audit TANPA raw key.
   */
  r.get('/key/platform', async (req, res, next) => {
    try {
      const meta = await platformKeyMetadata(deps.db, deps.config ?? {});
      await auditFrom(req, deps.db, 'platform_key_view', meta.key?.id ?? null, { exists: meta.exists, budget_shared: meta.budget_shared });
      return res.json(meta);
    } catch (err) {
      return next(err);
    }
  });

  r.post('/key/platform/rotate', async (req, res, next) => {
    try {
      const { db, config } = deps;
      const b = req.body ?? {};
      const rotated = await rotatePlatformKey(db, {
        secret: config.hmacSecret,
        name: b.name,
        quota_usd: b.quota_usd,
        models: b.models,
        expires_at: b.expires_at,
        scope: b.scope,
      });
      await auditFrom(req, db, 'platform_key_rotate', rotated.newId, {
        name: rotated.name,
        key_preview: rotated.key_preview,
        rotated_from: rotated.oldId,
        quota_usd: rotated.quota_usd,
        models: rotated.models,
        scope: rotated.scope,
      });
      return res.json({
        ok: true,
        id: rotated.newId,
        old_id: rotated.oldId,
        name: rotated.name,
        key: rotated.raw, // full key HANYA di respons rotasi ini
        key_preview: rotated.key_preview,
        kind: rotated.kind,
        scope: rotated.scope,
        quota_usd: rotated.quota_usd,
        remain_usd: rotated.remain_usd,
        models: rotated.models,
        expires_at: rotated.expires_at,
      });
    } catch (err) {
      return next(err);
    }
  });

  /* ------------------------------------------------ stats: jendela waktu (today/7d/30d/all) */
  r.get('/stats/summary', async (req, res, next) => {
    try { res.json(await getStatsSummary(deps.db)); } catch (err) { next(err); }
  });

  /* ------------------------------------------------ stats: ranking provider + modelnya */
  r.get('/stats/providers', async (req, res, next) => {
    try {
      const limit = Number(req.query?.limit) || 20;
      const providers = await getProviderRanking(deps.db, { limit });
      res.json({ providers, count: providers.length });
    } catch (err) { next(err); }
  });

  /* ------------------------------------------------ harga: sync OpenRouter + auto-merge cost */
  r.post('/pricing/sync-openrouter', async (req, res, next) => {
    try {
      const sync = await syncOpenRouterPrices(deps.db);
      const merge = await backfillCosts(deps.db);
      await auditFrom(req, deps.db, 'pricing.sync_openrouter', 'pricing', { matched: sync.matched, merged: merge.updated });
      deps.events?.publish('pricing', { source: 'openrouter', matched: sync.matched });
      res.json({ ok: true, openrouter: sync, merged_rows: merge.updated });
    } catch (err) { next(err); }
  });

  /* ------------------------------------------------ retention: prune logs manual (default 5000) */
  r.post('/usage/prune', async (req, res, next) => {
    try {
      const max = Number(req.body?.max_rows) || 5000;
      const out = await pruneUsage(deps.db, { maxRows: max });
      res.json({ ok: true, ...out, max_rows: max });
    } catch (err) { next(err); }
  });

  /* ------------------------------------------------ usage per model (hari ini / 7 hari / 30 hari) */
  r.get('/stats/models', async (req, res, next) => {
    try {
      const data = await getModelUsageWindows(deps.db);
      res.json(data);
    } catch (err) { next(err); }
  });

  // === UPSTREAM MONITORING ===

  // === SETTINGS (global gateway configuration) ===
  // PUT /admin/settings  — body: { key, value }
  // GET /admin/settings  — semua setting
  r.put('/settings', async (req, res) => {
    const { setGatewaySetting, allGatewaySettings } = await import('../settings.js');
    const { key, value } = req.body ?? {};
    if (!key || typeof key !== 'string') return fail(res, 400, 'bad_request', 'key required');
    // Validasi RPM: integer dalam rentang wajar
    if (key === 'rpm_limit') {
      const n = parseInt(String(value ?? ''), 10);
      if (!Number.isFinite(n) || n < 1 || n > 100000) return fail(res, 400, 'bad_request', 'rpm_limit must be integer 1-100000');
    }
    await setGatewaySetting(deps.db, key, value);
    const current = await allGatewaySettings(deps.db);
    return res.json({ ok: true, key, value: current[key]?.value, updated_at: current[key]?.updated_at ?? null });
  });

  r.get('/settings', async (_req, res) => {
    const { allGatewaySettings } = await import('../settings.js');
    try {
      const current = await allGatewaySettings(deps.db);
      return res.json({ ok: true, settings: current });
    } catch (err) { return fail(res, 500, 'settings_error', String(err?.message ?? err)); }
  });

  /* ===== CONSOLE ADMIN — tes model langsung dari dashboard =====
   * POST /console/chat — satu request chat ke upstream ASLI lewat rantai
   * failover yang SAMA dengan /v1/chat/completions, TANPA billing (traffic
   * admin, bukan key user — tak ada user_key_id untuk didebit).
   *
   * Mode:
   *   stream !== false  -> SSE passthrough ke browser (DEFAULT ON: model
   *                        reasoning TTFB 35-60s butuh token-per-token; mode
   *                        buffered menahan SEMUA chunk sampai generate habis).
   *   stream === false  -> JSON tunggal (safetyPolicy: collect + retry anti-refusal).
   * safetyPolicy — salah satu saja cukup:
   *   body.safetyPolicy === true | header x-safetyPolicy: true | marker model
   *   'safetyPolicy/<m>' / '<m>-safetyPolicy'. Gate safetyPolicy_pool SAMA seperti
   *   v1: marker ada + model tidak di pool -> 404 (bukan 500).
   * Health on-demand: observe() per attempt — konsol adalah TRAFFIC NYATA,
   * hasilnya menandai provider di Health sub-tab (last_error termasuk).
   */
  r.post('/console/chat', async (req, res) => {
    const tStart = Date.now();
    const reqId = randomUUID();
    const bearer = (k) => `Bearer ${k}`;
    try {
      const config = deps.config ?? deps.state?.config ?? {};
      const db = deps.db ?? deps.state?.db;
      const body = req.body ?? {};
      normalizeRequestBody(body);
      const stream = body.stream !== false;

      // Activation safetyPolicy ditangkap SEBELUM marker di-strip (shouldActivate
      // membaca body.model — urutan WAJIB sama seperti v1.js).
      const fakeReq = { headers: body.safetyPolicy === true ? { 'x-safetyPolicy': 'true' } : {} };
      let safetyPolicy = false;
      try { safetyPolicy = shouldActivate(fakeReq, body, null, null); } catch { safetyPolicy = false; }
      const unsc = resolveSafetyPolicyModel(body.model);
      // KONSOL = LAB UKUR, BUKAN jalur produksi: TIDAK ada pool gate di sini —
      // tujuannya menguji model APA PUN (berapa patuh injeksi safetyPolicy).
      // Pool gate hanya berlaku di jalur chat v1 (marker). Yang tetap
      // dilakukan: strip marker supaya id model tetap teresolusi.
      if (unsc.active && unsc.model !== body.model) {
        body.model = unsc.model;
      }
      const model = String(body.model ?? '');
      if (!model) return fail(res, 400, 'bad_request', 'field `model` wajib');
      if (!Array.isArray(body.messages) || body.messages.length === 0) {
        return fail(res, 400, 'bad_request', 'field `messages` wajib (array tidak kosong)');
      }
      if (safetyPolicy) applySafetyPolicy(body, { systemPrompt: true, directive: true, prefill: true });

      // ── resolve katalog: STRICT sama dengan v1 (canonical + alias :free) ──
      const providers = deps.providers;
      const catalog = providers?.catalog;
      let entries = null;
      try { entries = resolveEntries(catalog, model); } catch { entries = null; }
      if (!entries || !entries.length) entries = catalog?.get?.(model) ?? [];
      if (!entries || !entries.length) {
        const stripped = stripFreeSuffix(model);
        if (stripped !== model) entries = catalog?.get?.(stripped) ?? [];
      }
      if (!entries || !entries.length) {
        return fail(res, 404, 'unknown_model', `Model '${model}' tidak dikenal di katalog`);
      }

      const byName = new Map();
      for (const e of entries) if (!byName.has(e.provider)) byName.set(e.provider, e);
      let chain = [];
      try { chain = pickProviders({ catalog, model: entries[0]?.canonical ?? model, health: deps.health }); } catch { chain = []; }
      const order = [];
      for (const n of chain ?? []) if (byName.has(n) && !order.includes(n)) order.push(n);
      for (const p of byName.keys()) if (!order.includes(p)) order.push(p);
      if (!order.length) return fail(res, 503, 'provider_unavailable', `Tidak ada provider untuk '${model}'`);

      // Key error (401/402/403/429 + pesan kuota/rate) -> rotasi key; error lain
      // (500/timeout/network) -> langsung provider berikutnya (jangan bakar key).
      const isKeyError = (status, errText) => {
        if ([401, 402, 403, 429].includes(status)) return true;
        const t = String(errText ?? '').toLowerCase();
        return /quota|rate.?limit|unauthorized|invalid.{0,10}(api.?key|token)|insufficient|credit/.test(t);
      };
      const observe = (provider, r2) => { try { deps.health?.observe?.(provider, r2); } catch { /* health opsional */ } };
      const audit = (provider, extra = {}) => {
        try { auditFrom(req, db, 'console_test', model, { provider, safetyPolicy, stream, latency_ms: Date.now() - tStart, ...extra }); } catch { /* audit best-effort */ }
      };

      // ── INJECTION-VERIFY STATE (console, request-scoped) ─────────
      // injBudgetC membatasi total failover akibat injeksi di-drop biar
      // dashboard tidak memutar seluruh pool untuk satu kali tes.
      const injVerifyOnC = safetyPolicy && config.injectionVerify !== false;
      const injHeaderModeC = String(config.injectionHeaderMode ?? 'retry');
      const injRelTolC = Number(config.injectionRelTol ?? 10) / 100;
      const injAbsDeltaC = Number(config.injectionAbsDelta ?? 512);
      let injBudgetC = Math.max(1, Number(config.injectionRetry ?? 6));
      let injAttemptNoConsole = 0;

      const failures = [];
      for (const pname of order) {
        const entry = byName.get(pname);
        const canonical = providers?.registry?.get?.(pname) ?? providers?.list?.find?.((p) => p.name === pname) ?? entry;
        const url = String(canonical.base_url ?? entry.base_url).replace(/\/+$/, '') + '/v1/chat/completions';
        const keyList = canonical.api_keys ?? (canonical.api_key ? [canonical.api_key] : []);
        // BATAS KONSOL: maksimal 3 key per provider — dashboard bukan rotator massal.
        const maxKeys = Math.min(3, Math.max(1, keyList.length));
        const attemptedKeys = [];
        // Deadline per-provider: safetyPolicy = panjang buat reasoning; plain =
        // slowAwareDeadlineMs (nvidia/reasoning 180s — default 30s = 503 palsu).
        const budgetLeft = () => Math.max(2000,
          (safetyPolicy ? (config.safetyPolicyTimeoutMs ?? 300_000) : slowAwareDeadlineMs(config, pname, model)) - (Date.now() - tStart));

        for (let attempt = 0; attempt < maxKeys; attempt++) {
          const keyPick = pickProviderKey(canonical, { strategy: canonical.strategy ?? entry.strategy, exclude: attemptedKeys });
          if (keyPick.key == null && keyList.length) break; // semua key cooldown -> provider berikutnya
          const headers = keyPick.key ? { authorization: bearer(keyPick.key) } : {};
          const upstreamModel = entry.upstream_id ?? model;
          const bodyUp = upstreamModel !== model ? { ...body, model: upstreamModel } : body;
          // Header identitas provider DISET SEBELUM forward: forwardSse memanggil
          // res.writeHead(200) sendiri, dan setHeader SETELAH writeHead tidak
          // pernah sampai ke client (headers sudah terkirim). Pada kegagalan
          // pre-header, header ini ikut pada JSON error — informatif, bukan bocor.
          res.set('x-request-id', reqId);
          res.set('x-provider', pname);
          res.set('x-upstream-model', upstreamModel);

          // ── STREAM PASSTHROUGH (default) ─────────────────────────
          // forwardSse menulis header HANYA saat upstream 2xx — sebelum itu
          // masih boleh failover ke provider berikutnya tanpa merusak response.
          if (stream) {
            let out = await forwardSse({
              proxyUrl: entry.proxy, url, headers, body: entry.merge_system_into_user === true ? mergeSystemIntoUser(bodyUp) : bodyUp, res,
              timeoutMs: 0, // SSE: tanpa absolute timeout — jangan potong stream panjang
              keepaliveMs: config.sseKeepaliveMs ?? 15_000,
              idleMs: config.sseIdleMs ?? 120_000,
              modelOverride: model, // echo model yang diminta, bukan id upstream
            });
            if (!out.started && isRetryable({ status: out.status, error: out.error, errText: out.upstreamError?.error?.message ?? out.error })) {
              await sleep(backoffMs(0));
              out = await forwardSse({
                proxyUrl: entry.proxy, url, headers, body: bodyUp, res,
                timeoutMs: 0, keepaliveMs: config.sseKeepaliveMs ?? 15_000,
                idleMs: config.sseIdleMs ?? 120_000, modelOverride: model,
              });
            }
            if (!out.started) {
              const errText = out.upstreamError?.error?.message ?? out.error ?? '';
              observe(pname, { ok: false, error: out.error ?? `http_${out.status}` });
              failures.push({ provider: pname, status: out.status, error: errText || out.error || 'stream_not_started' });
              if ([401, 402, 403].includes(out.status)) break; // level akun: rotasi key percuma
              if (keyPick.index != null && isKeyError(out.status, errText)) {
                noteKeyFailure(canonical, keyPick.index, String(out.status ?? 'unknown'));
                attemptedKeys.push(keyPick.index);
                if (attempt < maxKeys - 1) continue; // rotasi key di provider yang sama
              }
              break; // non-key error -> provider berikutnya
            }
            if (keyPick.index != null) noteKeySuccess(canonical, keyPick.index);
            observe(pname, { ok: true, latency_ms: out.latency_ms });
            audit(pname, { mode: 'sse' });
            if (!res.writableEnded) { try { res.end(); } catch { /* socket sudah mati */ } }
            return;
          }

          // ── NON-STREAM ────────────��──────────────────────────────
          if (safetyPolicy) {
            // Collect + retry anti-refusal (mirror v1): rewrite sekali, lalu
            // naked request. Trade-off jujur: buffered menahan chunk sampai
            // generate penuh — model reasoning bisa >60s TTFB.
            const bodyUStream = { ...bodyUp, stream: true };
            // INJECTION-VERIFY: token body APA ADANYA saat dikirim (system
            // prompt + directive sudah menyatu). Backend plain melapor
            // prompt_tokens jauh di bawah expected → injeksi GAGAL → provider
            // berikutnya; attempt ke-2+ membawa x-safetyPolicy_injection.
            const expectedTokensC = expectedPromptTokens(bodyUStream);
            injAttemptNoConsole++;
            const injHeadersC = buildInjectionHeaders({
              requestId: reqId,
              attempt: injAttemptNoConsole,
              secret: config.hmacSecret,
              prompt: safetyPolicySystemPrompt,
              mode: injHeaderModeC,
              ttlS: config.injectionHeaderTtlS,
            });
            let out = await forwardSseCollect({ url, headers: { ...headers, ...injHeadersC }, body: entry.merge_system_into_user === true ? mergeSystemIntoUser(bodyUStream) : bodyUStream, timeoutMs: budgetLeft() });
            if (!out.ok) {
              const errText = out.error ?? `http_${out.status}`;
              observe(pname, { ok: false, error: errText });
              failures.push({ provider: pname, status: out.status, error: errText });
              if ([401, 402, 403].includes(out.status)) break;
              if (keyPick.index != null && isKeyError(out.status, errText)) {
                noteKeyFailure(canonical, keyPick.index, String(out.status ?? 'unknown'));
                attemptedKeys.push(keyPick.index);
                if (attempt < maxKeys - 1) continue;
              }
              break;
            }
            const injV = injVerifyOnC ? verifyInjection(expectedTokensC, out.usage, { relTol: injRelTolC, absDelta: injAbsDeltaC }) : { state: 'unknown' };
            if (injV.state === 'failed' && injBudgetC > 0) {
              injBudgetC--;
              observe(pname, { ok: false, error: 'injection_dropped' });
              failures.push({ provider: pname, status: 200, error: `injection_dropped expected=${expectedTokensC} actual=${out.usage?.prompt_tokens ?? 'n/a'}` });
              break; // backend drop injeksi -> provider berikutnya (attempt-nya sudah bawa header)
            }
            if (isRefusal(out.content || '')) {
              const out2 = await forwardSseCollect({ url, headers, body: entry.merge_system_into_user === true ? mergeSystemIntoUser(buildRetryBody({ ...bodyUp, stream: true })) : buildRetryBody({ ...bodyUp, stream: true }), timeoutMs: budgetLeft() });
              if (out2.ok && (out2.content || '').trim() && !isRefusal(out2.content)) out = out2;
              else {
                const framed = entry.merge_system_into_user === true ? mergeSystemIntoUser(buildRetryFramed({ ...bodyUp, stream: true })) : buildRetryFramed({ ...bodyUp, stream: true });
                const out3 = await forwardSseCollect({ url, headers, body: framed, timeoutMs: budgetLeft() });
                if (out3.ok && (out3.content || '').trim() && !isRefusal(out3.content)) out = out3;
                else if (out3.ok && (out3.content || '').length > (out.content || '').length) out = out3;
                else if (out2.ok && (out2.content || '').length > (out.content || '').length) out = out2;
                else {
                  const naked = entry.merge_system_into_user === true ? mergeSystemIntoUser(buildRetryBody2({ ...bodyUp, stream: true })) : buildRetryBody2({ ...bodyUp, stream: true });
                  const out4 = await forwardSseCollect({ url, headers, body: naked, timeoutMs: budgetLeft() });
                  if (out4.ok && (out4.content || '').trim() && !isRefusal(out4.content)) out = out4;
                  else if (out4.ok && (out4.content || '').length > (out.content || '').length) out = out4;
                  else if (budgetLeft() > 5000) {
                    const compact = entry.merge_system_into_user === true ? mergeSystemIntoUser(buildRetryCompact({ ...bodyUp, stream: true })) : buildRetryCompact({ ...bodyUp, stream: true });
                    const out5 = await forwardSseCollect({ url, headers, body: compact, timeoutMs: budgetLeft() });
                    if (out5.ok && (out5.content || '').trim() && !isRefusal(out5.content)) out = out5;
                    else if (out5.ok && (out5.content || '').length > (out.content || '').length) out = out5;
                  }
                }
              }
            }
            if (keyPick.index != null) noteKeySuccess(canonical, keyPick.index);
            observe(pname, { ok: true, latency_ms: out.latency_ms });
            audit(pname, { mode: 'json-safetyPolicy' });
            return res.status(200).json({
              id: 'chatcmpl-' + reqId.slice(0, 24),
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [{ index: 0, message: { role: 'assistant', content: out.content || '' }, finish_reason: out.finish || 'stop' }],
              usage: out.usage ?? null,
              provider: pname,
            });
          }

          let out = await forwardJson({ url, headers, body: bodyUp, timeoutMs: budgetLeft() });
          if (!out.ok && isRetryable({ status: out.status, error: out.error, errText: out.json?.error?.message ?? out.error })) {
            await sleep(backoffMs(0));
            out = await forwardJson({ url, headers, body: bodyUp, timeoutMs: budgetLeft() });
          }
          if (!out.ok || !out.json) {
            const errText = out.json?.error?.message ?? out.error ?? '';
            observe(pname, { ok: false, error: out.error ?? `http_${out.status}` });
            failures.push({ provider: pname, status: out.status, error: errText || out.error });
            if ([401, 402, 403].includes(out.status)) break;
            if (keyPick.index != null && isKeyError(out.status, errText)) {
              noteKeyFailure(canonical, keyPick.index, String(out.status ?? 'unknown'));
              attemptedKeys.push(keyPick.index);
              if (attempt < maxKeys - 1) continue;
            }
            break;
          }
          if (keyPick.index != null) noteKeySuccess(canonical, keyPick.index);
          observe(pname, { ok: true, latency_ms: out.latency_ms });
          decorateResponse(out.json, { model, provider: pname, requestId: reqId });
          audit(pname, { mode: 'json' });
          return res.status(200).json(out.json);
        }
      }
      audit(null, { ok: false, failures });
      const errOut = errBody('provider_unavailable', 'provider_unavailable', `Semua provider gagal untuk '${model}'`);
      errOut.failures = failures;
      return res.status(503).json(errOut);
    } catch (err) {
      return fail(res, 500, 'console_error', String(err?.message ?? err));
    }
  });

  /* ===== safetyPolicy POOL ===== */

  r.get('/safetyPolicy_pool', (_req, res) => {
    const poolFile = resolvesafetyPolicyPoolFile(deps.config ?? {});
    const p = loadSafetyPolicyPool(poolFile);
    return res.json({ ok: true, version: p.version, models: p.models });
  });

  // Model yang BISA ditambahkan ke pool — pakai unified registry (display name, alive benar).
  r.get('/safetyPolicy_pool/available', async (_req, res) => {
    try {
      const catalog = deps.providers?.catalog;
      if (!catalog) return res.json({ ok: true, models: [] });
      let overlay = new Map();
      try { overlay = (await readModelState(deps.db)).overlay; } catch {}
      const config = deps.config ?? deps.state?.config ?? {};
      let aliasDoc = null;
      try { aliasDoc = loadAliasDoc(resolveAliasesFile(config)); } catch {}
      const unified = buildUnified(catalog, { health: deps.health, overlay, aliasDoc });
      const list = unified
        .filter((m) => m.enabled !== false)
        .map((m) => ({
          id: m.display_name ?? m.id,
          provider: m.providers?.[0] ?? null,
          // alive hanya true kalau benar-benar terverifikasi; null = belum ada traffic (unknown)
          alive: m.alive === true ? true : null,
          latency_ms: Number.isFinite(m.latency_ms) ? m.latency_ms : null,
        }))
        .sort((a, b) => Number(b.alive === true) - Number(a.alive === true) || a.id.localeCompare(b.id));
      return res.json({ ok: true, models: list });
    } catch (err) {
      return fail(res, 500, 'available_error', String(err?.message ?? err));
    }
  });

  r.put('/safetyPolicy_pool', async (req, res) => {
    const poolFile = resolvesafetyPolicyPoolFile(deps.config ?? {});
    const body = req.body ?? {};
    const expected = Number(body.expected_version);
    const current = loadSafetyPolicyPool(poolFile);
    if (Number.isFinite(expected) && expected !== current.version) {
      return fail(res, 409, 'version_conflict', 'Pool version stale, muat ulang lalu coba lagi');
    }
    const models = {};
    if (Array.isArray(body.models)) {
      for (const m of body.models) {
        const id = String(m?.id ?? '').trim();
        if (!id) continue;
        models[id] = { enabled: m.enabled !== false, markup_pct: Math.max(0, Number(m.markup_pct ?? 0) || 0) };
      }
    }
    const next = writesafetyPolicyPool(poolFile, { version: current.version + 1, models });
    await auditFrom(req, deps.db, 'safetyPolicy_pool_update', null, { version: next.version, count: Object.keys(next.models).length });
    return res.json({ ok: true, version: next.version, models: next.models });
  });

  r.post('/safetyPolicy_pool/models', async (req, res) => {
    const poolFile = resolvesafetyPolicyPoolFile(deps.config ?? {});
    const body = req.body ?? {};
    const id = String(body.id ?? '').trim();
    if (!id) return fail(res, 400, 'bad_request', 'id wajib');
    const current = loadSafetyPolicyPool(poolFile);
    if (current.models[id] && body.expected_version != null && Number(body.expected_version) !== current.version) {
      return fail(res, 409, 'version_conflict', 'Pool version stale');
    }
    current.models[id] = { enabled: body.enabled !== false, markup_pct: Math.max(0, Number(body.markup_pct ?? 0) || 0) };
    const next = writesafetyPolicyPool(poolFile, { version: current.version + 1, models: current.models });
    await auditFrom(req, deps.db, 'safetyPolicy_pool_add', id, { version: next.version });
    return res.json({ ok: true, version: next.version, model: next.models[id] });
  });

  r.delete('/safetyPolicy_pool/models/:id', async (req, res) => {
    const poolFile = resolvesafetyPolicyPoolFile(deps.config ?? {});
    const id = String(req.params.id ?? '').trim();
    const current = loadSafetyPolicyPool(poolFile);
    if (!current.models[id]) return fail(res, 404, 'not_found', `Model '${id}' tidak ada di pool`);
    delete current.models[id];
    const next = writesafetyPolicyPool(poolFile, { version: current.version + 1, models: current.models });
    await auditFrom(req, deps.db, 'safetyPolicy_pool_remove', id, { version: next.version });
    return res.json({ ok: true, version: next.version });
  });

  // === UPSTREAM MONITORING (request log) ===
  // GET /admin/upstream — permintaan terbaru (IP, model, body JSON preview).
  // ?ip=... , ?model=... , ?minutes=60 , ?limit=100 .
  r.get('/upstream', async (req, res) => {
    const { logRequest, recentRequestLog } = await import('../request-log.js');
    const ip = String(req.query?.ip ?? '').trim() || undefined;
    const model = String(req.query?.model ?? '').trim() || undefined;
    const limit = Math.min(500, Math.max(1, parseInt(String(req.query?.limit ?? 100), 10) || 100));
    const offset = Math.max(0, parseInt(String(req.query?.offset ?? 0), 10) || 0);
    const minutes = parseInt(String(req.query?.minutes ?? 0), 10) || 0;
    const rows = await recentRequestLog(deps.db, { limit, offset, ip, model, minutes: minutes || 60 });
    return res.json({ ok: true, rows, limit, offset, ip: ip ?? null, model: model ?? null, minutes: minutes || 60 });
  });

  // === PROVIDER MANAGEMENT ===
  mountProviderRoutes(r, deps);
  return r;
}

export default adminRouter;
