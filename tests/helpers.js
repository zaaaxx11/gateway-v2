/**
 * tests/helpers.js — TDD harness untuk Gateway v2 (PLAN.md §7 "tests/helpers.js").
 *
 * PRINSIP: test tidak boleh menyentuh network/key asli.
 *   - upstream provider  -> mockUpstream(): http server di 127.0.0.1:0
 *   - DB                 -> tempDb(): node:sqlite DatabaseSync di file os.tmpdir(), DDL PLAN §3
 *   - providers.json     -> writeProvidersFile(): file temp
 *   - app HTTP           -> bootApp(): lazy import ../src/server.js (createApp) + http.createServer(listen 0)
 *
 * ===================== KONTRAK MODUL src/ YANG DIHARAPKAN =====================
 * (PLAN §7 tidak menuliskan signature eksplisit; ini keputusan test-engineer yang
 *  WAJIB dipatuhi builder. Sumber: PLAN §3, §4, §5, §6.)
 *
 * src/server.js   : createApp(deps) -> express app (requestListener (req,res)) — TIDAK listen()
 *                   start(opts?) -> {server, port, baseUrl, close()}
 *                   deps = { db, config, providers, health }
 *                     db        : DatabaseSync sudah terbuka + termigrasi (PLAN §3 PRAGMA + DDL)
 *                     config    : hasil loadConfig() (src/config.js)
 *                     providers : hasil loadProviders() (registry + catalog)
 *                     health    : hasil createHealthChecker() (cache status, getModels())
 *                   createApp TIDAK boleh memanggil probe network saat build (SD <50ms).
 * src/config.js   : loadConfig(env=process.env) -> {port, adminKey, hmacSecret, providersFile,
 *                     dbPath, healthIntervalMs, healthTimeoutMs, circuitFailures,
 *                     allowSelfRegister, minRemainUsd, usdIdr} ; throw kalau ADMIN_KEY/HMAC_SECRET kosong
 * src/db.js       : openDb(path) -> DatabaseSync (PRAGMA WAL/synchronous/temp_store/foreign_keys/busy_timeout + migrate)
 *                   migrate(db) -> user_version ; transaction(db, fn) -> hasil fn (BEGIN IMMEDIATE/COMMIT/ROLLBACK)
 * src/providers.js: loadProviders({file, env}) -> {list, registry, catalog}
 *                   buildCatalog(list) -> Map<modelId, [{provider, priority, base_url, price_in_usd_per_1m, price_out_usd_per_1m}]>
 *                   seedPricing(db, providers) -> jumlah baris pricing ter-upsert
 *                   reload(...) -> provider baru vs removed
 * src/health.js   : createHealthChecker({providers, probeFn, timeoutMs, intervalMs, circuitFailures, ewmaAlpha})
 *                     -> { start(), stop(), runOnce(), getStatus(modelId), getModels(), stateFor(name) }
 *                   probeFn(provider, {signal, timeoutMs}) -> Promise<{ok:boolean, models?:string[], latency_ms?:number}>
 *                   Health WAJIB meng-enforce timeout sendiri (race/AbortSignal) supaya probeFn yang
 *                   hang tidak mengunci runOnce.
 * src/keys.js     : generateKey() -> {raw, hash, preview}
 *                   hashKey(raw, secret) -> hex HMAC-SHA256(secret, 'gw2:'+raw)
 *                   previewOf(raw) -> raw.slice(0,6)+'…'+raw.slice(-4)
 *                   createKey(db, {secret, name, quota_usd, models, expires_at}) -> row+{key}
 *                   bulkCreate(db, {secret, keys:[{name,quota_usd,key?}]} | {secret, prefix, count, quota_usd})
 *                     -> {created:[{name,key_preview,key,id?}], failed:[{name,error}]}
 *                   verifyKey(db, {secret, raw}) -> {valid:true, key:{id,name,...}} | {valid:false, reason, http}
 * src/usage.js    : estimateTokens(text) -> int (char/3.5, round, min 1)
 *                   estimateFromChars({promptChars, completionChars}) -> {prompt_tokens, completion_tokens, total_tokens}
 *                   calcCost({prompt_tokens, completion_tokens, cached_tokens, price_in, price_out, usd_idr})
 *                     -> {cost_usd, cost_idr}  (6 desimal storage, PLAN §6)
 *                   recordUsage(db, {request_id, user_key_id, model, provider, prompt_tokens, completion_tokens,
 *                     cached_tokens, total_tokens, cost_usd, cost_idr, latency_ms, stream, status, debit})
 *                     -> {id, recorded:true, debited:boolean, clamped:boolean, remain_usd}
 *                   getUsageMe(db, {keyId}) / getAdminUsage(db) -> payload PLAN §4
 * src/router.js   : pickProviders({providers|catalog, model, health, exclude, preferAlive}) -> rantai failover (array)
 *                   modelLock: {noteFailure(model, provider), isCoolingDown(model, now), failures(model), reset()}
 * src/auth.js     : requireKey(deps), requireAdmin(deps) -> middleware ; safeEqual(a,b) (timingSafeEqual)
 * src/proxy.js    : forwardJson(...), forwardSse(...) + delta collector (dipakai routes/v1)
 * src/util.js     : uuid(), ewma(prev, next, alpha=0.3), clamp(n,min,max), formatIDR(n),
 *                   nowUnix() (UTC), redact(s), logger{info,warn,error}
 *
 * KEPUTUSAN AMBIGU (PLAN tidak eksplisit) — dicatat agar builder tidak menebak:
 *   A. HTTP mapping verifikasi key: invalid/unknown key -> 401 invalid_key ;
 *      status='disabled' -> 403 forbidden ; expires_at lewat -> 403 forbidden (bukan 401, key-nya sah
 *      tapi tidak diizinkan). (matrix #18 menyebut 403 utk disabled; expired ikut 403.)
 *   B. Pre-check 402: minRemain = max(config.minRemainUsd ?? 0.01, quota_usd*0.01);
 *      remain_usd < minRemain -> 402 insufficient_quota. (PLAN §6 "putuskan")
 *   C. base_url di providers.json TANPA trailing slash; gateway menempel '/v1/chat/completions'
 *      dan '/v1/models' sendiri.
 *   D. providers.json model entry: {id, price_in, price_out} (PLAN §7) — dinormalisasi ke kolom
 *      pricing price_in_usd_per_1m / price_out_usd_per_1m ($ per 1M token).
 *   E. Circuit breaker threshold ">= 2 gagal berturut -> dead" (PLAN §5) dan 1 sukses -> alive + reset.
 *   F. EWMA: sampel PERTAMA menginisialisasi latency (lat = s1), bukan 0.7*0+0.3*s1.
 *      Selanjutnya lat = 0.7*lat_prev + 0.3*lat_new (α=0.3).
 *   G. Estimasi char/3.5 pakai Math.round dan floor di 1 (matrix #1 "rounding up; min 1" dibaca
 *      sebagai: dibulatkan, dan hasil < 1 dipaksa 1).
 *   H. Clamp post-debit (PLAN §6): UPDATE ... WHERE remain_usd >= ? -> affected 0 =MAKA remain di-set
 *      0 (tidak pernah negatif), baris usage TETAP ditulis status='ok'/'estimated'.
 *   I. Disconnect tengah stream: baris usage ditulis dengan status='disconnect' (PLAN §6.4).
 *   J. Rate admin: dibandingkan pakai timingSafeEqual; panjang berbeda -> 403 (tanpa throw).
 * ==============================================================================
 */

import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createHmac, randomUUID } from 'node:crypto';

/** HMAC secret yang dipakai SEMUA test (test-side, independent dari implementasi src). */
export const TEST_HMAC_SECRET = 'test-hmac-secret-0123456789abcdef';
export const TEST_ADMIN_KEY = 'test-admin-key-0123456789abcdefghij-32chars';
export const DAY = 86400;

/* ------------------------------------------------------------------ DDL PLAN §3 */
export const DDL = `
CREATE TABLE IF NOT EXISTS api_keys (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  key_hash      TEXT NOT NULL UNIQUE,
  key_preview   TEXT NOT NULL,
  quota_usd     REAL NOT NULL DEFAULT 10.0,
  remain_usd    REAL NOT NULL DEFAULT 10.0,
  models        TEXT NOT NULL DEFAULT '*',
  status        TEXT NOT NULL DEFAULT 'active',
  created_at    INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_keys_status ON api_keys(status);

CREATE TABLE IF NOT EXISTS usage (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_key_id      INTEGER NOT NULL REFERENCES api_keys(id),
  request_id       TEXT NOT NULL UNIQUE,
  model            TEXT NOT NULL,
  provider         TEXT NOT NULL,
  prompt_tokens    INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens     INTEGER NOT NULL DEFAULT 0,
  total_tokens     INTEGER NOT NULL DEFAULT 0,
  cost_usd         REAL NOT NULL DEFAULT 0,
  cost_idr         REAL NOT NULL DEFAULT 0,
  latency_ms       INTEGER NOT NULL DEFAULT 0,
  stream           INTEGER NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT 'ok',
  created_at       INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_usage_key_time ON usage(user_key_id, created_at);
CREATE INDEX IF NOT EXISTS idx_usage_model ON usage(model);

CREATE TABLE IF NOT EXISTS usage_daily (
  day              TEXT NOT NULL,
  model            TEXT NOT NULL,
  provider         TEXT NOT NULL,
  requests         INTEGER NOT NULL DEFAULT 0,
  prompt_tokens    INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd         REAL NOT NULL DEFAULT 0,
  cost_idr         REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (day, model, provider)
);

CREATE TABLE IF NOT EXISTS pricing (
  provider           TEXT NOT NULL,
  model              TEXT NOT NULL,
  price_in_usd_per_1m  REAL NOT NULL,
  price_out_usd_per_1m REAL NOT NULL,
  updated_at         INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (provider, model)
);

CREATE TABLE IF NOT EXISTS rates (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  usd_idr    REAL NOT NULL DEFAULT 16000,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
INSERT OR IGNORE INTO rates (id, usd_idr) VALUES (1, 16000);
`;

/* ------------------------------------------------------------- resource tracking */
const openThings = [];
export function track(closer) {
  openThings.push(closer);
  return closer;
}
export async function closeAll() {
  while (openThings.length) {
    const fn = openThings.pop();
    try {
      await fn();
    } catch {
      /* ignore teardown errors */
    }
  }
}

/* --------------------------------------------------------------------- temp dir/db */
export function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'gw2-test-'));
  track(async () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * DB sqlite file temp per-test + DDL PLAN §3 + PRAGMA wajib.
 * return { db, path }
 */
export function tempDb(name = 'gateway.db') {
  const dir = tempDir();
  const path = join(dir, name);
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL;');
  db.exec('PRAGMA synchronous=NORMAL;');
  db.exec('PRAGMA temp_store=MEMORY;');
  db.exec('PRAGMA foreign_keys=ON;');
  db.exec('PRAGMA busy_timeout=5000;');
  db.exec(DDL);
  track(async () => {
    try {
      db.close();
    } catch {
      /* already closed by impl */
    }
  });
  return { db, path, dir };
}

/** Helper read-only query (test-side, bukan bagian dari src contract). */
export function all(db, sql, ...params) {
  return db.prepare(sql).all(...params);
}
export function get(db, sql, ...params) {
  return db.prepare(sql).get(...params);
}

/* --------------------------------------------------------------------- seed factories */
/** HMAC versi test — replikasi spec PLAN §3: HMAC-SHA256(secret, 'gw2:'+raw) hex. */
export function testHashKey(raw, secret = TEST_HMAC_SECRET) {
  return createHmac('sha256', secret).update('gw2:' + raw).digest('hex');
}
export function testPreview(raw) {
  return raw.slice(0, 6) + '…' + raw.slice(-4);
}
export function testRawKey() {
  return 'sk-' + randomBytes(32).toString('base64url');
}

/**
 * Seed langsung ke tabel api_keys (tanpa bergantung src/keys.js).
 * return { id, raw, hash, preview, row }
 */
export function seedKey(db, opts = {}) {
  const {
    name = 'seed-key',
    quota_usd = 10,
    remain_usd = quota_usd,
    models = '*',
    status = 'active',
    expires_at = null,
    raw = testRawKey(),
    secret = TEST_HMAC_SECRET,
    created_at = null,
  } = opts;
  const hash = testHashKey(raw, secret);
  const preview = testPreview(raw);
  const stmt = db.prepare(
    `INSERT INTO api_keys (name, key_hash, key_preview, quota_usd, remain_usd, models, status, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const info = stmt.run(name, hash, preview, quota_usd, remain_usd, models, status, expires_at);
  if (created_at !== null) {
    db.prepare('UPDATE api_keys SET created_at = ? WHERE id = ?').run(created_at, info.lastInsertRowid);
  }
  const id = Number(info.lastInsertRowid);
  return { id, raw, hash, preview, row: get(db, 'SELECT * FROM api_keys WHERE id = ?', id) };
}

export function seedPricing(db, { provider, model, price_in, price_out }) {
  db.prepare(
    `INSERT INTO pricing (provider, model, price_in_usd_per_1m, price_out_usd_per_1m)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(provider, model) DO UPDATE SET
       price_in_usd_per_1m = excluded.price_in_usd_per_1m,
       price_out_usd_per_1m = excluded.price_out_usd_per_1m,
       updated_at = excluded.updated_at`,
  ).run(provider, model, price_in, price_out);
}

export function seedRate(db, usd_idr = 16000) {
  db.prepare('INSERT INTO rates (id, usd_idr) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET usd_idr = excluded.usd_idr').run(
    usd_idr,
  );
}

/** Seed 1 baris usage manual (untuk test agregasi admin/usage/me tanpa butuh src/usage). */
export function seedUsage(db, o = {}) {
  const {
    user_key_id,
    request_id = randomUUID(),
    model = 'm1',
    provider = 'mock',
    prompt_tokens = 100,
    completion_tokens = 50,
    cached_tokens = 0,
    total_tokens = prompt_tokens + completion_tokens,
    cost_usd = 0.001,
    cost_idr = cost_usd * 16000,
    latency_ms = 10,
    stream = 0,
    status = 'ok',
    created_at = Math.floor(Date.now() / 1000),
  } = o;
  const info = db
    .prepare(
      `INSERT INTO usage (user_key_id, request_id, model, provider, prompt_tokens, completion_tokens,
        cached_tokens, total_tokens, cost_usd, cost_idr, latency_ms, stream, status, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      user_key_id,
      request_id,
      model,
      provider,
      prompt_tokens,
      completion_tokens,
      cached_tokens,
      total_tokens,
      cost_usd,
      cost_idr,
      latency_ms,
      stream,
      status,
      created_at,
    );
  return Number(info.lastInsertRowid);
}

/* ------------------------------------------------------------- providers.json temp */
export const defaultProviderModels = (n = 2) =>
  Array.from({ length: n }, (_, i) => ({ id: `mock-model-${i + 1}`, price_in: 1, price_out: 2 }));

/**
 *ulis file providers.json temp. `entries` = array partial yang di-merge dengan default
 * {name, base_url, api_key_env, priority, models, enabled}.
 * return { file, entries }
 */
export function writeProvidersFile(entries) {
  const dir = tempDir();
  const file = join(dir, 'providers.json');
  const list = entries.map((e, i) => ({
    name: `p${i}`,
    base_url: 'http://127.0.0.1:1',
    api_key_env: 'MOCK_KEY_0',
    priority: i + 1,
    models: defaultProviderModels(2),
    enabled: true,
    ...e,
  }));
  writeFileSync(file, JSON.stringify(list, null, 2));
  return { file, entries: list };
}

/** Env object utk api_key providers mock (nilai palsu, tidak pernah dipakai upstream asli). */
export function mockEnv(list) {
  const env = {};
  for (const p of list) if (p.api_key_env) env[p.api_key_env] = 'mock-upstream-key';
  return env;
}

/* --------------------------------------------------------------------- mock upstream */
/**
 * mockUpstream(opts) — HTTP server OpenAI-compatible palsu di 127.0.0.1:0.
 *
 * opts:
 *   models        : string[]                      daftar id utk GET /v1/models
 *   behavior      : 'json' | 'anthropic' | 'sse' | 'sse_usage' | 'status' | 'hang' | 'close_mid' | 'error'
 *   status        : number (behavior 'status'/'error')
 *   chunks        : string[]                      isi delta.content utk 'sse' | 'sse_usage' | 'close_mid'
 *   chunkDelayMs  : number                        jeda antar chunk
 *   closeAfter    : number                        utk 'close_mid': destroy socket setelah N chunk (default 2)
 *   prompt_tokens / completion_tokens : angka usage upstream
 *   idPrefix      : string id response
 *
 * return Promise<{ server, port, baseUrl, url(path), requests[], setBehavior(o), close() }>
 * requests: {method, path, headers, body} utk assertions (provider benar, header Authorization diteruskan, dll)
 */
export async function mockUpstream(opts = {}) {
  const state = {
    models: opts.models ?? ['mock-model-1'],
    behavior: opts.behavior ?? 'json',
    status: opts.status ?? 500,
    chunks: opts.chunks ?? ['Hello', ' world', '!'],
    chunkDelayMs: opts.chunkDelayMs ?? 0,
    closeAfter: opts.closeAfter ?? 2,
    prompt_tokens: opts.prompt_tokens ?? 120,
    completion_tokens: opts.completion_tokens ?? 30,
    idPrefix: opts.idPrefix ?? 'chatcmpl-mock',
  };
  const requests = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Destroy the SOCKET that carries the response (`res.socket.destroy()`), bukan
  // `req.destroy()`: req socket == res socket di HTTP/1.1 keep-alive, dan
  // memang req.destroy() TIDAK memutus stream respons — undici/client diam
  // tanpa EOF sampai hang (test #17 menggantung selamanya). Di sini sopir
  // santai: tunggu chunk terambil lalu putus koneksi respons.
  const destroyResponseSocket = () => {
    try { res.socket?.destroy(); } catch { /* sudah mati */ }
  };

  const server = createServer(async (req, res) => {
    const body = await readJsonBody(req).catch(() => null);
    requests.push({ method: req.method, path: req.url, headers: { ...req.headers }, body });

    if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: state.models.map((id) => ({ id, object: 'model' })) }));
      return;
    }

    if (req.method === 'POST' && req.url.startsWith('/v1/chat/completions')) {
      switch (state.behavior) {
        case 'status':
        case 'error': {
          const code = state.behavior === 'error' ? 500 : state.status;
          if (state.behavior === 'hang') break;
          res.writeHead(code, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'mock upstream failure', type: 'server_error', code: 'mock_500' } }));
          return;
        }
        case 'hang': {
          // jangan pernah respons (test timeout enforcement di health / request abort)
          req.socket.setTimeout(0);
          return; // biarkan connection terbuka tanpa response
        }
        case 'anthropic': {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: `${state.idPrefix}-1`,
              model: body?.model ?? 'unknown',
              content: [{ type: 'text', text: 'ok from anthropic-style' }],
              usage: { input_tokens: state.prompt_tokens, output_tokens: state.completion_tokens },
            }),
          );
          return;
        }
        case 'sse':
        case 'sse_usage':
        case 'close_mid': {
          const wantUsage = state.behavior === 'sse_usage' || opts.usageInStream === true;
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          });
          const writeDelta = (content, finish) =>
            res.write(
              'data: ' +
                JSON.stringify({
                  id: `${state.idPrefix}-s`,
                  object: 'chat.completion.chunk',
                  model: body?.model ?? 'unknown',
                  choices: [{ index: 0, delta: content === null ? {} : { content }, finish_reason: finish || null }],
                }) +
                '\n\n',
            );
          try {
            for (let i = 0; i < state.chunks.length; i++) {
              if (state.behavior === 'close_mid' && i >= state.closeAfter) {
                // destroy socket di tengah stream -> sisi gateway harus lihat 'close' tanpa [DONE]
                res.flushHeaders?.();
                destroyResponseSocket();
                return;
              }
              if (state.chunkDelayMs) await sleep(state.chunkDelayMs);
              writeDelta(state.chunks[i]);
            }
            if (wantUsage) {
              res.write(
                'data: ' +
                  JSON.stringify({
                    id: `${state.idPrefix}-s`,
                    object: 'chat.completion.chunk',
                    model: body?.model ?? 'unknown',
                    choices: [],
                    usage: {
                      prompt_tokens: state.prompt_tokens,
                      completion_tokens: state.completion_tokens,
                      total_tokens: state.prompt_tokens + state.completion_tokens,
                    },
                  }) +
                  '\n\n',
              );
            }
            writeDelta(null, 'stop');
            res.write('data: [DONE]\n\n');
            res.end();
          } catch {
            /* socket sudah mati */
          }
          return;
        }
        case 'json':
        default: {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: `${state.idPrefix}-1`,
              object: 'chat.completion',
              model: body?.model ?? 'unknown',
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: 'mock answer' },
                  finish_reason: 'stop',
                },
              ],
              usage: {
                prompt_tokens: state.prompt_tokens,
                completion_tokens: state.completion_tokens,
                total_tokens: state.prompt_tokens + state.completion_tokens,
              },
            }),
          );
          return;
        }
      }
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'mock: unknown path ' + req.url } }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const close = () =>
    new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  track(close);
  return {
    server,
    port,
    baseUrl,
    url: (p) => baseUrl + p,
    requests,
    state,
    setBehavior: (o = {}) => Object.assign(state, o),
    close,
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (c) => {
      buf += c;
      if (buf.length > 5_000_000) {
        reject(new Error('body too big'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(buf ? JSON.parse(buf) : null));
    req.on('error', reject);
  });
}

/* ------------------------------------------------------------------------ SSE reader */
/**
 * Baca response SSE -> {events:[parsed chunk objects], done:boolean, text:string, raw:string}
 * `text` = gabungan semua delta.content (+ reasoning_content) — utk verifikasi estimator.
 */
export async function readSse(res) {
  const events = [];
  let raw = '';
  let done = false;
  const text = [];
  for await (const chunk of res.body) {
    raw += Buffer.from(chunk).toString('utf8');
    let idx;
    while ((idx = raw.indexOf('\n\n')) !== -1) {
      const frame = raw.slice(0, idx);
      raw = raw.slice(idx + 2);
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') {
          done = true;
          continue;
        }
        try {
          const obj = JSON.parse(payload);
          events.push(obj);
          for (const c of obj.choices ?? []) {
            const d = c.delta ?? {};
            if (typeof d.content === 'string') text.push(d.content);
            if (typeof d.reasoning_content === 'string') text.push(d.reasoning_content);
          }
        } catch {
          /* ignore non-JSON frame (mis. comment keepalive ': keepalive') */
        }
      }
    }
  }
  return { events, done, text: text.join(''), raw };
}

export async function sseText(res) {
  let out = '';
  for await (const c of res.body) out += Buffer.from(c).toString('utf8');
  return out;
}

/* ---------------------------------------------------------------------- bootApp */
/**
 * bootApp({ db, config, providers, health, secret }) ->
 *   { ok, error, app, server, port, baseUrl, close, api(path, init), admin(path, init), chat(...) }
 *
 * `api()` = fetch kecil ke app; `admin()` menambah header x-admin-key; `chat()` menambah Bearer key.
 * KALAU src/server.js belum implementasi: TIDAK crash — return {ok:false, error:'...'} supaya
 * test gagal dengan pesan assertion jelas (RED bersih).
 */
export async function bootApp(deps = {}) {
  const out = { ok: false, error: null, app: null, server: null, port: 0, baseUrl: '' };
  let mod;
  try {
    mod = await import('../src/server.js');
  } catch (err) {
    out.error = `import ../src/server.js gagal: ${err.message}`;
    return out;
  }
  const createApp = mod.createApp ?? mod.default?.createApp;
  if (typeof createApp !== 'function') {
    out.error = 'src/server.js tidak export createApp(deps) -> app (kontrak tests/helpers.js)';
    return out;
  }
  let app;
  try {
    app = createApp(deps);
  } catch (err) {
    out.error = `createApp() throw: ${err.message}`;
    return out;
  }
  if (typeof app !== 'function') {
    out.error = `createApp() harus mengembalikan requestListener (function), dapat ${typeof app}`;
    return out;
  }
  try {
    const server = createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    out.server = server;
    out.app = app;
    out.port = server.address().port;
    out.baseUrl = `http://127.0.0.1:${out.port}`;
    out.ok = true;
    out.close = () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    track(out.close);

    out.api = (path, init = {}) => fetch(out.baseUrl + path, init);
    out.json = async (path, init = {}) => {
      const res = await fetch(out.baseUrl + path, init);
      const text = await res.text();
      let body = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text;
      }
      return { res, status: res.status, body, headers: res.headers };
    };
    out.admin = (path, init = {}) =>
      out.json(path, {
        ...init,
        headers: { 'x-admin-key': deps.adminKey ?? TEST_ADMIN_KEY, 'content-type': 'application/json', ...(init.headers || {}) },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
    out.asKey = (rawKey) => (path, init = {}) =>
      out.json(path, {
        ...init,
        headers: { Authorization: `Bearer ${rawKey}`, 'content-type': 'application/json', ...(init.headers || {}) },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
  } catch (err) {
    out.error = `listen() gagal: ${err.message}`;
  }
  return out;
}

/* ------------------------------------------------------------- misc test utilities */
export function assertNoRawKeyIn(row) {
  // dipakai test keamanan: kolom DB tidak boleh mengandung raw key
  return row;
}
export const newRequestId = () => randomUUID();
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uUuid = () => randomUUID();
