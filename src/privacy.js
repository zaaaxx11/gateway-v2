/**
 * src/privacy.js — PII-scrub layer (opt-in via header `x-privacy: pii`).
 * Kontrak: tests/privacy.test.js (8 tests).
 *   scrubPii(text)        -> { text, redactions: [{kind, count}] }
 *   scrubMessages(msgs)   -> deep copy, hanya content string yang discrub
 *   applyPrivacy(body, headerValue) -> { body, applied, redactions }
 *
 * Prinsip:
 *   - Placeholder {{KIND_n}} IDEMPOTEN (tahan double-scrub) via negative lookbehind/ahead.
 *   - Kapitalisasi & karakter non-match TIDAK berubah.
 *   - Content array/objek (multimodal) dilewatkan utuh (jangan dipecah — shape wire).
 */

const PLACEHOLDER = /\{\{(?:EMAIL|IPV4|CARD|PHONE|TOKEN|SECRET|PII)_\d+\}\}/;

/** Urutan penting: token/secret dulu (paling spesifik) -> email -> phone -> card -> ip.
 *  PHONE sebelum CARD: nomor HP 12 digit jangan ditelan rule kartu (13+ digit).
 *  JANGAN pakai variable-length lookbehind (SyntaxError di Node) — idempotensi cukup
 *  dijamin karena placeholder {{KIND_n}} tidak mengandung '@', titik-titik IP, digit
 *  beruntun 13+, atau prefix token — sehingga tak akan match rule mana pun saat scrub ulang. */
const RULES = [
  {
    kind: 'secret',
    // URL creds user:pass@host (ada ':' sebelum '@')
    re: /[\w.+-]{2,30}:[^\s/@:]{2,60}@(?=[\w.-]+\.[A-Za-z]{2,})/g,
    gen: (n) => `{{SECRET_${n}}}`,
  },
  {
    kind: 'token',
    // sk-, thk_live_/thk_test_, cfut_, atr_, ghp_/gho_/ghs_/ghu_, github_pat_, AKIA..., xox*-, AIza...
    re: /(?:sk-[A-Za-z0-9_-]{6,}|thk_(?:live|test)_[A-Za-z0-9_-]{2,}|cfut_[A-Za-z0-9_-]{4,}|atr_[A-Za-z0-9_-]{4,}|gh[posu]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|AKIA[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{6,}|AIza[A-Za-z0-9_-]{20,})/g,
    gen: (n) => `{{TOKEN_${n}}}`,
  },
  {
    kind: 'email',
    re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    gen: (n) => `{{EMAIL_${n}}}`,
  },
  {
    kind: 'phone',
    // 08xx-xxxx-xxxx / +62 8xx-xxxx-xxxx / (021) xxx / 021 xxx
    re: /(?:\+?62|0)\s?(?:\(\d{2,4}\)|\d{2,4})[ -]?\d{3,4}[ -]?\d{3,5}/g,
    gen: (n) => `{{PHONE_${n}}}`,
  },
  {
    kind: 'card',
    // 13-19 digit, boleh dipisah spasi/dash
    re: /(?:\d[ -]?){12,18}\d/g,
    gen: (n) => `{{CARD_${n}}}`,
  },
  {
    kind: 'ipv4',
    re: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
    gen: (n) => `{{IPV4_${n}}}`,
  },
];

export function scrubPii(text, opts = {}) {
  if (typeof text !== 'string' || !text) return { text: text ?? '', redactions: [] };
  let out = text;
  const redactions = [];
  for (const rule of RULES) {
    let count = 0;
    out = out.replace(rule.re, () => rule.gen(++count));
    if (count) redactions.push({ kind: rule.kind, count });
  }
  return { text: out, redactions };
}

export function scrubMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  return messages.map((m) => {
    if (!m || typeof m !== 'object') return m;
    if (typeof m.content === 'string') {
      const { text } = scrubPii(m.content);
      return { ...m, content: text };
    }
    return { ...m };
  });
}

export function applyPrivacy(body, headerValue) {
  const want = typeof headerValue === 'string' && /pii/i.test(headerValue);
  if (!want || !body || typeof body !== 'object') {
    return { body, applied: false, redactions: [] };
  }
  const next = { ...body, messages: scrubMessages(body.messages) };
  // gabung redactions untuk audit (opsional)
  const redactions = [];
  for (const m of body.messages ?? []) {
    if (m && typeof m.content === 'string') {
      for (const r of scrubPii(m.content).redactions) {
        const slot = redactions.find((x) => x.kind === r.kind);
        if (slot) slot.count += r.count;
        else redactions.push({ ...r });
      }
    }
  }
  return { body: next, applied: true, redactions };
}

export default { scrubPii, scrubMessages, applyPrivacy };
