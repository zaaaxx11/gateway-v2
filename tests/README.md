# Gateway v2 — Test Suite (TDD)

Stack test: built-in `node:test` + `node:assert/strict`. TANPA vitest/jest.
Semua test offline: upstream di-mock (`mockUpstream`), DB file temp (`tempDb`).

## Cara run

```bash
cd /home/ubuntu/gateway-v2
npm install          # sekali: express@5
node --test tests/                          # semua test
node --test tests/usage.test.js             # per file
node --test --test-name-pattern='estimator' # per perilaku
```

## Aturan TDD (WAJIB)

- **Builder DILARANG mengubah file test** untuk mencapai hijau. Test = hukum (spesifikasi PLAN §9).
- Kalau ada test yang benar-benar salah/spesifikasi berubah → catat di `TEST_CHANGES.md` di root dengan alasan + link PLAN, dan minta persetujuan orchestrator dulu.
- Implementasi mengikuti **kontrak di header `helpers.js`** (signature tiap modul) + keputusan **KEPUTUSAN A–I** yang terkomentari di file test.

## File & Test Matrix (PLAN §9)

| File | Matrix | Perilaku |
|---|---|---|
| `helpers.js` | — | harness: tempDb(DDL §3), mockUpstream (json/sse/sse_usage/close_mid/error/hang/anthropic/status), bootApp, seed*, readSse |
| `usage.test.js` | #1–5 | estimator char/3.5, cost USD+IDR, 1 row/request (UNIQUE), post-debit clamp, race concurrent |
| `keys.test.js` | #6–8 | format sk-, HMAC hash-only + preview, verify (valid/401/403 disabled/403 expired), bulk paste+generate 100 |
| `providers.test.js` | #9–10 | load providers.json, tolak base_url kosong, katalog, failover pick (alive→priority→RR), seed pricing |
| `health.test.js` | #11–13 | probe + timeout enforcement, circuit breaker (2 gagal→dead, 1 sukses→alive), EWMA α=0.3, cache |
| `v1.test.js` | #14–19 | /v1/models dari cache + ?alive, chat non-stream usage upstream, stream SSE + [DONE], disconnect tercatat, failover 500→provider 2 → 503, auth 401/402/403 |
| `admin.test.js` | #20–22 | CRUD keys, bulk, soft delete, 403 admin key salah (timingSafeEqual), status/usage/reload/rates |
| `integration.test.js` | #23 | e2e: key → 3 chat campur → usage rows=3, debit=sum cost, saldo pas |

## Status saat ini

Scaffold = stub `throw NOT IMPLEMENTED`. Fase: builder bikin hijau per modul
(T1–T4 core → T5–T6 routes → T7 integration). Lihat output `node --test` untuk kondisi terkini.
