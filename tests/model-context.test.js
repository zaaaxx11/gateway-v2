import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { contextLengthFor, loadContextMap, buildUnified } from '../src/model-registry.js';

// Kontrak: gateway MENGIKLANKAN context window lewat /v1/models supaya user tidak perlu pin
// context_length di config masing-masing. Yang diuji di sini: lookup-nya, dan sifat "diam kalau
// tidak tahu" (jangan pernah mengarang angka — client punya tabelnya sendiri).
describe('context window advertisement', () => {
  test('peta context termuat', () => {
    const doc = loadContextMap();
    assert.ok(doc.map.size > 0, 'config/model-context.json harus berisi minimal 1 model');
  });

  test('dua celah yang sudah terverifikasi terbaca (step-5 & mistral-large-4)', () => {
    // step-5-preview 1M: https://platform.stepfun.ai/docs/en/guides/models/step-5-preview
    assert.equal(contextLengthFor('step-5-preview'), 1000000);
    assert.equal(contextLengthFor('step-5-preview:free'), 1000000);
    assert.equal(contextLengthFor('step-5-preview-free'), 1000000);
    assert.equal(contextLengthFor('stepfun-ai/step-5-preview'), 1000000);
    // mistral-large-4 1M (1,048,576): https://docs.mistral.ai/models/mistral-large-4
    assert.equal(contextLengthFor('mistral-large-4'), 1048576);
    assert.equal(contextLengthFor('mistral-large-4-0'), 1048576);
    assert.equal(contextLengthFor('mistralai/mistral-large-4-1t-a52b'), 1048576);
  });

  test('model yang tidak terdaftar mengembalikan null (tidak mengarang)', () => {
    assert.equal(contextLengthFor('model-yang-tidak-ada-xyz'), null);
    assert.equal(contextLengthFor('agnes-3.0-flash-hypothetical'), null);
    assert.equal(contextLengthFor(''), null);
    assert.equal(contextLengthFor(undefined), null);
  });

  test('buildUnified menempelkan context_length ke baris model + tetap null kalau tak dikenal', () => {
    const catalog = new Map([
      ['step-5-preview', [{ provider: 'nvidia', price_in: 0, price_out: 0 }]],
      ['model-tanpa-context-xyz', [{ provider: 'nvidia', price_in: 0, price_out: 0 }]],
    ]);
    const rows = buildUnified(catalog, {});
    const byId = new Map(rows.map((r) => [r.id, r]));
    assert.equal(byId.get('step-5-preview')?.context_length, 1000000);
    assert.equal(byId.get('model-tanpa-context-xyz')?.context_length, null);
  });
});
