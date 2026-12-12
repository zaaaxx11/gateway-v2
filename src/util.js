/**
 * src/util.js — util umum (kontrak tests/helpers.js §util, PLAN §6).
 */

import { randomUUID } from 'node:crypto';

export function uuid() {
  return randomUUID();
}

/** EWMA alpha=0.3; sampel pertama (prev null/undefined) menginisialisasi (Keputusan F). */
export function ewma(prev, next, alpha = 0.3) {
  if (prev === null || prev === undefined) return next;
  return (1 - alpha) * prev + alpha * next;
}

export function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

export function formatIDR(n) {
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0,
  }).format(Number(n) || 0);
}

/** Unix seconds, UTC-based (Date.now() sudah UTC epoch). */
export function nowUnix() {
  return Math.floor(Date.now() / 1000);
}

/** Redact API key dari string log: /sk-.../ -> 'sk-***' */
export function redact(s) {
  if (typeof s !== 'string') return s;
  return s.replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-***');
}

function emit(level, args) {
  const fn = console[level] ?? console.log;
  fn(...args.map((a) => (typeof a === 'string' ? redact(a) : a)));
}

export const logger = {
  info: (...args) => emit('log', args),
  warn: (...args) => emit('warn', args),
  error: (...args) => emit('error', args),
};
