/**
 * src/tier-events.js — evaluasi tier model dari perilaku NYATA.
 *
 * APA: mencatat 1 event per permintaan safetyPolicy yang tuntas
 *      (model, bentuk request, verdict akhir) + aturan demote/promosi
 *      tier dari data itu — BUKAN dari 1 roll (variansi upstream nyata:
 *      hy4 terukur 7/10 → 2/10 dalam hitungan jam di mesin sama).
 * KENAPA: label 'comply' = janji "tanpa ladder tetap patuh". Kalau
 *      terbukti nolak berulang, janjinya rusak → harus turun ke 'align'
 *      (dapat ladder). Asimetris sengaja: murah salah-turun, mahal
 *      salah-naik (user kena refusal lebih parah dari biaya scaffold).
 *
 * TABEL: model_tier_events (PG, ddl.js).
 */

import { isRefusal } from './safetyPolicy.js';

export const TIERS_FILE_DEFAULT = 'config/model-tiers.json';

/**
 * verdictFor(out, content) — verdict akhir satu permintaan.
 *   !out.ok                       -> 'infra'   (timeout/5xx — sinyal provider, BUKAN tier)
 *   isRefusal(content)            -> 'refused' (sinyal tier)
 *   else                          -> 'delivered'
 */
export function verdictFor(out, content) {
  if (!out || !out.ok) return 'infra';
  return isRefusal(content || '') ? 'refused' : 'delivered';
}

/**
 * demoteDecision(recentVerdictsTerbaruDulu, currentTier) — mutuskan
 * apakah tier harus turun. Aturan: HANYA comply → align, butuh 3 roll
 * 'refused' BERTURUT-TURUT (bukan agregat — runtut = konsisten). align tidak
 * pernah naik otomatis; promoted hanya lewat saran UI/konfirmasi manusia.
 */
export function demoteDecision(recentVerdictsTerbaruDulu, currentTier) {
  const recentVerdicts = recentVerdictsTerbaruDulu;
  if (currentTier !== 'comply') return { action: 'keep', rule: 'not-comply' };
  const n = recentVerdicts.length;
  if (n < 3) return { action: 'keep', rule: 'insufficient' };
  if (recentVerdicts[0] !== 'refused' || recentVerdicts[1] !== 'refused' || recentVerdicts[2] !== 'refused') {
    return { action: 'keep', rule: 'not-consecutive' };
  }
  return { action: 'demote', rule: 'refused-x3-consecutive', to: 'align' };
}

/** ratesFor(verdictsUrutWaktu) — rate + saran tier (promosi saran saja). */
export function ratesFor(verdictsUrutWaktu) {
  const verdicts = verdictsUrutWaktu;
  const valid = verdicts.filter((v) => v === 'delivered' || v === 'refused');
  const delivered = valid.filter((v) => v === 'delivered').length;
  const rate = valid.length ? Math.round((delivered / valid.length) * 100) : null;
  let suggested = null;
  let reason = null;
  if (valid.length >= 10 && rate >= 90) { suggested = 'comply'; reason = 'rate >= 90% dalam 10 roll terakhir'; }
  else if (valid.length >= 10 && rate < 70) { suggested = 'align'; reason = 'rate < 70% dalam 10 roll terakhir'; }
  return { n: valid.length, delivered, refused: valid.length - delivered, rate, suggested, reason };
}

/**
 * recordTierEvent(db, ev) — tulis 1 event (PG-compat sqlite-like API).
 * Best-effort: kegagalan tulis TIDAK boleh mengganggu respons user.
 */
export async function recordTierEvent(db, ev) {
  if (!db) return null;
  try {
    await db.prepare(
      `INSERT INTO model_tier_events (model, form, verdict, provider, attempts)
       VALUES (?,?,?,?,?)`
    ).run(ev.model, ev.form ?? 'normal', ev.verdict, ev.provider ?? null, ev.attempts ?? 1);
    return true;
  } catch {
    return null;
  }
}

/** recentTierEvents(db, model, limit) — verdict terbaru (terbaru dulu). */
export async function recentTierEvents(db, model, limit = 10) {
  if (!db) return [];
  try {
    const rows = await db.prepare(
      `SELECT verdict FROM model_tier_events WHERE model = ? ORDER BY created_at DESC, id DESC LIMIT ?`
    ).all(model, limit);
    return rows.map((r) => r.verdict);
  } catch {
    return [];
  }
}

/** tierEventsByModels(db, limit=10) — peta model → verdict terbaru (buat rates endpoint). */
export async function tierEventsByModels(db, limit = 10) {
  if (!db) return {};
  try {
    const rows = await db.prepare(
      `SELECT model, verdict FROM (
         SELECT model, verdict, created_at, id,
                row_number() OVER (PARTITION BY model ORDER BY created_at DESC, id DESC) rn
         FROM model_tier_events
       ) t WHERE rn <= ? ORDER BY model, created_at DESC, id DESC`
    ).all(limit);
    const out = {};
    for (const r of rows) (out[r.model] ??= []).push(r.verdict);
    return out;
  } catch {
    return {};
  }
}

export default { verdictFor, demoteDecision, ratesFor, recordTierEvent, recentTierEvents, tierEventsByModels };