/**
 * src/stats.js — Statistik ringkas: jendela waktu, ranking provider, retensi logs,
 * dan sinkronisasi harga dari OpenRouter.
 *
 * Kontrak:
 *  - pruneUsage(db, maxRows)      : retensi logs — simpan maksimal `maxRows` baris usage (auto-hapus tertua).
 *  - getStatsSummary(db)          : jendela today / 7d / 30d / all-time (requests, tokens_in, tokens_out, cost).
 *  - getProviderRanking(db, {limit}): provider paling sering dipakai + model per provider (urut).
 *  - syncOpenRouterPrices(db)     : tarik harga dari https://openrouter.ai/api/v1/models → tabel pricing.
 *
 * Catatan SQL: ditulis gaya SQLite dan otomatis diterjemahkan oleh src/store/pg/compat.js
 * (unixepoch(), date(x,'unixepoch')) sehingga jalan di kedua backend.
 */

import { nowUnix } from './util.js';

const DAY = 86400;

/* ------------------------------------------------------------------ retensi logs */

/**
 * pruneUsage(db, {maxRows=5000}) — simpan hanya `maxRows` baris usage terbaru.
 * Menghapus baris tertua (created_at ASC, id ASC). Aman dipanggil tiap request (murah).
 * Return {deleted}. Non-fatal: pemanggil boleh mengabaikan error.
 */
export async function pruneUsage(db, { maxRows = 5000 } = {}) {
  const cap = Math.max(1, Number(maxRows) || 5000);
  const row = await db.prepare('SELECT COUNT(*) AS n FROM usage').get();
  const n = Number(row?.n ?? 0);
  if (n <= cap) return { deleted: 0, total: n };
  const over = n - cap;
  // Hapus `over` baris tertua. Dialek-aman: subselect id.
  await db
    .prepare(
      `DELETE FROM usage WHERE id IN (
         SELECT id FROM usage ORDER BY created_at ASC, id ASC LIMIT ?
       )`,
    )
    .run(over);
  return { deleted: over, total: cap };
}

/* ------------------------------------------------------------------ jendela waktu */

/**
 * getStatsSummary(db) -> { windows: {today, d7, d30, all}, generated_at }
 * Setiap jendela: {requests, tokens_in, tokens_out, total_tokens, cost_usd, cost_idr}
 * tokens_in  = SUM(prompt_tokens)   (token masuk / input)
 * tokens_out = SUM(completion_tokens) (token keluar / output)
 * "today" = sejak 00:00 UTC hari ini.
 */
export async function getStatsSummary(db) {
  const now = nowUnix();
  const todayStart = Math.floor(now / DAY) * DAY; // 00:00 UTC
  const today = new Date(todayStart * 1000).toISOString().slice(0, 10);
  const d7start = new Date((now - 7 * DAY) * 1000).toISOString().slice(0, 10);
  const d30start = new Date((now - 30 * DAY) * 1000).toISOString().slice(0, 10);

  // ── KUMULATIF dari usage_daily (TIDAK dipangkas) → total request terus naik tanpa batas ──
  const aggOne = async (fromDay) => {
    const r = await db
      .prepare(
        `SELECT COALESCE(SUM(requests),0)          AS requests,
                COALESCE(SUM(prompt_tokens),0)     AS tokens_in,
                COALESCE(SUM(completion_tokens),0) AS tokens_out,
                COALESCE(SUM(prompt_tokens),0) + COALESCE(SUM(completion_tokens),0) AS total_tokens,
                COALESCE(SUM(cost_usd),0)          AS cost_usd,
                COALESCE(SUM(cost_idr),0)          AS cost_idr
         FROM usage_daily WHERE day >= ?`,
      )
      .get(fromDay);
    return {
      requests: Number(r?.requests ?? 0),
      tokens_in: Number(r?.tokens_in ?? 0),
      tokens_out: Number(r?.tokens_out ?? 0),
      total_tokens: Number(r?.total_tokens ?? 0),
      cost_usd: Number(r?.cost_usd ?? 0),
      cost_idr: Number(r?.cost_idr ?? 0),
    };
  };
  const out = {
    today: await aggOne(today),
    d7: await aggOne(d7start),
    d30: await aggOne(d30start),
    all: await aggOne('0000-00-00'),
  };

  // Baris detail tersimpan (retensi cap 5000) — untuk indikator "logs"
  const cnt = await db.prepare('SELECT COUNT(*) AS n FROM usage').get();
  return { windows: out, usage_rows: Number(cnt?.n ?? 0), generated_at: now };
}

/* ------------------------------------------------------------------ ranking provider */

/**
 * getProviderRanking(db, {limit=20}) -> array provider urut dari yang PALING SERING dipakai.
 * Tiap entri: {rank, provider, requests, tokens_in, tokens_out, total_tokens, cost_usd,
 *              success, fail, success_rate, models:[{model, requests, tokens, cost_usd}]}
 */
export async function getProviderRanking(db, { limit = 20 } = {}) {
  const n = Math.min(Math.max(Number(limit) || 20, 1), 200);
  // KUMULATIF dari usage_daily (tidak dipangkas) → ranking stabil, request terus naik.
  const rows = await db
    .prepare(
      `SELECT provider,
              COALESCE(SUM(requests),0)          AS requests,
              COALESCE(SUM(prompt_tokens),0)     AS tokens_in,
              COALESCE(SUM(completion_tokens),0) AS tokens_out,
              COALESCE(SUM(prompt_tokens),0) + COALESCE(SUM(completion_tokens),0) AS total_tokens,
              COALESCE(SUM(cost_usd),0)          AS cost_usd
       FROM usage_daily GROUP BY provider ORDER BY requests DESC, total_tokens DESC LIMIT ?`,
    )
    .all(n);

  const out = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    const models = await db
      .prepare(
        `SELECT model,
                COALESCE(SUM(requests),0)          AS requests,
                COALESCE(SUM(prompt_tokens),0)     AS tokens_in,
                COALESCE(SUM(completion_tokens),0) AS tokens_out,
                COALESCE(SUM(prompt_tokens),0) + COALESCE(SUM(completion_tokens),0) AS total_tokens,
                COALESCE(SUM(cost_usd),0)          AS cost_usd
         FROM usage_daily WHERE provider = ? GROUP BY model ORDER BY requests DESC LIMIT 50`,
      )
      .all(r.provider);
    // success rate dari baris detail (kalau masih tersedia dalam 5000 log)
    const sr = await db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN LOWER(COALESCE(status,'ok')) IN ('ok','estimated') THEN 1 ELSE 0 END) AS ok
         FROM usage WHERE provider = ?`,
      )
      .get(r.provider);
    const requests = Number(r.requests ?? 0);
    const tot = Number(sr?.total ?? 0);
    const ok = Number(sr?.ok ?? 0);
    out.push({
      rank: i + 1,
      provider: r.provider,
      requests,
      tokens_in: Number(r.tokens_in ?? 0),
      tokens_out: Number(r.tokens_out ?? 0),
      total_tokens: Number(r.total_tokens ?? 0),
      cost_usd: Number(r.cost_usd ?? 0),
      success: ok,
      fail: Math.max(0, tot - ok),
      success_rate: tot > 0 ? Number(((ok / tot) * 100).toFixed(2)) : null,
      models: models.map((m) => ({
        model: m.model,
        requests: Number(m.requests ?? 0),
        tokens_in: Number(m.tokens_in ?? 0),
        tokens_out: Number(m.tokens_out ?? 0),
        total_tokens: Number(m.total_tokens ?? 0),
        cost_usd: Number(m.cost_usd ?? 0),
      })),
    });
  }
  return out;
}

/* ------------------------------------------------------------------ harga (OpenRouter) */

/** Normalisasi nama model untuk pencocokan harga: buang prefix vendor & tag :free. */
function normModel(s) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/^[a-z0-9_.-]+\//, '')   // buang "vendor/"
    .replace(/:free$/, '')
    .replace(/\s+/g, '')
    .trim();
}

/**
 * syncOpenRouterPrices(db, {fetchImpl=fetch}) -> {fetched, matched, updated, models, at}
 * Tarik katalog OpenRouter (gratis, tanpa API key) → cocokkan per NAMA model ke tabel pricing.
 * Hanya baris yang cocok yang di-update; model tanpa harga OpenRouter dibiarkan (0 tetap 0).
 * Return ringkasan; throw hanya kalau request gagal total.
 */
export async function syncOpenRouterPrices(db, { fetchImpl = fetch, timeoutMs = 20000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let payload;
  try {
    const res = await fetchImpl('https://openrouter.ai/api/v1/models', {
      signal: ctrl.signal,
      headers: { accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`openrouter HTTP ${res.status}`);
    payload = await res.json();
  } finally {
    clearTimeout(timer);
  }
  const list = Array.isArray(payload?.data) ? payload.data : [];
  // index harga by normModel — 2 pass: nama tanpa ':' dulu (lebih umum), varian ':batch'/':free' hanya jika belum ada.
  const priceBy = new Map();
  const addPrice = (id, p) => {
    const pin = Number(p?.prompt ?? 0) * 1e6;      // per-token → per-1M
    const pout = Number(p?.completion ?? 0) * 1e6;
    if (!id || !Number.isFinite(pin) || !Number.isFinite(pout)) return;
    if (pin <= 0 && pout <= 0) return;
    priceBy.set(normModel(id), { pin, pout, src: id });
  };
  for (const m of list) if (!String(m?.id ?? '').includes(':')) addPrice(m?.id ?? m?.name, m?.pricing);
  for (const m of list) {
    const id = String(m?.id ?? '');
    if (id.includes(':') && !priceBy.has(normModel(id))) addPrice(id, m?.pricing);
  }

  // Ambil semua baris pricing + SEMUA pasangan (provider, model) yang benar-benar terpakai di usage.
  // Tujuannya: model dengan nama asli di usage (mis. "deepseek-v4.1-flash") tetap dapat harga
  // walau di tabel pricing namanya berbeda (mis. "deepseek-v4.1-flash:free").
  const pricingRows = (await db.prepare('SELECT provider, model FROM pricing').all()) || [];
  const usedPairs = (await db.prepare('SELECT DISTINCT provider, model FROM usage').all()) || [];
  const targets = new Map(); // "provider::model" -> {provider, model}
  for (const r of pricingRows) targets.set(`${r.provider}::${r.model}`, { provider: r.provider, model: r.model });
  for (const r of usedPairs) {
    if (r?.provider == null || r?.model == null) continue;
    targets.set(`${r.provider}::${r.model}`, { provider: r.provider, model: r.model });
  }

  let matched = 0;
  // Hindari ON CONFLICT: compat layer PG menambah "RETURNING id" yang tidak ada di tabel pricing.
  const upd = db.prepare(
    'UPDATE pricing SET price_in_usd_per_1m = ?, price_out_usd_per_1m = ?, updated_at = unixepoch() WHERE provider = ? AND model = ?',
  );
  const ins = db.prepare(
    'INSERT INTO pricing(provider, model, price_in_usd_per_1m, price_out_usd_per_1m, updated_at) VALUES(?,?,?,?,unixepoch())',
  );
  // provider asli tiap model terpakai (untuk 'auto merge' pricing ↔ usage)
  const provOf = new Map();
  const provRows = (await db.prepare('SELECT DISTINCT model, provider FROM usage').all()) || [];
  for (const r of provRows) if (!provOf.has(normModel(r.model))) provOf.set(normModel(r.model), r.provider);

  for (const [, t] of targets) {
    const p = priceBy.get(normModel(t.model));
    if (!p) continue;
    const res = await upd.run(p.pin, p.pout, t.provider, t.model);
    const changed = Number(res?.changes ?? res?.rowCount ?? 0);
    if (!changed) {
      try {
        await ins.run(t.provider, t.model, p.pin, p.pout);
      } catch { /* balapan unik — abaikan */ }
    }
    matched += 1;
  }
  return {
    fetched: list.length,
    matched,
    models: [...targets.values()].map((t) => t.model).slice(0, 200),
    at: nowUnix(),
  };
}

/* ------------------------------------------------------------------ backfill biaya */

/**
 * backfillCosts(db) -> {updated}
 * "Auto merge": setelah harga tersedia, hitung ulang cost_usd/cost_idr untuk baris usage
 * yang harganya 0 TAPI tokennya > 0 dan modelnya sudah punya harga di tabel pricing.
 * Idempoten — baris yang sudah berbiaya tidak disentuh.
 */
export async function backfillCosts(db) {
  const rows = await db
    .prepare(
      `SELECT u.id, u.model, u.provider, u.prompt_tokens, u.completion_tokens
       FROM usage u
       WHERE COALESCE(u.cost_usd,0) = 0 AND COALESCE(u.total_tokens,0) > 0`,
    )
    .all();
  if (!rows?.length) return { updated: 0 };
  const rates = await db.prepare('SELECT usd_idr FROM rates WHERE id = 1').get();
  const usdIdr = Number(rates?.usd_idr ?? 0) || 0;

  // Index harga SEKALI (normalisasi nama: buang vendor/ , suffix :free/:batch, spasi).
  const allPrices = (await db.prepare('SELECT provider, model, price_in_usd_per_1m AS pin, price_out_usd_per_1m AS pout FROM pricing').all()) || [];
  const byNorm = new Map();       // normModel -> {pin,pout}
  const byExact = new Map();      // provider::model -> {pin,pout}
  for (const p of allPrices) {
    const pin = Number(p.pin), pout = Number(p.pout);
    if (!(pin > 0) && !(pout > 0)) continue;   // -1000000 / 0 = belum berharga
    byExact.set(`${p.provider}::${p.model}`, { pin, pout });
    const k = normModel(p.model);
    if (!byNorm.has(k)) byNorm.set(k, { pin, pout });
  }

  let updated = 0;
  const upd = db.prepare('UPDATE usage SET cost_usd = ?, cost_idr = ? WHERE id = ?');
  for (const r of rows) {
    // 1) exact (provider+model) → 2) normalisasi nama (lintas provider)
    const price = byExact.get(`${r.provider}::${r.model}`) || byNorm.get(normModel(r.model));
    if (!price) continue;
    const cost_usd =
      (Number(r.prompt_tokens) / 1e6) * price.pin + (Number(r.completion_tokens) / 1e6) * price.pout;
    if (cost_usd > 0) {
      await upd.run(cost_usd, cost_usd * usdIdr, r.id);
      updated += 1;
    }
  }

  // ── Sinkron juga ke usage_daily (sumber total kumulatif) ──
  // Hitung ulang cost per (day, provider, model) dari token yang tercatat di usage_daily,
  // supaya total kumulatif & ranking provider ikut berbiaya setelah harga masuk.
  let dailyUpdated = 0;
  try {
    const daily = (await db
      .prepare('SELECT day, provider, model, prompt_tokens, completion_tokens, cost_usd FROM usage_daily')
      .all()) || [];
    const updDaily = db.prepare('UPDATE usage_daily SET cost_usd = ?, cost_idr = ? WHERE day = ? AND provider = ? AND model = ?');
    for (const d of daily) {
      const price = byExact.get(`${d.provider}::${d.model}`) || byNorm.get(normModel(d.model));
      if (!price) continue;
      const c = (Number(d.prompt_tokens) / 1e6) * price.pin + (Number(d.completion_tokens) / 1e6) * price.pout;
      if (c > 0 && Math.abs(c - Number(d.cost_usd ?? 0)) > 1e-12) {
        await updDaily.run(c, c * usdIdr, d.day, d.provider, d.model);
        dailyUpdated += 1;
      }
    }
  } catch { /* usage_daily mungkin belum ada di DB lama */ }

  return { updated, daily_updated: dailyUpdated };
}

/**
 * Usage per-model untuk 3 jendela: hari ini ('day'), 7 hari ('d7'), 30 hari ('d30').
 * Sumber = usage_daily (kumulatif, tidak dipangkas). Di luar 30 hari → tidak dihitung (reset).
 */
export async function getModelUsageWindows(db) {
  const DAYS = 86400;
  const rows =
    (await db
      .prepare(
        `SELECT day, provider, model,
                COALESCE(requests,0)          AS requests,
                COALESCE(prompt_tokens,0)     AS tokens_in,
                COALESCE(completion_tokens,0) AS tokens_out,
                COALESCE(prompt_tokens,0) + COALESCE(completion_tokens,0) AS total_tokens,
                COALESCE(cost_usd,0)          AS cost_usd
         FROM usage_daily`,
      )
      .all()) || [];

  const dayStr = (offset) =>
    new Date((Math.floor(Date.now() / 1000) - offset * DAYS) * 1000).toISOString().slice(0, 10);
  const bounds = { day: dayStr(0), d7: dayStr(7), d30: dayStr(30) };

  const out = {};
  for (const key of ['day', 'd7', 'd30']) {
    const from = bounds[key];
    const acc = new Map();
    for (const r of rows) {
      if (String(r.day) < from) continue;               // lebih lama dari jendela → reset (tidak dihitung)
      const m = acc.get(r.model) || { model: r.model, requests: 0, tokens_in: 0, tokens_out: 0, tokens: 0, cost_usd: 0, providers: new Set() };
      m.requests += Number(r.requests ?? 0);
      m.tokens_in += Number(r.tokens_in ?? 0);
      m.tokens_out += Number(r.tokens_out ?? 0);
      m.tokens += Number(r.total_tokens ?? 0);
      m.cost_usd += Number(r.cost_usd ?? 0);
      if (r.provider) m.providers.add(r.provider);
      acc.set(r.model, m);
    }
    const models = [...acc.values()]
      .map((m) => ({ model: m.model, requests: m.requests, tokens_in: m.tokens_in, tokens_out: m.tokens_out, tokens: m.tokens, cost_usd: m.cost_usd, providers: [...m.providers] }))
      .sort((a, b) => b.requests - a.requests)
      .slice(0, 60);
    out[key] = {
      label: key === 'day' ? 'Hari ini' : key === 'd7' ? '7 Hari' : '30 Hari',
      from,
      models,
      total: {
        requests: models.reduce((s, m) => s + m.requests, 0),
        tokens_in: models.reduce((s, m) => s + m.tokens_in, 0),
        tokens_out: models.reduce((s, m) => s + m.tokens_out, 0),
        tokens: models.reduce((s, m) => s + m.tokens, 0),
        cost_usd: models.reduce((s, m) => s + m.cost_usd, 0),
      },
    };
  }
  return { windows: out, generated_at: Math.floor(Date.now() / 1000) };
}

export default { pruneUsage, getStatsSummary, getProviderRanking, syncOpenRouterPrices, backfillCosts, getModelUsageWindows };