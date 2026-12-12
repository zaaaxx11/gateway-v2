# gateway-v2 — architecture

## Components

```
                    ┌─────────────────────────────┐
 client ──HTTPS──▶ │ Express server (server.js)  │
                    │  routes/v1     public plane │
                    │  routes/admin  admin plane  │
                    └───────┬─────────────────────┘
                            │
              ┌─────────────▼───────────────┐
              │ auth.js + keys.js           │  HMAC key_hash lookup,
              │ key-scope.js                │  scope check, tier lookup
              └─────────────┬───────────────┘
                            │
              ┌─────────────▼───────────────┐
              │ router.js                   │  model → candidate providers,
              │ model-registry/alias/unified│  priority ladder, health gate
              └─────────────┬───────────────┘
                            │
              ┌─────────────▼───────────────┐
              │ proxy.js (+ translators)    │  protocol adapters,
              │ anthropic/responses-*.js    │  SSE relay, framed retry
              └─────────────┬───────────────┘
                            │
        ┌───────────────────┼────────────────────┐
        ▼                   ▼                    ▼
 provider-vault.js   rate-limiter.js       usage.js / stats.js
 (upstream secrets)  (per-provider PACE)   (ledger, pricing, rollups)
        │
        ▼
 store/  pg (primary) · sqlite (fallback) — one interface (store/index.js)
```

## Storage layer

`src/store/index.js` exposes one async interface; two implementations:

- **Postgres** (`store/pg/`) — pooled (`pool.js`), DDL managed by
  `migrations/pg/*.sql`, compatibility helpers (`compat.js`) for JSONB
  semantics.
- **SQLite** (`store/sqlite/`) — single-box mode, same interface, same tests.

Choosing is config-driven (`DATABASE_URL` present → pg, else `DB_PATH` →
sqlite). Everything above the store is storage-agnostic — the full test suite
runs against either.

## Key lifecycle

1. Admin creates key → plaintext shown once, only
   `HMAC_SHA256(HMAC_SECRET, 'gw2:' + raw)` persisted.
2. Request auth: hash lookup → scope (`key-scope.js`) → tier + budget check.
3. Revocation = row flag; zero plaintext to rotate.

## Provider ladder (failover core)

- Providers carry `priority`, `enabled`, health state, and per-model cost.
- `router.js` sorts candidates: healthy → higher priority → cheaper.
- `health.js` probes upstreams on an interval (`HEALTH_INTERVAL_MS`) with a
  timeout (`HEALTH_TIMEOUT_MS`); N consecutive failures open the circuit
  (`HEALTH_CIRCUIT_FAILURES`); half-open probes close it.
- 429s feed `rate-limiter.js` (respects upstream `x-ratelimit-*` headers).
- Ladder retries: single-shot for non-stream, framed replay for stream —
  usage already-billed tokens is deduped by the meter.

## Metering

- Every completed (or partially-streamed) response writes a usage row:
  key, model, provider, tokens in/out, cost (model `price_in/price_out`),
  latency, status.
- Tier budgets enforced pre-flight (`MIN_REMAIN_USD`, tier events) — a key
  over budget gets 402 before any upstream call.
- `/v1/usage/me` reads the same ledger — no separate accounting path, so the
  client-visible number and the billed number can't drift.

## Admin plane

- Session auth (`admin-session.js`) for the UI; header auth (`x-admin-key`)
  for programmatic use.
- Provider registry hot-reload (`providers.js` + `group-pool-sync.js`) — add/
  remove upstreams without restart.
- Model catalog: raw upstream list (`/admin/models/raw`), unified/dedup view,
  scheduler weights, per-model enable/disable, context lengths.

## Deployment shape (reference)

- One Node process (`npm start`), PM2 or systemd supervision.
- Postgres local or managed; SQLite for dev/edge.
- TLS terminated upstream (Caddy/nginx) — see the sibling azezmen.id repo for
  the Caddy shape.
- Health endpoint for the LB; provider health visible at `/admin/health/*`.
