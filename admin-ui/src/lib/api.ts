/**
 * Gateway API client — Axios pre-configured with HttpOnly session cookie.
 *
 * - Base URL RELATIF (''): SPA disajikan Express gateway pada origin yang sama,
 *   jadi semua request /admin/* langsung ke gateway tanpa proxy/CORS.
 * - Auth sekarang SESSION COOKIE HttpOnly (gw_admin_session) yang di-set oleh
 *   POST /admin/session. withCredentials:true -> cookie ikim otomatis di
 *   SETIAP request; TIDAK ada lagi key di localStorage (tak bisa dibaca JS).
 * - Response 401/403 -> session dianggap mati, redirect ke /login.
 */

import axios from 'axios'

const GATEWAY_BASE = import.meta.env.VITE_GATEWAY_URL || ''

export const ADMIN_KEY_STORAGE = 'gw-admin-key'

const api = axios.create({
  baseURL: GATEWAY_BASE,
  timeout: 30000,
  headers: { 'Content-Type': 'application/json' },
  // Session cookie HttpOnly dikirim browser otomatis pada same-origin.
  withCredentials: true,
})

/**
 * Login admin: tukar key -> session cookie HttpOnly (set oleh server).
 * Key HANYA dikirim sekali di body POST ini, tidak pernah disimpan.
 */
export async function loginWithSession(key: string): Promise<void> {
  await api.post('/admin/session', { key })
}

/** Logout: minta server menghapus session cookie (DELETE /admin/session). */
export async function logoutSession(): Promise<void> {
  try {
    await api.delete('/admin/session')
  } catch {
    /* cookie tetap di-clear server-side; kegagalan jaringan tak penting */
  }
}

// Handle auth errors: session mati -> back to login
api.interceptors.response.use(
  (res) => res,
  (err) => {
    if (err?.response?.status === 401 || err?.response?.status === 403) {
      if (!window.location.pathname.startsWith('/login')) {
        window.location.assign('/login')
      }
    }
    return Promise.reject(err)
  },
)

/**
 * Sesi hidup? HttpOnly = tak bisa dibaca dari JS; cek ringan ke
 * GET /admin/status (200 = cookie sesi valid, 403 = perlu login lagi).
 */
export async function hasSession(): Promise<boolean> {
  try {
    await api.get('/admin/status')
    return true
  } catch {
    return false
  }
}

/**
 * Check if an admin key is stored. Dengan session cookie hal ini tak
 * terdetek dari JS — pemanggil lama harus pakai hasSession() (async).
 */
export function isAuthenticated(): boolean {
  return false
}

/**
 * Simpan admin key — DEPRECATED. Flow baru TIDAK menyimpan key di client;
 * key hanya transit lewat POST /admin/session (HttpOnly cookie hasilnya).
 */
export function setAdminKey(key: string): void {
  void key
}

/** Clear auth state (localStorage lama + arahkan ke login) */
export function clearAuth(): void {
  localStorage.removeItem(ADMIN_KEY_STORAGE)
}

/** Error message helper untuk gateway {error:{code,message}} shape */
export function errMessage(e: unknown, fallback = 'Request gagal'): string {
  const ax = e as { response?: { data?: { error?: { message?: string }; message?: string } }; message?: string }
  return ax?.response?.data?.error?.message ?? ax?.response?.data?.message ?? ax?.message ?? fallback
}

/** Nomor aman: null/undefined/NaN → fallback (null-guard wajib untuk data gateway) */
export function num(v: unknown, fallback = 0): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

export default api