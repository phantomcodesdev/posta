# Redis & BullMQ Infrastructure Setup

This document describes the local Docker Redis setup, connection management, BullMQ queue architecture, worker configuration, retry/reliability guarantees, and troubleshooting procedures for the Telegram Channel Distribution Bot.

> **Database Note:** Neon PostgreSQL is used for both development and production. Docker Compose runs **Redis only**—no local PostgreSQL container is provisioned.

---

## 1. Local Redis Docker Setup

Local development uses [docker-compose.yml](../docker-compose.yml) with `redis:7.4-alpine`:

- **Container name:** `posta-redis`
- **Network binding:** `127.0.0.1:6379:6379` (strictly localhost-only; never exposed publicly)
- **Persistence:** Named volume `posta_redis_data` mounted to `/data`, with Append-Only File (`--appendonly yes`, `--appendfsync everysec`) and periodic RDB snapshots (`--save 60 1000`)
- **Eviction policy:** `--maxmemory-policy noeviction` (mandatory for BullMQ so Redis never silently drops job data, locks, or queue state under memory pressure)
- **Restart policy:** `unless-stopped`
- **Health check:** `redis-cli ping` every `5s` (`timeout: 3s`, `retries: 5`)

### Start, Inspect, and Stop Commands

Run all commands from the project root (`/Users/Apple/Dev/posta`):

```bash
# Start Redis in the background and wait until healthy
docker compose up -d --wait

# Verify container status and health
docker compose ps

# Verify Redis responsiveness (expected output: PONG)
docker compose exec redis redis-cli ping

# Inspect critical BullMQ Redis settings
docker compose exec redis redis-cli CONFIG GET maxmemory-policy
docker compose exec redis redis-cli CONFIG GET appendonly

# View Redis container logs
docker compose logs -f redis

# Stop Redis while preserving persisted data volume
docker compose stop

# Stop and remove container (keeps volume posta_redis_data)
docker compose down

# Stop and permanently wipe local Redis data volume (dev reset only)
docker compose down -v
```

---

## 2. Redis Connection Management (`src/queue/connection.ts`)

All Redis connectivity is centralized through `createRedisConnectionManager(redisUrl, logger)`:

- **Environment source:** Reads `REDIS_URL` (validated via Zod in `src/config/env.ts`), supporting both `redis://` (local development) and `rediss://` (production TLS).
- **Zero per-job connection creation:**
  - All BullMQ `Queue` producers share a **single reusable `ioredis` connection** (`getQueueConnection()`).
  - Each BullMQ `Worker` receives **one dedicated blocking connection** (`createWorkerConnection(workerName)`) tracked by the manager because workers execute blocking Redis commands (`BZPOPMIN` / `BRPOPLPUSH`).
- **BullMQ-compliant options:**
  - `maxRetriesPerRequest: null` (required by BullMQ workers to avoid premature command timeouts during brief reconnects)
  - `enableReadyCheck: false` on worker connections (improves compatibility with managed Redis hosts)
  - Bounded reconnect backoff (`200ms * attempt`, capped at `5000ms`)
  - `connectTimeout: 10000ms`, `keepAlive: 30000ms`
- **Error & lifecycle safety:**
  - Every `Redis` client attaches `ready`, `reconnecting`, `close`, and `error` listeners immediately to prevent unhandled EventEmitter crashes and never logs credentials/passwords.
  - `checkEvictionPolicy()` warns if Redis is not running with `noeviction`.
  - `close()` cleanly executes `QUIT` across all managed connections (falling back to `disconnect()` only if needed).

---

## 3. Queue Responsibilities & Policies

Four separate BullMQ queues (`src/queue/queues/index.ts`, `src/queue/queues/queue-config.ts`, `src/queue/jobs/job-types.ts`) decouple incoming post/album sealing, per-user distribution fan-out, external translation I/O, and Telegram delivery rate limits:

| Queue Name | Responsibility | Stable `jobId` Format | Attempts | Backoff + Jitter | Default Worker Concurrency | Retention Policy |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`incoming-posts`** | Validate durable incoming post / seal multi-item `IncomingMediaGroup` albums and dispatch per-user distribution jobs via transactional outbox. | `incoming-post__<incomingPostId>` / `incoming-mg__<groupId>` | `5` | Exponential, `1000ms` base, `0.25` jitter | `5` | Completed: `1h` / max `1,000`; Failed: `7d` / max `5,000` |
| **`user-distributions`** | Load one user's active posting-verified destinations, group by `targetLanguage`, create durable `Delivery` rows, deduplicate `Translation` records (`FOR SHARE`), and enqueue translation or direct delivery jobs. | `user-dist__<userId>__<incomingPostId>` | `5` | Exponential, `1000ms` base, `0.25` jitter | `6` | Completed: `1h` / max `2,000`; Failed: `7d` / max `5,000` |
| **`translations`** | Translate a post/caption into one unique `(contentFingerprint, configFingerprint, targetLanguage, provider)` via OpenAI or Gemini and fan out waiting deliveries atomically. | `translation__<translationId>` | `5` | Exponential, `1500ms` base, `0.30` jitter | `6` | Completed: `1h` / max `2,000`; Failed: `7d` / max `5,000` |
| **`deliveries`** | Deliver an isolated per-user, per-destination post, media, album, or edit sync via Telegram Bot API with global + per-chat rate-limit compliance (`retry_after`) and record delivery status, attempts, and latency metrics in Neon. | `delivery__<deliveryRecordId>` | `6` | Exponential, `1500ms` base, `0.30` jitter | `10` | Completed: `1h` / max `5,000`; Failed: `7d` / max `10,000` |

> **Architecture Evolution Note:** Separating `incoming-posts`, `user-distributions`, `translations`, and `deliveries` isolates album sealing, per-tenant fan-out, external LLM translation latency/quotas, and Telegram Bot API rate limits into independently tunable worker pools.

### Key Safety Rules

- **Typed & Zod-validated payloads:** Every enqueue helper validates input with Zod before writing to Redis; workers re-validate payloads and throw `UnrecoverableError` on malformed jobs instead of wasting retries.
- **No colons in `jobId`:** Custom IDs use `__` separators (sanitizing any `:`) to stay 100% compatible with BullMQ's Redis key conventions.
- **No unlimited retries:** Every queue enforces a strict retry ceiling (`5` or `6` attempts) with exponential backoff and BullMQ v6 native `jitter`.

---

## 4. Worker Configuration & Reliability

Workers are created via `createManagedWorker()` (`src/workers/worker-factory.ts`) and orchestrated with `createWorkerRegistry()` (`src/workers/index.ts`):

- **Zero idle busy-polling:** BullMQ workers wait on blocking Redis commands when queues are empty, consuming negligible CPU.
- **Configurable concurrency & rate limiting:** Each worker supports independent `concurrency` and optional BullMQ `limiter` settings.
- **Crash survival (stalled-job recovery):** Active jobs hold a Redis lock (`lockDuration: 30s` / `45s`). If a worker crashes mid-job, BullMQ's stall checker (`stalledInterval: 30s`, `maxStalledCount: 2`) automatically returns the job to the wait queue for another healthy worker.
- **Graceful shutdown:** Calling `stop()` / `close()` invokes `worker.close()` to drain currently active jobs before closing the worker's dedicated Redis connection.
- **Observability:** Structured Pino events capture `ready`, `active` (including `queueWaitMs`), `completed` (including `processingDurationMs`), `failed` (distinguishing retryable vs terminal failures), `stalled`, and `error`.

### End-to-End Idempotency Boundary

BullMQ's deterministic `jobId` prevents duplicate queueing while a job remains in Redis, **but BullMQ deduplication alone is NOT sufficient for end-to-end delivery idempotency** (for example, once a completed job is evicted from Redis after retention expiry, or if a worker crashes immediately after a Telegram API call succeeds). End-to-end idempotency is enforced in Neon PostgreSQL via unique constraints on `IncomingMessage(sourceId, telegramChannelId, telegramMessageId)`, `Translation(contentFingerprint, configFingerprint, targetLanguage, provider)`, and `Delivery(userId, incomingMessageId, destinationId)`, combined with atomic status transitions and Redis crash-after-send delivery receipt markers (`DeliveryReceiptStore`).

---

## 5. Troubleshooting

| Symptom | Likely Cause | Resolution |
| :--- | :--- | :--- |
| `ECONNREFUSED 127.0.0.1:6379` | Docker Desktop or Redis container is not running | Start Docker Desktop, then run `docker compose up -d --wait` and verify `docker compose ps`. |
| `Port 6379 is already allocated` | Another local Redis instance (e.g., Homebrew `redis`) is bound to port `6379` | Stop the conflicting service (`brew services stop redis`) or map a different localhost port in `docker-compose.yml` and update `REDIS_URL` in `.env`. |
| BullMQ warning: `Eviction policy is ...` | Managed or custom Redis uses `allkeys-lru` / `volatile-lru` instead of `noeviction` | Configure Redis with `maxmemory-policy noeviction` (already enforced in `docker-compose.yml`). |
| `MaxRetriesPerRequestError` on worker startup | A Redis client without `maxRetriesPerRequest: null` was passed to a `Worker` | Always allocate worker connections through `connectionManager.createWorkerConnection()`. |
| Jobs stay in `active` after force-killing a worker | Lock has not yet expired (`lockDurationMs`) | Wait for `stalledIntervalMs` (default `30s`) while any worker is running; BullMQ will recover and re-queue the stalled job automatically. |
