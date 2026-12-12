import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalOf, stripFreeSuffix, baseId, aliasesOf, resolveEntries, filterDisplay, loadAliases } from '../src/model-alias.js';
import { buildCatalog } from '../src/providers.js';

describe('T-ALIA STRICT version + -free tolerate', () => {
  test('stripFreeSuffix only trailing :free/-free, case-insensitive', () => {
    assert.equal(stripFreeSuffix('deepseek-v4.1-flash:free'), 'deepseek-v4.1-flash');
    assert.equal(stripFreeSuffix('deepseek-v4.1-flash-free'), 'deepseek-v4.1-flash');
    assert.equal(stripFreeSuffix('deepseek-v4.1-flash-FREE'), 'deepseek-v4.1-flash');
    assert.equal(stripFreeSuffix('deepseek-v4.1-flash'), 'deepseek-v4.1-flash');
    assert.equal(stripFreeSuffix('kimi-k3-FREE'), 'kimi-k3');
    assert.equal(stripFreeSuffix('free-model'), 'free-model'); // not trailing :free
  });

  test('canonicalOf strict: v4 != v4.1', () => {
    assert.equal(canonicalOf('deepseek-v4.1-flash:free'), 'deepseek-v4.1-flash');
    assert.equal(canonicalOf('deepseek-v4.1-flash-free'), 'deepseek-v4.1-flash');
    assert.equal(canonicalOf('deepseek-v4.1-flash'), 'deepseek-v4.1-flash');
    assert.equal(canonicalOf('deepseek-v4-flash:free'), 'deepseek-v4-flash');
    assert.equal(canonicalOf('deepseek-v4-flash-free'), 'deepseek-v4-flash');
    assert.equal(canonicalOf('deepseek-v4-flash'), 'deepseek-v4-flash');
    assert.notEqual(canonicalOf('deepseek-v4-flash-free'), 'deepseek-v4.1-flash');
    assert.notEqual(canonicalOf('deepseek-v4.1-flash-free'), 'deepseek-v4-flash');
    assert.equal(canonicalOf('unknown-model'), 'unknown-model');
  });

  test('aliasesOf returns canonical + aliases', () => {
    const a = aliasesOf('deepseek-v4.1-flash');
    assert.ok(a.includes('deepseek-v4.1-flash'));
    assert.ok(a.includes('deepseek-v4.1-flash:free'));
  });

  test('resolveEntries multi-route strict: v4.1 -> 3 providers, v4 separate', () => {
    // Build a tiny catalog with 3 providers for same canonical
    const list = [
      { name: 'provider-x', base_url: 'https://provider-x.com', priority: 10, enabled: true, api_keys: ['sk-k'], models: [{ id: 'deepseek-v4.1-flash-free' }, { id: 'deepseek-v4-flash-free' }] },
      { name: 'tbh-free', base_url: 'https://provider-x.ai', priority: 5, enabled: true, api_keys: ['thk'], models: [{ id: 'deepseek-v4.1-flash:free' }, { id: 'deepseek-v4-flash:free' }] },
      { name: 'provider-x', base_url: 'https://provider-x.my.id', priority: 2, enabled: true, api_keys: ['mdfk'], models: [{ id: 'deepseek-v4.1-flash' }] },
    ];
    const catalog = buildCatalog(list);
    const r41 = resolveEntries(catalog, 'deepseek-v4.1-flash');
    assert.equal(r41.length, 3, 'v4.1 should have 3 routes (provider-x, tbh, provider-x)');
    assert.ok(r41.every((e) => e.canonical === 'deepseek-v4.1-flash'));
    assert.ok(!r41.some((e) => e.upstream_id.includes('deepseek-v4-flash-free') && e.upstream_id === 'deepseek-v4-flash-free'));
    // v4 separate
    const r4 = resolveEntries(catalog, 'deepseek-v4-flash');
    assert.equal(r4.length, 2, 'v4 should have 2 routes, not merged to v4.1');
    assert.ok(r4.every((e) => e.canonical === 'deepseek-v4-flash'));
    // cross check: v4 route not in v4.1 aggregation
    const ids41 = new Set(r41.map((e) => e.upstream_id));
    assert.ok(!ids41.has('deepseek-v4-flash-free'));
    assert.ok(!ids41.has('deepseek-v4-flash:free'));
  });

  test('filterDisplay alias dedup + passthrough non-alias keeps per-provider', () => {
    const fake = [
      { id: 'deepseek-v4.1-flash:free', provider: 'tbh-free', alive: true, latency_ms: 120, status: 'alive' },
      { id: 'deepseek-v4.1-flash-free', provider: 'provider-x', alive: true, latency_ms: 90, status: 'alive' },
      { id: 'shared-model', provider: 'pA', alive: true, latency_ms: 10, status: 'alive' },
      { id: 'shared-model', provider: 'pB', alive: true, latency_ms: 12, status: 'alive' },
    ];
    const out = filterDisplay(fake);
    const dedup = out.filter((x) => x.id === 'deepseek-v4.1-flash');
    assert.equal(dedup.length, 1, 'alias should dedup to 1 canonical');
    const shared = out.filter((x) => x.id === 'shared-model');
    assert.equal(shared.length, 2, 'non-alias keeps per-provider rows');
  });

  test('PROD-281 prefix/case tolerant: TBH/x + DeepSeek-V4-* -> canonical (v4 != v4.1 tetap)', () => {
    // Bentuk id persis seperti katalog prod 2026-10-11 (281 model, 18 varian deepseek).
    assert.equal(baseId('TBH/deepseek-v4.1-flash:free'), 'deepseek-v4.1-flash:free');
    assert.equal(baseId('Hcnsec/DeepSeek-V4.1-Flash'), 'DeepSeek-V4.1-Flash');
    assert.equal(canonicalOf('TBH/deepseek-v4.1-flash:free'), 'deepseek-v4.1-flash');
    assert.equal(canonicalOf('TBH/deepseek-v4.1-flash'), 'deepseek-v4.1-flash');
    assert.equal(canonicalOf('DeepSeek-V4.1-Flash'), 'deepseek-v4.1-flash');
    assert.equal(canonicalOf('Hcnsec/DeepSeek-V4.1-Flash'), 'deepseek-v4.1-flash');
    assert.equal(canonicalOf('Hcnsec/deepseek-v4-flash-vision-exp'), 'Hcnsec/deepseek-v4-flash-vision-exp'); // unknown passthrough
    assert.notEqual(canonicalOf('TBH/deepseek-v4-flash:free'), 'deepseek-v4.1-flash');
    assert.equal(canonicalOf('TBH/deepseek-v4-flash:free'), 'deepseek-v4-flash');
  });

  test('PROD-281 resolveEntries lintas provider: v4.1 kumpul tbh+hcnsec+9router-local', () => {
    const list = [
      { name: 'tbh-free', base_url: 'https://provider-x.ai', priority: 12, enabled: true, api_keys: ['thk'], models: [{ id: 'deepseek-v4.1-flash' }, { id: 'TBH/deepseek-v4.1-flash:free' }] },
      { name: 'hcnsec', base_url: 'https://api.hcnsec.cn', priority: 10, enabled: true, api_keys: ['h'], models: [{ id: 'DeepSeek-V4.1-Flash' }] },
      { name: '9router-local', base_url: 'https://x', priority: 15, enabled: true, api_keys: ['r'], models: [{ id: 'Hcnsec/DeepSeek-V4.1-Flash' }, { id: 'TBH/deepseek-v4.1-flash' }] },
    ];
    const catalog = buildCatalog(list);
    const r = resolveEntries(catalog, 'deepseek-v4.1-flash');
    assert.ok(r.length >= 4, `expect >=4 routes, got ${r.length}`);
    assert.ok(r.every((e) => e.canonical === 'deepseek-v4.1-flash'));
    const ups = new Set(r.map((e) => e.upstream_id));
    assert.ok(ups.has('DeepSeek-V4.1-Flash'), 'case variant ikut');
    assert.ok(ups.has('TBH/deepseek-v4.1-flash:free'), 'prefix+free ikut');
  });

  // ATURAN: ':free' TIDAK membuat model jadi model lain — beda hanya kalau ada tag 'fast'
  // atau nomor tanggal rilis (mis. 0813/0810). Diuji supaya tidak ada yang melonggarkan
  // canonicalKey dan tiba-tiba menggabungkan v4.1-flash dengan v4.1-flash-fast.
  test('ATURAN: :free = model sama, fast & tanggal = model beda', () => {
    const C = canonicalOf;
    // sama
    assert.equal(C('deepseek-v4.1-flash:free'), 'deepseek-v4.1-flash');
    assert.equal(C('deepseek-v4.1-flash-free'), 'deepseek-v4.1-flash');
    assert.equal(C('deepseek-v4.1-flash-FREE'), 'deepseek-v4.1-flash');
    assert.equal(C('TBH/deepseek-v4.1-flash:free'), 'deepseek-v4.1-flash');
    assert.equal(C('deepseek-v4-flash:free'), 'deepseek-v4-flash');
    assert.equal(C('mimo-v2.6-flash:free'), 'mimo-v2.6-flash');
    // beda: tag fast
    assert.equal(C('deepseek-v4.1-flash-fast'), 'deepseek-v4.1-flash-fast');
    assert.notEqual(C('deepseek-v4.1-flash-fast'), C('deepseek-v4.1-flash'));
    assert.notEqual(C('deepseek-v4-flash-fast'), C('deepseek-v4-flash'));
    // beda: nomor tanggal rilis
    assert.equal(C('deepseek-v4-pro-0813'), 'deepseek-v4-pro-0813');
    assert.notEqual(C('deepseek-v4-pro-0813'), C('deepseek-v4-pro'));
    assert.notEqual(C('deepseek-v4.1-flash-1017-fast'), C('deepseek-v4.1-flash'));
    // aliasesOf mengekstrak varian :free sebagai alias eksplisit
    const a = aliasesOf('deepseek-v4.1-flash');
    assert.ok(a.includes('deepseek-v4.1-flash:free'), ':free terdaftar sebagai alias');
    assert.ok(!a.includes('deepseek-v4.1-flash-fast'), 'fast BUKAN alias');
    assert.ok(!a.includes('deepseek-v4-pro-0813'), 'tanggal BUKAN alias dari v4-pro');
  });
});
