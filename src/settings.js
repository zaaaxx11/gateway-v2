/**
 * src/settings.js — key-value store gateway-wide (gw2.settings table).
 * Untuk konfigurasi yang bisa diubah-ubah tanpa restart: rpm_limit, dll.
 */

/** Baca satu setting; fallback jika belum ada barisnya. */
export async function getGatewaySetting(db, key, fallback = null) {
  if (!db) return fallback;
  try {
    const row = await db.prepare?.('SELECT value FROM gw2.settings WHERE key = ?')?.get?.(String(key));
    if (row && row.value != null) return row.value;
  } catch { /* best-effort */ }
  return fallback;
}

/** Tulis satu setting (upsert); return true jika sukses. */
export async function setGatewaySetting(db, key, value) {
  if (!db) return false;
  const k = String(key); const v = String(value ?? '');
  try {
    await db.prepare(`INSERT INTO gw2.settings (key, value, updated_at) VALUES (?,?,unixepoch()) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=unixepoch()`)
      .run(k, v);
    return true;
  } catch {
    try { await db.prepare('UPDATE gw2.settings SET value=?,updated_at=unixepoch() WHERE key=?').run(v, k); } catch { /* empty */ }
    try { await db.prepare('INSERT OR IGNORE INTO gw2.settings(key,value,updated_at) VALUES(?,?,unixepoch())').run(k, v); } catch { /* empty */ }
    return false;
  }
}

/** Semua setting saat ini (untuk tampilan admin). */
export async function allGatewaySettings(db) {
  if (!db) return {};
  try {
    const rows = await db.prepare?.('SELECT key, value, updated_at FROM gw2.settings ORDER BY key')?.all?.() ?? [];
    return Object.fromEntries(rows.map(r => [r.key, { value: r.value, updated_at: r.updated_at }]));
  } catch { return {}; }
}

/** Parse integer setting, dgn rentang validasi opsional. */
export async function getIntSetting(db, key, fallback = 0, min = 1, max = 10000) {
  const raw = await getGatewaySetting(db, key);
  if (raw == null) return fallback;
  const n = parseInt(String(raw), 10);
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return n;
}