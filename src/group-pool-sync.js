/**
 * src/group-pool-sync.js — GROUP memantau POOL (safetyPolicy).
 *
 * APA: helper `loadGroupsForScope(cfg)` — groupsDoc untuk RESOLUSI SCOPE KEY
 *      (key-scope.keyAllowsModel + listing /v1/models): isi file channel-groups
 *      di-UNION dengan member pool safetyPolicy yang enabled.
 * KENAPA: pool safetyPolicy dikelola lewat UI (POST /admin/safetyPolicy_pool/models),
 *      tapi keanggotaan group 'safetyPolicy' berdiri sendiri di
 *      channel-groups.json — add model lewat UI TIDAK menambah visibilitas
 *      key ber-scope `group:safetyPolicy` di /v1/models. Dua sumber kebenaran
 *      yang harus manual sinkron = bug operasional.
 * KONTRAK: pool (UI) = SSOT penambahan; group file = SUBSET/urutan kurasi +
 *      member legacy yang bukan model pool. Union idempoten, read-only
 *      (nol cache — file dibaca tiap panggil, murah & anti-stale).
 */
import { loadGroupDoc, resolveGroupsFile } from './model-registry.js';
import { loadSafetyPolicyPool } from './safetyPolicyPool.js';

export const safetyPolicy_GROUP_NAME = 'safetyPolicy';

/** Union doc: anggota group safetyPolicy = (group file ∪ pool enabled). Tidak mutasi input. */
export function mergeSafetyPolicyPoolIntoGroups(groupsDoc, poolDoc) {
  if (!groupsDoc || typeof groupsDoc !== 'object' || !groupsDoc.groups) return groupsDoc;
  const poolModels = Object.entries(poolDoc?.models ?? {})
    .filter(([, v]) => v && v.enabled !== false)
    .map(([id]) => String(id));
  if (!poolModels.length) return groupsDoc;

  let key = Object.keys(groupsDoc.groups).find((k) => k.toLowerCase() === safetyPolicy_GROUP_NAME);
  const existing = key ? (groupsDoc.groups[key]?.models ?? []) : [];
  const merged = [...new Set([...existing.map(String), ...poolModels])];

  const next = { ...groupsDoc, groups: { ...groupsDoc.groups } };
  if (key) {
    next.groups[key] = { ...next.groups[key], models: merged };
  } else {
    // group belum ada di file → dibuat dari pool (masih hormati kurasi group lain)
    next.groups[safetyPolicy_GROUP_NAME] = {
      display_name: 'safetyPolicy',
      description: 'auto-merged dari pool safetyPolicy (group belum ada di channel-groups.json)',
      models: merged,
    };
  }
  return next;
}

/** groupsDoc utk SCOPE — selalu segar (file dibaca per panggil). */
export function loadGroupsForScope(cfg = {}) {
  try {
    const gDoc = loadGroupDoc(resolveGroupsFile(cfg));
    const poolDoc = loadSafetyPolicyPool(cfg.safetyPolicyPoolFile || undefined);
    return mergeSafetyPolicyPoolIntoGroups(gDoc, poolDoc);
  } catch {
    return { version: 0, groups: {} }; // fail-closed utk scope? loadGroupDoc gagal -> groups kosong = tolak; sama dgn perilaku lama
  }
}

export default { loadGroupsForScope, mergeSafetyPolicyPoolIntoGroups, safetyPolicy_GROUP_NAME };