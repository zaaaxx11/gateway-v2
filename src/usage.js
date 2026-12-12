/**
 * src/usage.js — estimasi token, kalkulasi biaya, pencatatan usage + debit kuota.
 * Kontrak: tests/helpers.js header §usage ; PLAN §3 (DDL), §6 (cost/quota/rounding).
 */

import { transaction } from './db.js';
import { clamp, nowUnix } from './util.js';
import { platformDebitAmount } from './platform.js';

/** PLAN §6.3: max(1, round(len/3.5)) — Keputusan G. */
export function estimateTokens(text) {
  const len = typeof text === 'string' ? text.length : Number(text) || 0;
  return Math.max(1, Math.round(len / 3.5));
}

export function estimateFromChars({ promptChars = 0, completionChars = 0 } = {}) {
  const prompt_tokens = promptChars > 0 ? estimateTokens(String.fromCharCode(1).repeat(promptChars)) : estimateTokens('');
  const completion_tokens =
    completionChars > 0 ? estimateTokens(String.fromCharCode(1).repeat(completionChars)) : estimateTokens('');
  return { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens };
}

/**
 * PLAN §6 Pembulatan: simpan maksimum 6 DESIMAL untuk nilai >= 1e-4 (praktis cent/micro-cent);
 * nilai yang jauh lebih kecil (mis. 1 token × harga kecil) dibulatkan 6 SIGNIFIKAN
 * supaya tidak menjadi 0 (test #2: 1.23456789e-7 -> 1.23457e-7, bukan 0).
 */
function roundMoney(n) {
  const v = Number(n) || 0;
  if (v === 0) return 0;
  const r12 = Number(v.toFixed(12));
  if (Math.abs(r12 - Number(v.toFixed(6))) < 1e-12) return Number(v.toFixed(6));
  return Number(v.toPrecision(6));
}


/**
 * calcCost({prompt_tokens, completion_tokens, cached_tokens, price_in, price_out, usd_idr})
 * cost_usd = (pt/1e6)*price_in + (ct/1e6)*price_out ; cost_idr = cost_usd*usd_idr.
 * cached_tokens diterima tapi tidak dikurangi dari price_in (belum diuji; ikut spec ringkas).
 */
export function calcCost({
  prompt_tokens = 0,
  completion_tokens = 0,
  price_in = 0,
  price_out = 0,
  usd_idr = 0,
} = {}) {
  const cost_usd = roundMoney((prompt_tokens / 1e6) * price_in + (completion_tokens / 1e6) * price_out);
  const cost_idr = roundMoney(cost_usd * usd_idr);
  return { cost_usd, cost_idr };
}

/**
 * recordUsage(db, o) -> {id, recorded, debited, clamped, remain_usd}
 * SATU transaksi (BEGIN IMMEDIATE via db.js):
 *  1. INSERT usage (request_id UNIQUE -> duplikat throw & rollback seluruh transaksi)
 *  2. UPDATE api_keys: UPDATE remain_usd = remain - debit WHERE remain_usd >= debit
 *     - affected 0 => kurang saldo: clamp debit ke sisa saldo (remain>=0), clamped:true (Keputusan H)
 *  3. UPSERT usage_daily (day UTC dari created_at, model, provider)
 */
export async function recordUsage(
  db,
  {
    user_key_id,
    request_id,
    model,
    provider,
    provider_key = null,
    prompt_tokens = 0,
    completion_tokens = 0,
    cached_tokens = 0,
    total_tokens = prompt_tokens + completion_tokens,
    cost_usd = 0,
    cost_idr = 0,
    latency_ms = 0,
    stream = 0,
    status = 'ok',
    debit = 0,
    created_at = nowUnix(),
    config = undefined,
  } = {},
) {
  // provider_key column is in DDL (db.js / ddl.js) and migration — no per-request ALTER needed.
  // FRAMEWORK v2 §2: mode budget key platform lewat env PLATFORM_BUDGET_SHARED.
  //   true (default) -> debit seperti biasa (saldo bersama terkuras) ;
  //   false          -> key platform TIDAK memotong saldo (debit 0).
  // Dilookup dari tabel (hanya key kind='platform'); kalau tidak ada baris -> debit apa adanya.
  const effectiveDebit = await (async () => {
    const amt = Number(debit) || 0;
    if (amt <= 0) return 0;
    let keyRow = null;
    try {
      keyRow = await db.prepare('SELECT kind FROM api_keys WHERE id = ?').get(user_key_id);
      keyRow = keyRow ?? null;
    } catch {
      keyRow = null;
    }
    return platformDebitAmount({ key: keyRow, config, amount: amt });
  })();
  return await transaction(db, async (d) => {
    const info = await d
      .prepare(
        `INSERT INTO usage (user_key_id, request_id, model, provider, provider_key, prompt_tokens, completion_tokens,
           cached_tokens, total_tokens, cost_usd, cost_idr, latency_ms, stream, status, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        user_key_id,
        request_id,
        model,
        provider,
        provider_key == null ? null : String(provider_key).slice(0, 64),
        prompt_tokens,
        completion_tokens,
        cached_tokens,
        total_tokens,
        cost_usd,
        cost_idr,
        latency_ms,
        stream ? 1 : 0,
        status,
        created_at,
      );
    const id = Number(info.lastInsertRowid);

    const d_amt = Number(effectiveDebit) || 0;
    let debited = false;
    let clamped = false;
    let remain = null;

    if (d_amt > 0) {
      const upd = await d
        .prepare(`UPDATE api_keys SET remain_usd = remain_usd - ? WHERE id = ? AND remain_usd >= ?`)
        .run(d_amt, user_key_id, d_amt);
      if (upd.changes > 0) {
        debited = true;
      } else {
        // Tidak cukup saldo -> clamp: debit sisa saldo saja, tidak pernah negatif.
        clamped = true;
        const cur = await d.prepare('SELECT remain_usd FROM api_keys WHERE id = ?').get(user_key_id);
        if (cur) {
          const take = clamp(cur.remain_usd, 0, d_amt);
          await d.prepare('UPDATE api_keys SET remain_usd = remain_usd - ? WHERE id = ?').run(take, user_key_id);
        }
      }
    }
    const row = await d.prepare('SELECT remain_usd FROM api_keys WHERE id = ?').get(user_key_id);
    remain = row ? Math.max(0, row.remain_usd) : null;

    // Rollup harian — tanggal UTC dari created_at (unix seconds).
    const day = new Date(created_at * 1000).toISOString().slice(0, 10);
    await d.prepare(
      `INSERT INTO usage_daily (day, model, provider, requests, prompt_tokens, completion_tokens, cost_usd, cost_idr)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(day, model, provider) DO UPDATE SET
         requests = usage_daily.requests + excluded.requests,
         prompt_tokens = usage_daily.prompt_tokens + excluded.prompt_tokens,
         completion_tokens = usage_daily.completion_tokens + excluded.completion_tokens,
         cost_usd = usage_daily.cost_usd + excluded.cost_usd,
         cost_idr = usage_daily.cost_idr + excluded.cost_idr`,
    ).run(day, model, provider, 1, prompt_tokens, completion_tokens, cost_usd, cost_idr);

    return { id, recorded: true, debited, clamped, remain_usd: remain };
  });
}

function pct(part, whole) {
  return whole > 0 ? Number((((part / whole) * 100).toFixed(4))) : 0;
}

/**
 * getUsageMe(db, {keyId, since}) -> payload PLAN §4 utk owner key: totals + percent dari kuota,
 * by_model, daily (30 hari terakhir).
 */
export async function getUsageMe(db, { keyId, since = null, days = 30 } = {}) {
  const key = await db.prepare('SELECT id, name, quota_usd, remain_usd, status FROM api_keys WHERE id = ?').get(keyId);
  if (!key) return null;
  const from = since ?? nowUnix() - days * 86400;
  const totals = await db
    .prepare(
      `SELECT COUNT(*) AS requests,
              COALESCE(SUM(prompt_tokens),0) AS prompt_tokens,
              COALESCE(SUM(completion_tokens),0) AS completion_tokens,
              COALESCE(SUM(total_tokens),0) AS total_tokens,
              COALESCE(SUM(cost_usd),0) AS cost_usd,
              COALESCE(SUM(cost_idr),0) AS cost_idr
       FROM usage WHERE user_key_id = ? AND created_at >= ?`,
    )
    .get(keyId, from);
  const by_model = await db
    .prepare(
      `SELECT model, COUNT(*) AS requests,
              COALESCE(SUM(prompt_tokens),0) AS tokens_in,
              COALESCE(SUM(completion_tokens),0) AS tokens_out,
              COALESCE(SUM(total_tokens),0) AS total_tokens,
              COALESCE(SUM(cost_usd),0) AS cost_usd, COALESCE(SUM(cost_idr),0) AS cost_idr
       FROM usage WHERE user_key_id = ? AND created_at >= ? GROUP BY model ORDER BY cost_usd DESC`,
    )
    .all(keyId, from);
  const daily = await db
    .prepare(
      `SELECT date(created_at,'unixepoch') AS day, COUNT(*) AS requests,
              COALESCE(SUM(prompt_tokens),0) AS tokens_in,
              COALESCE(SUM(completion_tokens),0) AS tokens_out,
              COALESCE(SUM(total_tokens),0) AS total_tokens,
              COALESCE(SUM(cost_usd),0) AS cost_usd, COALESCE(SUM(cost_idr),0) AS cost_idr
       FROM usage WHERE user_key_id = ? AND created_at >= ?
       GROUP BY day ORDER BY day`,
    )
    .all(keyId, from);
  return {
    key: { id: key.id, name: key.name, status: key.status },
    quota_usd: key.quota_usd,
    remain_usd: key.remain_usd,
    percent_used: pct(key.quota_usd - key.remain_usd, key.quota_usd),
    totals,
    by_model,
    daily,
  };
}

/**
 * getAdminUsage(db, {days, keyId}) -> payload PLAN §4 utk admin: totals global, by_model, by_provider,
 * daily, top_keys. keyId (opsional) -> scope semua agregasi ke satu api_keys.id.
 */
export async function getAdminUsage(db, { days = 30, keyId = null } = {}) {
  const from = nowUnix() - days * 86400;
  const scope = keyId != null ? ' AND user_key_id = ?' : '';
  const sp = keyId != null ? [from, keyId] : [from];
  const totals = await db
    .prepare(
      `SELECT COUNT(*) AS requests,
              COALESCE(SUM(prompt_tokens),0) AS tokens_in,
              COALESCE(SUM(completion_tokens),0) AS tokens_out,
              COALESCE(SUM(total_tokens),0) AS total_tokens,
              COALESCE(SUM(cost_usd),0) AS cost_usd,
              COALESCE(SUM(cost_idr),0) AS cost_idr
       FROM usage WHERE created_at >= ?${keyId != null ? ' AND user_key_id = ?' : ''}`,
    )
    .get(...sp);
  const by_model = await db
    .prepare(
      `SELECT model, COUNT(*) AS requests,
              COALESCE(SUM(prompt_tokens),0) AS tokens_in,
              COALESCE(SUM(completion_tokens),0) AS tokens_out,
              COALESCE(SUM(total_tokens),0) AS total_tokens,
              COALESCE(SUM(cost_usd),0) AS cost_usd
       FROM usage WHERE created_at >= ?${scope} GROUP BY model ORDER BY cost_usd DESC`,
    )
    .all(...sp);
  const by_provider = await db
    .prepare(
      `SELECT provider, COUNT(*) AS requests,
              COALESCE(SUM(prompt_tokens),0) AS tokens_in,
              COALESCE(SUM(completion_tokens),0) AS tokens_out,
              COALESCE(SUM(total_tokens),0) AS total_tokens,
              COALESCE(SUM(cost_usd),0) AS cost_usd
       FROM usage WHERE created_at >= ?${scope} GROUP BY provider ORDER BY cost_usd DESC`,
    )
    .all(...sp);
  const by_provider_key = await db
    .prepare(
      `SELECT provider, provider_key AS key, COUNT(*) AS requests,
              COALESCE(SUM(prompt_tokens),0) AS tokens_in,
              COALESCE(SUM(completion_tokens),0) AS tokens_out,
              COALESCE(SUM(total_tokens),0) AS total_tokens,
              COALESCE(SUM(cost_usd),0) AS cost_usd
       FROM usage WHERE created_at >= ?${scope} AND provider_key IS NOT NULL
       GROUP BY provider, provider_key ORDER BY cost_usd DESC`,
    )
    .all(...sp);
  const daily = await db
    .prepare(
      `SELECT date(created_at,'unixepoch') AS day, COUNT(*) AS requests,
              COALESCE(SUM(prompt_tokens),0) AS tokens_in,
              COALESCE(SUM(completion_tokens),0) AS tokens_out,
              COALESCE(SUM(total_tokens),0) AS total_tokens, COALESCE(SUM(cost_usd),0) AS cost_usd,
              COALESCE(SUM(cost_idr),0) AS cost_idr
       FROM usage WHERE created_at >= ?${scope} GROUP BY day ORDER BY day`,
    )
    .all(...sp);
  const top_keys = (
    await db
      .prepare(
        `SELECT k.id AS key_id, k.name, k.key_preview, COUNT(u.id) AS requests,
              COALESCE(SUM(u.cost_usd),0) AS cost_usd,
              COALESCE(SUM(u.prompt_tokens),0) AS tokens_in,
              COALESCE(SUM(u.completion_tokens),0) AS tokens_out,
              COALESCE(SUM(u.total_tokens),0) AS total_tokens
       FROM usage u JOIN api_keys k ON k.id = u.user_key_id
       WHERE u.created_at >= ?${keyId != null ? ' AND u.user_key_id = ?' : ''} GROUP BY k.id ORDER BY cost_usd DESC LIMIT 10`,
      )
      .all(...sp)
  ).map((row) => ({ ...row, key_preview: `...${String(row.key_preview ?? '').slice(-4)}` }));
  const grand = await db.prepare(`SELECT COALESCE(SUM(cost_usd),0) AS cost_usd FROM usage`).get();
  return {
    window_days: days,
    totals: { ...totals, percent_of_all_time: pct(totals.cost_usd, grand.cost_usd) },
    by_model,
    by_provider,
    by_provider_key,
    daily,
    top_keys,
  };
}
