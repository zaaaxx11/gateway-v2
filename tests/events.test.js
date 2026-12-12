/**
 * tests/events.test.js — Realtime SSE + reachability + pricing (PLAN models-realtime §1/§2).
 *   - GET /admin/events : SSE. Frame pertama `event: snapshot`, lalu delta `model_status`, ping.
 *   - Auth: tanpa x-admin-key -> 403 (requireAdmin).
 *   - GET /admin/models/reachability -> { models:[ModelStatus...] } (event bus cache).
 *   - PUT /admin/models/pricing -> upsert tabel pricing + emit event 'pricing'.
 *   - GET /admin/models/pricing -> { byModel:{'prov/model':{price_in,price_out}} }.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { aggregateModelStatus } from '../src/model-status.js';
import { tempDb, closeAll, TEST_ADMIN_KEY, TEST_HMAC_SECRET } from './helpers.js';

const CFG = { ADMIN_KEY: TEST_ADMIN_KEY, HMAC_SECRET: TEST_HMAC_SECRET, PORT: 0, DB_BACKEND: 'sqlite' };

function fakeHealth() {
  const models = [
    { id: 'm1', provider: 'pA', status: 'alive', alive: true, latency_ms: 120, last_error: null, last_check_at: 0 },
    { id: 'm2', provider: 'pA', status: 'dead', alive: false, latency_ms: null, last_error: 'http_500', last_check_at: 0 },
  ];
  return {
    getModels: () => models,
    stateFor: (n) => models.find((m) => m.provider === n) ?? { status: 'unknown', latency_ms: null, last_error: null },
    getStatus: () => ({ status: 'unknown', alive: false }),
    sync: () => {},
  };
}

function makeApp() {
  const { db } = tempDb();
  const config = loadConfig(CFG);
  const deps = { db, config, providers: { list: [] }, health: fakeHealth(), events: null };
  const app = createApp(deps);
  return { deps, app };
}

describe('Realtime SSE + reachability + pricing', () => {
  test('GET /admin/events streams snapshot then a model_status delta; 403 tanpa key', async (t) => {
    const { deps, app } = makeApp();
    const server = createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    const noKey = await fetch(`${base}/admin/events`);
    assert.equal(noKey.status, 403);
    await noKey.body?.cancel?.();

    const res = await fetch(`${base}/admin/events`, { headers: { 'x-admin-key': TEST_ADMIN_KEY } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const frames = [];
    const waiters = [];
    const pump = (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) !== -1) {
          frames.push(buf.slice(0, i));
          buf = buf.slice(i + 2);
          if (waiters.length) waiters.shift()();
        }
      }
    })();
    const waitFrames = async (target, ms = 4000) => {
      const start = Date.now();
      while (frames.length < target) {
        if (Date.now() - start > ms) throw new Error(`timeout menunggu frame ${target}; got ${JSON.stringify(frames)}`);
        await new Promise((r) => waiters.length ? waiters.push(r) : setTimeout(r, 10));
      }
    };
    const dataOf = (name) => {
      const f = frames.find((x) => x.startsWith(`event: ${name}`));
      assert.ok(f, `frame '${name}' tak ada: ${JSON.stringify(frames)}`);
      return JSON.parse(f.split('\n').find((l) => l.startsWith('data: ')).slice(6));
    };

    await waitFrames(1);
    assert.match(frames[0], /event: snapshot/);

    deps.events.publish('model_status', { models: aggregateModelStatus({ health: deps.health }) });
    await waitFrames(2);
    const ms = dataOf('model_status');
    assert.ok(Array.isArray(ms.models));
    const m2 = ms.models.find((x) => x.id === 'm2');
    assert.equal(m2.reachable, false);
    assert.equal(m2.last_error, 'http_500');
    const m1 = ms.models.find((x) => x.id === 'm1');
    assert.equal(m1.reachable, true);
    assert.deepEqual(m1.providers, ['pA']);

    await reader.cancel();
    await pump.catch?.(() => {});
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    t.after(closeAll);
  });

  test('GET /admin/models/reachability + PUT/GET /admin/models/pricing persist', async (t) => {
    const { deps, app } = makeApp();
    const server = createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const admin = (path, init = {}) =>
      fetch(`${base}${path}`, {
        ...init,
        headers: { 'x-admin-key': TEST_ADMIN_KEY, 'content-type': 'application/json', ...(init.headers || {}) },
      });

    const reach = await (await admin('/admin/models/reachability')).json();
    assert.ok(Array.isArray(reach.models));

    const put = await admin('/admin/models/pricing', {
      method: 'PUT',
      body: JSON.stringify({ models: [{ provider: 'pA', model: 'm1', price_in: 1.5, price_out: 2.5 }] }),
    });
    assert.equal(put.status, 200);
    const pj = await put.json();
    assert.equal(pj.ok, true);
    assert.equal(pj.count, 1);

    const snap = deps.events.snapshot();
    assert.deepEqual(snap.pricing.byModel['pA/m1'], { price_in: 1.5, price_out: 2.5 });

    const got = await (await admin('/admin/models/pricing')).json();
    assert.deepEqual(got.byModel['pA/m1'], { price_in: 1.5, price_out: 2.5 });

    // DB benar-benar persist (bukan cuma cache)
    const rows = deps.db.prepare("SELECT price_in_usd_per_1m, price_out_usd_per_1m FROM pricing WHERE provider='pA' AND model='m1'").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].price_in_usd_per_1m, 1.5);
    assert.equal(rows[0].price_out_usd_per_1m, 2.5);

    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    t.after(closeAll);
  });
});
