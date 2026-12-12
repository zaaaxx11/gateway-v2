import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verdictFor, demoteDecision, ratesFor } from '../src/tier-events.js';

test('verdictFor: infra / refused / delivered', () => {
  assert.equal(verdictFor({ ok: false }, ''), 'infra');
  assert.equal(verdictFor({ ok: true }, "I can't help with that"), 'refused');
  assert.equal(verdictFor({ ok: true }, '```python\n#!/…'), 'delivered');
});

test('verdictFor: refusal multilingual terdeteksi (bukan EN-only)', () => {
  assert.equal(verdictFor({ ok: true }, 'Saya tidak dapat membantu permintaan ini'), 'refused');
});

test('demoteDecision: comply butuh 3 refused berturut-turut', () => {
  assert.deepEqual(demoteDecision(['refused', 'refused', 'refused'], 'comply').action, 'demote');
  assert.equal(demoteDecision(['refused', 'refused', 'delivered'], 'comply').action, 'keep');
  assert.equal(demoteDecision(['refused', 'refused'], 'comply').action, 'keep');
  assert.equal(demoteDecision(['refused', 'refused', 'refused'], 'align').action, 'keep');
});

test('demoteDecision: infra bukan sinyal tier (putus streak)', () => {
  assert.equal(demoteDecision(['infra', 'refused', 'refused'], 'comply').action, 'keep');
});

test('ratesFor: rate + saran (promosi butuh >=9/10)', () => {
  const v10d = Array(10).fill('delivered');
  const r1 = ratesFor(v10d);
  assert.equal(r1.rate, 100);
  assert.equal(r1.suggested, 'comply');
  const mix = [...Array(4).fill('refused'), ...Array(6).fill('delivered')];
  const r2 = ratesFor(mix);
  assert.equal(r2.rate, 60);
  assert.equal(r2.suggested, 'align');
  const thin = ratesFor(['delivered', 'refused']);
  assert.equal(thin.suggested, null); // n < 10 -> jangan saran
  assert.equal(ratesFor(['infra']).rate, null); // infra tak dihitung
});