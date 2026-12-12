# gateway-v2

Multi-provider **AI API gateway** — one OpenAI/Anthropic-compatible endpoint in
front of many upstream LLM providers, with automatic failover, health checking,
rate limiting and usage metering.

> Curated public mirror. Upstream credentials, infrastructure config and
> deployment scripts are excluded; this repo is the gateway as a reference
> implementation.

## What it does

- **OpenAI-compatible core**: `POST /v1/chat/completions` (streaming +
  non-streaming), `GET /v1/models`, `GET /v1/usage/me`.
- **Anthropic-compatible**: `POST /v1/messages` — translated to the upstream
  protocol on the fly (`anthropic-translator.js`), responses translated back.
- **Automatic failover** — request goes down a priority ladder of providers;
  dead/timeout/429 upstreams are skipped, healthy ones win
  (`rate-limiter.js`, `health.js`, circuit-breaker counters).
- **Health checking** — background probes per provider, latency stats, dead
  model pruning, on-demand re-checks.
- **Key management** — API keys are stored as `HMAC-SHA256(secret, 'gw2:' + raw)`
  hashes only; scopes (read-only dashboard keys vs. full keys), tiers, per-key
  spend.
- **Usage metering** — per-request token accounting, per-model pricing
  (`price_in`/`price_out`), daily rollups, tier budgets.
- **Admin plane** — `/admin/*` for providers, keys, stats, health, model
  registry (scheduler, unified catalog, refresh).
- **Admin UI** — React dashboard (`admin-ui/`) over the admin API.
- **Storage** — PostgreSQL (primary, migrations in `migrations/pg/`) with a
  SQLite fallback for single-box installs (`src/store/sqlite`).

## Quick start

```bash
npm install
cp .env.example .env
#   ADMIN_KEY   — admin header value, ≥32 chars
#   HMAC_SECRET — key-hashing secret
#   DATABASE_URL — postgres, or leave DB_PATH for SQLite
cp config/providers.example.json providers.json
#   fill in your own upstream base_url + api_key per provider
npm start
# → http://localhost:8090
```

`src/config.js` **refuses to start** if `ADMIN_KEY` / `HMAC_SECRET` are empty —
no silent insecure boots.

## API surface (public plane)

```
POST /v1/chat/completions     OpenAI chat (stream + non-stream)
POST /v1/messages             Anthropic messages format
GET  /v1/models               available models (after dedup/aliasing)
GET  /v1/usage/me             this key's usage + remaining budget
```

Admin plane (`x-admin-key` header): providers CRUD, provider key pools,
`/admin/stats`, `/admin/usage`, `/admin/health/providers`,
`/admin/health/latency`, model registry management.

## How routing works

```
client request
   │ auth (key_hash lookup, scope, tier, budget)
   ▼
model resolution  (aliases → canonical → unified catalog)
   │
   ▼
provider ladder   (priority-sorted, health-gated, circuit-broken)
   │  try provider #1 → timeout/429/5xx → next
   ▼
protocol adapter  (OpenAI-native, Anthropic-translated, …)
   │
   ▼
stream relay      (SSE chunk normalization, usage extraction)
   │
   ▼
metering + audit  (tokens, cost, latency → ledger; request-log)
```

Failover is per-attempt: a streaming request that dies mid-stream can be
replayed on the next provider (framed retry), subject to the ladder's
attempt budget.

## Security model

- **Keys never stored in plaintext** — only `HMAC(secret, 'gw2:'+key)`; a DB
  dump reveals nothing usable.
- **Upstream credentials isolated** in a provider vault (`provider-vault.js`),
  never returned by the API; admin routes mask them.
- **Scoped keys** — read-only dashboard keys can see usage but cannot spend.
- **Rate limiting** — per-key token buckets; upstream header hints
  (`x-ratelimit-*`) feed the per-provider limiter.
- **Audit log** — admin actions (`audit.js`) and request log with
  provider/model/latency per call.

## Repo layout

```
├── src/
│   ├── routes/        v1 (public) + admin routers
│   ├── store/         pg/ (pool, ddl, compat) · sqlite/ · unified index
│   ├── proxy.js       upstream relay + stream handling
│   ├── router.js      provider ladder selection
│   ├── anthropic-translator.js · responses-translator.js
│   ├── keys.js · key-scope.js · auth.js · admin-session.js
│   ├── rate-limiter.js · health.js · scheduler.js
│   ├── usage.js · stats.js · tier-events.js
│   ├── model-registry.js · model-alias.js · model-unified.js
│   └── provider-vault.js · providers.js · config.js
├── migrations/pg/     SQL migrations
├── config/            example provider registry (placeholders)
├── admin-ui/          React dashboard (key mgmt, stats, providers)
├── tests/             unit + integration (vitest)
└── .env.example       placeholder-only
```

## Testing

```bash
npm test          # unit + integration, storage layer swappable (pg ↔ sqlite)
```

Provider adapters are tested against recorded fixtures — no upstream calls in
CI.

## Status

Runs in production fronting multiple upstream providers with daily failover
traffic. This mirror tracks the private repo on releases.

## License

MIT — see [LICENSE](LICENSE).
