/**
 * src/channel-groups.js — curated channel groups (Pro = 30 best).
 * Group channel, under group Pro: deepseek v4.1-flash, muse, dan yang terbaik.
 * v1/models ?group=Pro -> 30 only; per-apikey group via ?group or header x-group.
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let cache = null;

function loadRaw(file = join(ROOT, 'config', 'channel-groups.json')) {
  try {
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch { return null; }
}

export function loadGroups(file) {
  if (cache && !file) return cache;
  const target = file ? join(ROOT, file) : join(ROOT, 'config', 'channel-groups.json');
  const raw = loadRaw(target);
  if (!raw || !raw.groups) {
    cache = { version: 0, groups: {} };
    return cache;
  }
  cache = { version: raw.version ?? 1, description: raw.description ?? '', groups: raw.groups };
  return cache;
}
export function reloadGroups() { cache = null; return loadGroups(); }

export function getGroup(name) {
  const g = loadGroups();
  if (!name) return null;
  const key = String(name).trim();
  // case-insensitive
  for (const [k, v] of Object.entries(g.groups)) {
    if (k.toLowerCase() === key.toLowerCase()) return { name: k, ...v };
  }
  return null;
}

/** Filter data array (from GET /models) to group. Returns filtered array. */
export function filterByGroup(data, groupName) {
  const grp = getGroup(groupName);
  if (!grp) return data;
  const allow = new Set((grp.models ?? []).map(String));
  const providerFilter = grp.provider ? String(grp.provider).toLowerCase() : null;
  // max 30 strict
  const max = Number(grp.max_models) || 30;
  let filtered = data.filter(m => allow.has(m.id));
  // also allow tolerate :free/-free variants?
  if (!filtered.length) {
    // try canonical tolerant: strip :free/-free and match
    const strip = (s) => String(s).replace(/[:-]free$/i, '');
    filtered = data.filter(m => allow.has(strip(m.id)) || [...allow].some(a => strip(a) === strip(m.id)));
  }
  if (providerFilter) {
    // if group has provider, prefer that provider but keep cross-provider if missing
    const byProvider = filtered.filter(m => String(m.provider).toLowerCase() === providerFilter);
    if (byProvider.length) filtered = byProvider;
  }
  // enforce max
  if (filtered.length > max) filtered = filtered.slice(0, max);
  // sort by group's model order
  const order = new Map((grp.models ?? []).map((id, i) => [id, i]));
  filtered.sort((a,b) => {
    const ai = order.has(a.id) ? order.get(a.id) : 999;
    const bi = order.has(b.id) ? order.get(b.id) : 999;
    if (ai!==bi) return ai-bi;
    return a.id.localeCompare(b.id);
  });
  return filtered;
}

export function listGroups() {
  const g = loadGroups();
  return Object.keys(g.groups);
}

export default { loadGroups, getGroup, filterByGroup, listGroups, reloadGroups };
