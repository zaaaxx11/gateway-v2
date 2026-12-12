/**
 * tests/privacy.test.js — RED contract untuk src/privacy.js (PII-scrub opt-in, Task 2).
 * Kontrak:
 *   scrubPii(text, opts?) -> { text, redactions: [{kind, count}] }
 *     - Email, IP (v4), kartu kredit (13-19 digit, spasi/dash), nomor telepon ID/intl,
 *       key/token (sk-, thk_, cfut_, atr_, ghp_, AKIA…), URL credentials (user:pass@)
 *       -> diganti placeholder sejenis {{EMAIL_1}}, {{IPV4_1}}, {{CARD_1}}, {{PHONE_1}},
 *          {{TOKEN_1}}, {{SECRET_1}} (fallback {{PII_n}}).
 *     - Teks di luar match TIDAK berubah (ordinalitas huruf/kapitalisasi aman).
 *   scrubMessages(messages, opts?) -> messages baru (deep copy) dengan content string
 *     di-scrub; role/shape dipertahankan; objek content (multimodal) dilewatkan apa adanya.
 *   applyPrivacy(body, headerValue) -> body hasil scrub HANYA jika headerValue mengandung
 *     'pii' (case-insensitive); selain itu body dikembalikan identik (opt-in).
 *     return { body, applied: boolean, redactions: [...] }.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { scrubPii, scrubMessages, applyPrivacy } from '../src/privacy.js';

describe('P1 privacy — PII scrub (opt-in)', () => {
  test('#1 email + IPv4 diganti placeholder, teks lain utuh', () => {
    const out = scrubPii('kontak budi@contoh.co.id di 10.20.30.40 ya');
    assert.equal(out.text, 'kontak {{EMAIL_1}} di {{IPV4_1}} ya');
    const kinds = out.redactions.map((r) => r.kind).sort();
    assert.deepEqual(kinds, ['email', 'ipv4']);
  });

  test('#2 token/key provider (sk-, thk_, cfut_) tidak lolos apa adanya', () => {
    const s = 'pakai sk-abcDEF123 lalu thk_live_x9 lalu cfut_zzz999';
    const out = scrubPii(s);
    assert.ok(!out.text.includes('sk-abcDEF123'), 'raw sk- key harus terscrub');
    assert.ok(!out.text.includes('thk_live_x9'), 'raw thk_ key harus terscrub');
    assert.ok(!out.text.includes('cfut_zzz999'), 'raw cfut_ key harus terscrub');
    assert.match(out.text, /\{\{TOKEN_\d+\}\}/);
  });

  test('#3 kartu kredit & telepon discrub; kapitalisasi kata lain dipertahankan', () => {
    const out = scrubPii('Bayar 4111-1111-1111-1111 ke 0812-3456-7890, ttd Admin');
    assert.ok(!/4111/.test(out.text), 'nomor kartu harus hilang');
    assert.ok(!/0812/.test(out.text), 'nomor HP harus hilang');
    assert.ok(out.text.includes('Admin'), 'kata non-PII utuh');
    assert.match(out.text, /\{\{CARD_1\}\}/);
    assert.match(out.text, /\{\{PHONE_1\}\}/);
  });

  test('#4 idempotent-safe: placeholder generik TIDAK discrub ulang jadi rusak', () => {
    const first = scrubPii('email saya a@b.co dan IP 1.2.3.4');
    const second = scrubPii(first.text);
    assert.equal(second.text, first.text, 'double-scrub harus stabil');
  });

  test('#5 scrubMessages: deep copy, hanya content string yang diubah, shape aman', () => {
    const msgs = [
      { role: 'system', content: 'Nama user: rani@x.id' },
      { role: 'user', content: 'hubungi 08111222333' },
    ];
    const out = scrubMessages(msgs);
    assert.equal(out[0].content, 'Nama user: {{EMAIL_1}}');
    assert.equal(out[1].content, 'hubungi {{PHONE_1}}');
    assert.equal(msgs[0].content, 'Nama user: rani@x.id', 'input asli tidak boleh mutate');
    assert.equal(out[0].role, 'system');
  });

  test('#6 scrubMessages: content array multimodal dilewatkan, bukan dipecah', () => {
    const msgs = [{ role: 'user', content: [{ type: 'text', text: 'a@b.co' }] }];
    const out = scrubMessages(msgs);
    assert.deepEqual(out[0].content, [{ type: 'text', text: 'a@b.co' }]);
  });

  test('#7 applyPrivacy: opt-in hanya saat header mengandung "pii"', () => {
    const body = { model: 'm', messages: [{ role: 'user', content: 'mail gue a@b.co' }] };
    const on = applyPrivacy(body, 'pii');
    assert.equal(on.applied, true);
    assert.equal(on.body.messages[0].content, 'mail gue {{EMAIL_1}}');

    const off = applyPrivacy(body, 'off');
    assert.equal(off.applied, false);
    assert.equal(off.body.messages[0].content, 'mail gue a@b.co', 'tanpa opt-in body identik');

    const none = applyPrivacy(body, undefined);
    assert.equal(none.applied, false);
  });

  test('#8 applyPrivacy: field selain messages (model, tools) tidak disentuh', () => {
    const body = {
      model: 'deepseek-v4.1-flash:free',
      temperature: 0.2,
      tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
      messages: [{ role: 'user', content: 'ip 1.2.3.4' }],
    };
    const out = applyPrivacy(body, 'PII');
    assert.equal(out.body.model, body.model);
    assert.deepEqual(out.body.tools, body.tools);
    assert.equal(out.body.temperature, 0.2);
    assert.equal(out.body.messages[0].content, 'ip {{IPV4_1}}');
  });
});
