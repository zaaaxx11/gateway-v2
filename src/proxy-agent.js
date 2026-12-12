/**
 * src/proxy-agent.js — dispatcher proxy per-request untuk upstream fetch.
 * Dipakai src/proxy.js: header internal 'x-gateway-proxy' (disuntikkan
 * src/routes/v1.js dari providers.json kolom proxy_url saat provider punya
 * proxy_url + acakan di bawah proxy_ratio) → dispatcher di sini.
 *
 * Cache instance per URL (reuse koneksi; ProxyAgent bawa connection pool).
 * URL invalid/kosong → throw (pemanggil sudah dalam try/catch → dispatcher
 * dibiarkan undefined = direct).
 */
import { ProxyAgent } from 'undici';

const cache = new Map(); // url -> ProxyAgent

function isValid(u) {
  try {
    const p = new URL(u);
    return p.protocol === 'http:' || p.protocol === 'https:';
  } catch {
    return false;
  }
}

export function createProxyAgent(url) {
  const u = String(url ?? '');
  if (!u || !isValid(u)) throw new Error(`proxy-agent: url tidak valid: ${u.slice(0, 12)}...`);
  let ag = cache.get(u);
  if (!ag) {
    ag = new ProxyAgent(u);
    cache.set(u, ag);
  }
  return ag;
}

export function __resetProxyAgentCache() {
  for (const ag of cache.values()) {
    try { ag.destroy?.(); } catch {}
  }
  cache.clear();
}