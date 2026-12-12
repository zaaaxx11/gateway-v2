import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseModelParts } from '../src/model-registry.js';

const P = (id) => parseModelParts(id);

describe('parseModelParts — version continuation, v-prefix, series letter', () => {
  test('angka tepat setelah version dilipat jadi minor (4-0 -> 4.0)', () => {
    assert.equal(P('mistral-large-4-0').version_model, '4.0');
    assert.equal(P('mistral-ocr-4-1').version_model, '4.1');
    assert.equal(P('mistral-ocr-3-0').version_model, '3.0');
    assert.equal(P('mistral-medium-3-5').version_model, '3.5');
    assert.equal(P('voxtral-mini-transcribe-3-0').version_model, '3.0');
    // keterangan tidak lagi menampung sisa angka version
    assert.deepEqual(P('mistral-large-4-0').keterangan_model, ['large']);
    assert.deepEqual(P('mistral-medium-3-5').keterangan_model, ['medium']);
  });

  test('angka lanjutan tetap boleh berantai (1-5-1 -> 1.5.1)', () => {
    assert.equal(P('labs-leanstral-1-5').version_model, '1.5');
    assert.equal(P('labs-leanstral-1-5-1').version_model, '1.5.1');
  });

  test('angka 3+ digit TIDAK dilipat (tahun/size tetap keterangan)', () => {
    assert.equal(P('mistral-medium-2604').version_model, '2604');
    assert.equal(P('deepseek-v4.1-flash-1017-fast').version_model, '4.1');
    assert.deepEqual(P('deepseek-v4.1-flash-1017-fast').keterangan_model, ['flash', '1017', 'fast']);
    assert.deepEqual(P('Qwen/Qwen3.8-Max-0902').keterangan_model, ['max', '0902']);
  });

  test('awalan v dinormalisasi supaya konsisten antar model', () => {
    assert.equal(P('deepseek-v4.1-flash').version_model, '4.1');
    assert.equal(P('deepseek-v4-flash').version_model, '4');
    assert.equal(P('flint-v1.0').version_model, '1.0');
    assert.equal(P('dvr-v2.0').version_model, '2.0');
  });

  test('version nempel di token non-pertama (m3.1 / k2.7 / m3 / k3)', () => {
    assert.equal(P('minimax/minimax-m3.1-flash').version_model, '3.1');
    assert.equal(P('minimax/minimax-m3').version_model, '3');
    assert.equal(P('MiniMaxAI/MiniMax-M3').version_model, '3');
    assert.equal(P('moonshotai/Kimi-K3').version_model, '3');
    assert.equal(P('moonshotai/Kimi-K2.7-Code').version_model, '2.7');
    assert.deepEqual(P('moonshotai/Kimi-K2.7-Code').keterangan_model, ['code']);
  });

  test('token berakhiran huruf BUKAN version (size/arsitektur tetap keterangan)', () => {
    assert.equal(P('gemma-4-31b-it').version_model, '4');
    assert.deepEqual(P('gemma-4-31b-it').keterangan_model, ['31b', 'it']);
    assert.equal(P('nemotron-3.5-lightning-30b-a3b').version_model, '3.5');
    assert.deepEqual(P('nemotron-3.5-lightning-30b-a3b').keterangan_model, ['lightning', '30b', 'a3b']);
    assert.deepEqual(P('mistralai/mistral-large-4-1t-a52b').keterangan_model, ['large', '1t', 'a52b']);
    assert.deepEqual(P('Qwen/Qwen3.8-27B').keterangan_model, ['27b']);
  });

  test('suffix :free tetap ke keterangan, bukan version', () => {
    const p = P('deepseek-v4.1-flash:free');
    assert.equal(p.version_model, '4.1');
    assert.deepEqual(p.keterangan_model, ['flash', 'free']);
    assert.equal(P('mimo-v2.5:free').version_model, '2.5');
  });

  test('id tanpa digit tetap aman', () => {
    assert.equal(P('codestral-latest').version_model, '');
    assert.equal(P('inkling').version_model, '');
    assert.equal(P('north-mini-code').version_model, '');
  });
});
