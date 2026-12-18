# Production Deployment & Operations Guide (`posta`)

This guide defines the production architecture, hosting setup, Neon PostgreSQL and Redis configurations, webhook management, process orchestration, CI/CD verification, troubleshooting runbook, and rollback procedures for the Multi-User Telegram Channel Distribution Bot.

---

## 1. Hosting Environment & Process Architecture

### Recommended Hosting Options

| Tier | Platform | Why It Fits |
| --- | --- | --- |
| **Primary Recommendation (Managed PaaS)** | **Railway** or **Fly.io** (or **Render** Web Service + Background Worker) | Runs long-lived Docker containers natively (`Dockerfile` included), provides automatic TLS/HTTPS termination for Telegram webhooks, native secret management, `/healthz` + `/readyz` health checks, `SIGTERM` graceful shutdown, structured JSON log streaming, and independent scaling of receiver vs. worker processes. |
| **Self-Hosted Option (Dedicated VPS)** | **Linux VPS (Hetzner / DigitalOcean / AWS EC2) + Docker Compose + Caddy/Nginx** | Uses `docker-compose.prod.yml` behind a TLS reverse proxy (Caddy/Nginx/Cloudflare Tunnel) with automatic restarts (`restart: unless-stopped`), 30s stop grace periods, and rotated JSON logs. |

> **Why Serverless Functions Are NOT Supported:**  
> Serverless platforms (Vercel Functions, AWS Lambda, Cloudflare Workers, Netlify Functions) terminate execution after short request timeouts and cannot maintain continuously running BullMQ workers, blocking Redis BRPOPLPUSH/BZPOPMIN connections, outbox pollers, or in-flight media streaming. Always deploy `posta` on a container or VM platform supporting persistent long-running Node.js processes.

### Process Topology (`PROCESS_ROLE`)

The compiled application (`npm run build`) produces three entrypoints from the same Docker image:

| Role | Command | Env `PROCESS_ROLE` | Responsibilities | Scaling Rules |
| --- | --- | --- | --- | --- |
| **Receiver** | `node dist/receiver.js` (`npm run start:receiver`) | `receiver` | Accepts Telegram webhooks (`POST /telegram/webhook`) with constant-time secret verification, handles interactive private bot commands (`/start`, `/source`, `/destinations`, `/history`, `/stats`), persists incoming source posts + outbox events durably in Neon PostgreSQL, and serves `GET /healthz` + `GET /readyz`. Does **not** run BullMQ workers. | **Webhook mode:** horizontally scalable (`>= 1` replicas behind HTTPS load balancer). **Polling mode:** strictly **1 replica** only. |
| **Worker** | `node dist/worker.js` (`npm run start:worker`) | `worker` | Verifies bot identity once via `getMe()` (never polls or sets webhooks), polls/reconciles PostgreSQL outbox events, runs all 4 BullMQ queues (`incoming-posts`, `user-distributions`, `translations`, `deliveries`), performs real OpenAI/Gemini translations, enforces Telegram global & per-chat rate limits, executes deliveries & edit syncs, runs delivery crash recovery & operational alert monitor, and exposes `GET /healthz` + `GET /readyz`. | Horizontally scalable (`1..N` replicas). BullMQ job locks + PostgreSQL `SKIP LOCKED` outbox leases + delivery idempotency keys coordinate multi-worker execution safely. |
| **Combined (Small/Starter)** | `node dist/server.js` (`npm run start`) | `all` | Runs both Receiver and Worker inside a single container. Suitable for initial single-node deployments before splitting receiver and worker tiers. | Webhook mode: `1` recommended (or split to `receiver` + `worker` before scaling beyond 1 instance). |

---

## 2. Production Neon PostgreSQL Setup

### Environment Separation
- Create **separate Neon projects** (or isolated production vs. staging branches with **separate database credentials**):
  - `posta-production` (production traffic only — never used by local dev or PR CI jobs)
  - `posta-staging` (used by staging deploys and optional CI integration verification)
  - `posta-dev` (local development)
- **Never** run `prisma migrate dev` against production. Production uses **only** `npm run prisma:migrate:deploy`.

### Pooled vs. Direct Connections
Neon exposes two endpoints per database branch:

| Variable | Endpoint Type | Usage |
| --- | --- | --- |
| `DATABASE_URL` | **Pooled** (`...-pooler.<region>.aws.neon.tech/...?sslmode=verify-full`) | Runtime queries via `@prisma/adapter-pg` + `pg.Pool` across Receiver and Worker processes. |
| `DIRECT_DATABASE_URL` | **Direct / Non-pooled** (`...<region>.aws.neon.tech/...?sslmode=verify-full`) | Prisma CLI migrations (`prisma7.config.ts` automatically prefers `DIRECT_DATABASE_URL` when set), preventing PgBouncer transaction-pooling issues with advisory locks during schema migrations. |

### TLS & Connection Limits
- `src/config/env.ts` rejects `sslmode=disable`, `allow`, or `prefer` for any non-loopback PostgreSQL URL when `NODE_ENV=production`. Always set `?sslmode=verify-full`.
- Size `DATABASE_POOL_MAX` per process so total pooled connections stay comfortably below your Neon compute plan's connection cap:
  - Example: Receiver (`DATABASE_POOL_MAX=10`) + Worker (`DATABASE_POOL_MAX=20`) = 30 max pool clients per pair.
  - Ensure `WORKER_DATABASE_POOL_MAX >= (WORKER_CONCURRENCY_INCOMING + WORKER_CONCURRENCY_DISTRIBUTION + WORKER_CONCURRENCY_TRANSLATION + WORKER_CONCURRENCY_DELIVERY) / 2` to prevent pool starvation under burst fan-out.

### Backups & Point-in-Time Recovery (PITR)
- Enable Neon **History Retention / Point-in-Time Restore** (minimum 7 days on Pro/Scale plans; 24 hours minimum on Launch).
- Before any major schema migration, record the exact UTC timestamp (or create a named Neon snapshot branch `pre-release-YYYYMMDD-HHMM`) so instant PITR recovery is available.

### Migration Procedure
Run migrations as a **pre-deploy release step** using the exact built artifact (with `DIRECT_DATABASE_URL` set):

```bash
# 1. Verify current migration state (read-only)
npm run prisma:migrate:status

# 2. Apply pending production migrations safely (idempotent)
npm run prisma:migrate:deploy

# 3. Verify preflight connectivity & migration integrity
npm run preflight
```

---

## 3. Production Redis Setup

> **Never** use the local Docker Redis URL (`redis://localhost:6379`) in production.

### Recommended Managed Redis Providers
Choose a managed Redis/Valkey service that provides **persistent TCP+TLS (`rediss://`) connections** and allows **`noeviction`**:
1. **Redis Cloud (Essentials / Pro)** — dedicated TLS endpoint, ACL users, AOF persistence, `noeviction` configurable, built-in metrics & alerts.
2. **AWS ElastiCache (Redis/Valkey)** or **DigitalOcean Managed Valkey** — private VPC peering, TLS in transit, encryption at rest, automated snapshots.
3. **Railway Managed Redis** — private internal networking + strong password (configure `maxmemory-policy noeviction` and persistent volume).

> **Important Warnings:**
> - **Eviction Policy MUST be `noeviction`:** BullMQ stores active job locks, delayed-job timers, and delivery receipt markers in Redis. Policies such as `allkeys-lru` or `volatile-lru` silently evict locks and cause duplicate deliveries or stalled queues. Startup automatically checks and warns via `redis.checkEvictionPolicy()`.
> - **Avoid HTTP-only serverless Redis REST APIs:** BullMQ requires native persistent TCP/TLS Redis protocol connections (`ioredis`).
> - **Persistence:** Enable AOF (`appendonly yes`, `appendfsync everysec`) and periodic RDB snapshots. Even if Redis suffers a catastrophic flush, Neon PostgreSQL remains the durable source of truth (incoming posts, outbox events, deliveries, and sync mappings recover automatically via `OutboxDispatcher` and `DeliveryRecoveryService`).

### Security & Credentials
- Use a dedicated production credential/ACL user scoped to `posta` key prefixes (`~bull:* ~posta:* ~session:*`).
- `src/config/env.ts` enforces **`rediss://` (TLS) AND a non-empty password** for every non-loopback `REDIS_URL` in `NODE_ENV=production`.
- Example production URL format:
  ```text
  REDIS_URL=rediss://posta_prod:<STRONG_GENERATED_PASSWORD>@redis-12345.c1.us-east-1.redns.redis-cloud.com:12345
  ```
- Monitor Redis memory utilization (< 75% alert threshold), connected clients, command latency, and `evicted_keys` (must remain `0`).

---

## 4. Production Environment Variables

Configure all secrets exclusively in your hosting platform's secret manager (Railway Variables, Fly Secrets, AWS Secrets Manager, or root-owned `.env.production` outside Git). Never commit real secrets.

### Shared Variables (Receiver + Worker)

| Variable | Required | Example / Production Value | Notes |
| --- | --- | --- | --- |
| `NODE_ENV` | Yes | `production` | Activates strict TLS/auth/placeholder guards & JSON Pino logs. |
| `LOG_LEVEL` | No | `info` | Structured JSON logs to stdout; secrets automatically redacted. |
| `DATABASE_URL` | Yes | `postgresql://...@...-pooler.../neondb?sslmode=verify-full` | Neon pooled runtime connection. |
| `DIRECT_DATABASE_URL` | Recommended | `postgresql://...@.../neondb?sslmode=verify-full` | Neon direct connection for `prisma:migrate:deploy`. |
| `DATABASE_POOL_MAX` | No | `10` (receiver) / `20` (worker) | Max `pg.Pool` clients per process. |
| `REDIS_URL` | Yes | `rediss://user:pass@host:6379` | Managed TLS + AUTH Redis (`noeviction`). |
| `BOT_TOKEN` | Yes | `123456789:AA...` | From `@BotFather`. |

### Receiver-Specific Variables (`PROCESS_ROLE=receiver` or `all`)

| Variable | Required | Example / Production Value | Notes |
| --- | --- | --- | --- |
| `PROCESS_ROLE` | Yes (split) | `receiver` | Defaults to `all` when running `dist/server.js`. |
| `PORT` | No | `3000` | HTTP port for webhook + `/healthz` + `/readyz`. |
| `TELEGRAM_MODE` | No | `webhook` | Defaults to `webhook` in `production`. |
| `WEBHOOK_DOMAIN` | Yes (webhook) | `https://bot.yourdomain.com` | Public HTTPS origin managed by PaaS/proxy. |
| `WEBHOOK_PATH` | No | `/telegram/webhook` | Webhook endpoint path. |
| `WEBHOOK_SECRET` | Yes (webhook) | `openssl rand -base64 36 \| tr '+/' '-_' \| tr -d '='` | 16–256 chars `[A-Za-z0-9_-]`; verified in constant time. |

### Worker-Specific Variables (`PROCESS_ROLE=worker` or `all`)

| Variable | Required | Example / Production Value | Notes |
| --- | --- | --- | --- |
| `PROCESS_ROLE` | Yes (split) | `worker` | Exempt from `WEBHOOK_DOMAIN`/`WEBHOOK_SECRET` (least privilege). |
| `PORT` | No | `3001` | Internal HTTP health probe port (`/healthz`, `/readyz`). |
| `TRANSLATION_PROVIDER` | Yes | `openai` or `gemini` | Active real translation provider. |
| `OPENAI_API_KEY` | If `openai` | `sk-...` | OpenAI API secret key. |
| `OPENAI_MODEL` | No | `gpt-4o-mini` | Cost-effective high-accuracy translation model. |
| `GEMINI_API_KEY` | If `gemini` | `AIza...` | Google Gemini API secret key. |
| `GEMINI_MODEL` | No | `gemini-2.5-flash` | Gemini model identifier. |
| `TRANSLATION_FAILURE_POLICY` | No | `retry` | `retry` (default), `hold`, or `skip`. |
| `WORKER_CONCURRENCY_*` | No | `5 / 6 / 6 / 10` | Tune `INCOMING`, `DISTRIBUTION`, `TRANSLATION`, `DELIVERY`. |
| `ALERT_WEBHOOK_URL` | Recommended | `https://hooks.slack.com/...` | HTTPS alert sink for delivery/translation/Redis/DB incidents. |
| `ALERT_TELEGRAM_CHAT_ID` | Optional | `-100...` | Private operator alert channel ID. |

See [.env.example](../.env.example) for the complete list of rate-limiting, album, edit-sync, alerting, and `ABUSE_*` tuning parameters.

---

## 5. Telegram Webhook Configuration & Recovery

### Why Webhooks in Production
- Eliminates continuous `getUpdates` polling traffic and reduces update ingestion latency.
- Supports horizontal scaling of multiple `receiver` containers behind HTTPS load balancers.
- Guarantees durable receipt: `src/bot/index.ts` returns HTTP `200 OK` **strictly after** PostgreSQL commits the durable `IncomingMessage` + `OutboxEvent`. If PostgreSQL is temporarily unavailable, the receiver returns HTTP `500`, instructing Telegram to retry automatically while duplicate updates are safely deduplicated via unique `(userId, telegramChannelId, telegramMessageId)` / `(sourceId, telegramUpdateId)` constraints.

> **Never Mix Polling and Webhook Modes Simultaneously:**  
> Running a polling instance alongside a webhook receiver causes Telegram `409 Conflict` errors or silently deletes the active webhook. Never run `TELEGRAM_MODE=polling` against the production `BOT_TOKEN` while production webhook receivers are active.

### Webhook Registration, Inspection & Removal Commands

```bash
# Generate a strong webhook secret
openssl rand -base64 36 | tr '+/' '-_' | tr -d '='

# Inspect current Telegram webhook status (pending updates, last error, allowed updates)
npm run webhook:info

# Manually register/refresh webhook with WEBHOOK_DOMAIN, WEBHOOK_PATH, WEBHOOK_SECRET & ALLOWED_UPDATES
npm run webhook:set

# Remove webhook during emergency recovery (preserves pending updates by default)
npm run webhook:delete

# Remove webhook AND discard backlog (use only during deliberate incident reset)
npm run webhook:delete -- --drop-pending
```

On startup in webhook mode, `receiver` automatically registers `WEBHOOK_DOMAIN + WEBHOOK_PATH` with `secret_token: WEBHOOK_SECRET`, `drop_pending_updates: false`, and `allowed_updates: ["message", "callback_query", "channel_post", "edited_channel_post", "my_chat_member"]`.

### When Polling Mode Is Acceptable
Long polling (`TELEGRAM_MODE=polling`) is appropriate for local development, private air-gapped networks without a public HTTPS ingress, or single-instance staging environments. If deliberately operated in production:
- Run **exactly one** receiver replica (`PROCESS_ROLE=receiver` or `all`).
- Rely on `SafePoller` (which persists/advances offsets only after durable ingestion succeeds) and keep the process supervised via Docker/systemd/PaaS restart policies with `/healthz` + `/readyz` checks enabled automatically on `PORT`.

---

## 6. Production Build, Health Checks, Graceful Shutdown & Logging

### Build & Container Deployment

```bash
# Local production build verification
npm ci
npm run prisma:generate
npm run build

# Build production Docker image
docker build --target production -t posta:production .

# Self-hosted multi-process startup (Receiver + Worker)
docker compose -f docker-compose.prod.yml --env-file .env.production up -d
```

### Health & Readiness Probes
Both Receiver and Worker processes expose identical probe routes with hardened security headers (`X-Content-Type-Options: nosniff`, `Cache-Control: no-store`):
- **`GET /healthz` (Liveness):** Returns `200 OK` with `{ status: "ok", role, mode, uptimeSeconds }` whenever the Node.js event loop is responsive. Configure container orchestrators to restart containers that fail `/healthz` 3 consecutive times.
- **`GET /readyz` (Readiness):** Actively probes Neon PostgreSQL (`SELECT 1`), Redis (`PING`), active BullMQ workers (on `worker`/`all`), and bot receiver state (on `receiver`/`all`). Returns `200 OK` (`status: "ready"`) or `503 Service Unavailable` (`status: "degraded"`). Configure load balancers to route webhook traffic only to `/readyz == 200` instances.

### Graceful Shutdown & Restart Behavior
- `Dockerfile` executes `node dist/server.js` (or `dist/receiver.js` / `dist/worker.js`) directly as PID 1 without a shell wrapper so `SIGTERM` reaches Node immediately.
- On `SIGINT` / `SIGTERM`, `src/runtime-runner.ts` executes LIFO shutdown:
  1. Stops accepting new HTTP webhook requests / polling updates (`botService.stop()`).
  2. Stops operational alert monitor (`alertMonitor.stop()`).
  3. Drains active BullMQ jobs cleanly & pauses outbox polling (`pipeline.stop()`).
  4. Sweeps temporary media directory (`tempMediaLifecycleService.stop()`).
  5. Closes Redis connections (`redis.close()`).
  6. Drains Neon PostgreSQL pool (`db.disconnect()`).
  7. Enforces a 25-second hard shutdown timeout guard (within Docker/Kubernetes's 30-second `stop_grace_period`) so wedged sockets never hang rolling deploys.
- Restart policy: `unless-stopped` (Docker) or automatic crash-restart with backoff (Railway / Fly.io / Render).

### Log Management
- In `NODE_ENV=production`, Pino emits structured single-line JSON to `stdout` (collected natively by Railway, Fly.io, Render, CloudWatch, Datadog, or Docker `json-file` driver with `max-size: 10m`, `max-file: 5`).
- All sensitive keys (`BOT_TOKEN`, `WEBHOOK_SECRET`, `DATABASE_URL`, `REDIS_URL`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `ALERT_WEBHOOK_URL`, auth headers, and basic-auth URLs) are redacted automatically via `REDACTED_LOG_PATHS` and global error serializers.

---

## 7. CI/CD Pipeline (GitHub Actions)

[.github/workflows/ci.yml](../.github/workflows/ci.yml) runs on every push to `main` and every pull request:
1. **`quality-and-unit-tests`:** `npm ci`, Prettier `format:check`, `prisma:validate`, `prisma:generate`, `typecheck`, ESLint (`strictTypeChecked`), `npm run test:unit`, `npm run build`, and verification that `dist/server.js`, `dist/receiver.js`, and `dist/worker.js` exist.
2. **`docker-build-check`:** Builds the production `Dockerfile` stage to guarantee container packaging stays green.
3. **`staging-integration-tests`:** Uses an ephemeral Redis 7.4 service container and runs `prisma:migrate:deploy` + `npm run test:integration` **only** if `STAGING_DATABASE_URL` is configured in GitHub Repository Secrets. **Never** configure production secrets in CI test workflows.

---

## 8. Pre-Production Live Real-Channel Verification

Before enabling production channels, verify end-to-end delivery and measure real latency against dedicated **private test channels**:

1. Create private test channels (1 source + 1–2 destinations) and add your test bot + your own Telegram account as Administrator (with **Post Messages** & **Edit Messages**).
2. Configure test variables in local `.env` (never commit):
   ```dotenv
   BOT_TOKEN=<test-bot-token>
   DATABASE_URL=<staging-neon-url>
   REDIS_URL=<staging-redis-url>
   TRANSLATION_PROVIDER=openai
   OPENAI_API_KEY=<key>
   TEST_PRIVATE_SOURCE_CHANNEL_ID=-100...
   TEST_PRIVATE_DESTINATION_CHANNEL_ID=-100...
   TEST_PRIVATE_DESTINATION_CHANNEL_ID_2=-100...
   TEST_TELEGRAM_OWNER_USER_ID=<your-numeric-telegram-id>
   ```
3. Run preflight + live end-to-end verification:
   ```bash
   npm run preflight
   npm run test:e2e:live
   ```
4. Inspect the JSON latency summary (`textEndToEndLatencyMs`, `photoEndToEndLatencyMs`, `queueWaitMs`, `translationDurationMs`, `deliveryDurationMs`, `totalLatencyMs`) and confirm translated posts, media captions, and edit syncs rendered properly in each test destination channel.

---

## 9. Troubleshooting Runbook

| Symptom | First Diagnostic Step | Likely Cause & Resolution |
| --- | --- | --- |
| **Webhook updates not arriving** | Run `npm run webhook:info` and check receiver `/readyz`. | Check `lastErrorMessage` (TLS certificate chain, wrong `WEBHOOK_DOMAIN`, firewall blocking Telegram IPs, or `403` from mismatched `WEBHOOK_SECRET`). Re-run `npm run webhook:set` after updating secrets. |
| **Receiver returns HTTP 500 to Telegram** | Inspect receiver JSON logs for `DurableReceiptError` / `DATABASE_CONNECTION_ERROR`. | Neon PostgreSQL unreachable or pool exhausted. Check Neon console status and verify `DATABASE_URL` uses `-pooler` with `sslmode=verify-full`. Telegram automatically retries until 200 OK resumes. |
| **Posts stored in DB (`incoming_messages`), not delivered** | Check worker `/readyz`, `outbox_events` (`status = PENDING`), and Redis connectivity. | Worker process down or Redis evicted/unreachable. Restart `worker` process; `OutboxDispatcher` automatically claims & dispatches pending rows on startup. |
| **Deliveries stuck in `DELIVERING` or `UNCERTAIN`** | Query `deliveries` where `status IN ('DELIVERING', 'UNCERTAIN')` and check `dead_letter_jobs`. | Worker crashed mid-flight or Telegram timed out ambiguously. `DeliveryRecoveryService` automatically reclaims pre-send crashes and marks mid-flight ambiguity `UNCERTAIN` to prevent duplicate broadcasts; review `reconciliation_note` before manual retry. |
| **Repeated translation failures** | Inspect worker logs for `TranslationRateLimitError` / `TranslationProviderOutageError`. | Provider quota/key exhausted or outage. Switch `TRANSLATION_PROVIDER` (`openai` <-> `gemini`) + API key and redeploy worker; failed deliveries retry automatically per `TRANSLATION_FAILURE_POLICY`. |
| **High Telegram `429 Too Many Requests`** | Check `TELEGRAM_GLOBAL_RATE_LIMIT_MAX` & `TELEGRAM_PER_CHAT_MIN_INTERVAL_MS`. | Reduce `TELEGRAM_GLOBAL_RATE_LIMIT_MAX` (e.g. from `25` to `20`) or increase `TELEGRAM_PER_CHAT_MIN_INTERVAL_MS` (e.g. `1500`). BullMQ automatically respects Telegram's `retry_after`. |
| **Redis memory warning / evicted keys** | Run `redis-cli INFO memory` & `CONFIG GET maxmemory-policy`. | Confirm `maxmemory-policy` is `noeviction`. Lower `TRANSLATION_CACHE_TTL_SECONDS` (e.g. `43200`) or upgrade Redis memory tier. |

---

## 10. Rollback Strategy

### 1. Application Rollback (Zero-Downtime)
1. Re-deploy the previous known-good Docker image tag (e.g. `posta:v1.2.3`) for both `receiver` and `worker` services.
2. Confirm `/readyz` returns HTTP `200` on both processes and `npm run webhook:info` reports `lastErrorMessage: null`.
3. Any posts ingested during the bad release remain safely persisted in Neon PostgreSQL (`incoming_messages` / `outbox_events`) and are processed automatically by the rolled-back workers.

### 2. Database Migration Rollback
- Follow **expand-and-contract** schema design so new migrations remain backward-compatible with the previous application release during rollbacks (additive columns/indexes/constraints first; destructive drops only in a subsequent release).
- If a migration fails mid-execution:
  1. Halt rollout immediately (`prisma migrate deploy` leaves the migration marked unfinished and fails `npm run preflight`).
  2. Inspect `_prisma_migrations` and resolve via `npx prisma migrate resolve --rolled-back <migration_name> --config prisma7.config.ts` after reverting DDL, **or**
  3. For severe data/DDL corruption, restore from **Neon Point-in-Time Recovery (PITR)** to the pre-deploy UTC timestamp and swap the production endpoint.

### 3. Webhook / Transport Rollback
- If a domain/TLS change breaks webhook delivery:
  1. Restore the previous HTTPS endpoint or DNS record.
  2. Run `npm run webhook:set` (preserving `drop_pending_updates: false`) so Telegram flushes queued updates to the restored receiver.
  3. Only as a temporary emergency bridge when HTTPS ingress is down: stop all webhook receivers, run `npm run webhook:delete`, and start **one** temporary `TELEGRAM_MODE=polling` receiver until HTTPS ingress is restored.

### 4. Redis Incident Recovery
- If production Redis restarts or loses volatile state:
  1. Provision/restart healthy `rediss://` Redis with `noeviction`.
  2. Restart `receiver` and `worker` processes (or wait for `ioredis` auto-reconnect).
  3. `OutboxDispatcher` and `DeliveryRecoveryService` automatically reconcile any undelivered `PENDING` / `DISPATCHED` work directly from Neon PostgreSQL—no source posts are lost.
