# Phase 15: Retry System, Error Handling and Automatic Recovery

This document describes Posta's failure classification taxonomy, bounded jittered retry architecture, persistent delivery attempt ledger, crash/outage recovery mechanisms, honest reconciliation of ambiguous Telegram delivery outcomes, structured operational logging, and multi-sink operational alerting.

---

## 1. Failure Classification Matrix

All failures across Telegram Bot API, translation providers (OpenAI / Gemini), Neon PostgreSQL / Prisma, Redis / BullMQ, network transport, and input validation pass through [`src/reliability/error-classifier.ts`](../src/reliability/error-classifier.ts) (`classifyFailure`). Every error is classified into one of three distinct categories:

| Category | Examples | Handling Strategy |
| :--- | :--- | :--- |
| **`temporary`** | Network timeouts before send (`ENOTFOUND`, `ECONNREFUSED`), Telegram `5xx` / `408`, Telegram `429 retry_after`, OpenAI/Gemini `429` / `503` / timeouts, Redis socket disconnect / `LOADING` / `CLUSTERDOWN`, Neon PostgreSQL `P1001`/`P1002`/`P1017`/`P2024`/`P2028`/`P2034` & SQLSTATE `08xxx`/`40001`/`40P01`/`53300`/`57P0x`. | Retryable with bounded exponential backoff + random jitter, provider `Retry-After` respect, shared cooldowns, and maximum attempt limits. |
| **`permanent`** | Bot lacks destination posting permissions (`403`, `not enough rights`), invalid/deleted destination (`chat not found`), unsupported media type (`STICKER`/`VIDEO_NOTE` edit, media > 50MB), invalid request/content parameters, invalid API key (`401`), unsupported language, Prisma constraint/validation errors (`P2002`/`P2003`/`P2025`), corrupt job schema (`ZodError`). | Never retried (`UnrecoverableError`). Persisted immediately as `PERMANENT_FAILED` / `FAILED` (or `SKIPPED` for unsupported Bot API operations) + `DeadLetterJob`. Permission denials mark ONLY that user's destination as `PERMISSION_ERROR`. |
| **`ambiguous`** | Mid-flight Telegram send timeout (`TelegramAmbiguousTimeoutError`, `ETIMEDOUT`/`ECONNRESET`/`UND_ERR_BODY_TIMEOUT` after transmission started), partial multi-batch album failure (`TelegramPartialAlbumDeliveryError`), or worker crash after `externalSendStartedAt` without a cached receipt. | **Never blindly retried.** Persisted as `DeliveryAttemptStatus.AMBIGUOUS` + `DeliveryStatus.UNCERTAIN` + `DeadLetterJob` for operator reconciliation to prevent duplicate channel broadcasts. |

---

## 2. Bounded Retry Strategy & Anti-Retry-Storm Protection

Implemented in [`src/reliability/retry-policy.ts`](../src/reliability/retry-policy.ts), [`src/queue/queues/queue-config.ts`](../src/queue/queues/queue-config.ts), [`src/distribution/rate-limiter.ts`](../src/distribution/rate-limiter.ts), and [`src/queue/connection.ts`](../src/queue/connection.ts):

- **Bounded attempts:** Every queue enforces finite attempts (`INCOMING_POSTS: 5`, `USER_DISTRIBUTION: 5`, `TRANSLATIONS: 5`, `DELIVERIES: 6`; `OutboxEvent: 10`; rate-limit delay budget: `maxRateLimitAttempts = 10`). Unlimited retries are prohibited.
- **Capped exponential backoff with random jitter:** `computeRetryDelayMs(policy, attemptNumber, options)` caps exponential growth at provider-specific ceilings (`30s–60s`) and applies random jitter (`25%–35%`) so concurrently failing jobs never wake up in lockstep.
- **Telegram `retry_after` & per-chat pacing:** `TelegramRateLimiter` persists per-channel `429 retry_after` cooldowns monotonically in Redis (with local fallback) plus positive jitter, moving jobs cleanly via BullMQ `moveToDelayed` + `DelayedError` without burning attempts or spamming Telegram.
- **Provider-specific translation cooldowns (`ProviderCooldownCoordinator`):** When OpenAI or Gemini returns `429` (`Retry-After`) or `503` outages, a shared Redis-backed cooldown (`posta:provider-cooldown:<provider>`) activates so parallel translation workers defer via `TranslationRateLimitedSignal` instead of creating a retry storm against a degraded provider.
- **Jittered Redis reconnects:** `buildJitteredRedisReconnectDelay` spreads out ioredis reconnects across workers after a Redis interruption.

---

## 3. Delivery Attempt Persistence & Full Pipeline Visibility

Migration [`20261122073000_add_delivery_attempts/migration.sql`](../prisma/migrations/20261122073000_add_delivery_attempts/migration.sql) adds the append-only `delivery_attempts` (`DeliveryAttempt`) table recording every external attempt (`attemptNumber`, `jobId`, `attemptToken`, `status`, `errorCategory`, `errorCode`, `errorMessage`, `retryAfterMs`, `nextRetryAt`, `telegramMessageId`, `durationMs`, `startedAt`, `completedAt`).

[`DeliveryRecoveryService`](../src/reliability/recovery.service.ts) exposes:

- **`getPipelineRecoverySummary()`** — answers all 7 operational state questions in one snapshot:
  1. **Received** (`IncomingMessage` counts by status)
  2. **Queued** (`OutboxEvent` counts + BullMQ queue depths)
  3. **Translated** (`Translation` counts by status)
  4. **Attempted** (`DeliveryAttempt` total and breakdown by status)
  5. **Succeeded** (`Delivery.DELIVERED` + completed `DeliveryEditSync`)
  6. **Failed** (`Delivery.FAILED`, `DeliveryEditSync.FAILED`, unresolved `DeadLetterJob`)
  7. **Needs recovery** (stale `RECEIVED` posts, pending/stale-lease outbox rows, stranded post-translation deliveries, stale pre-send/post-send `DELIVERING` rows, `UNCERTAIN` deliveries, stale `SYNCING` edits, unresolved DLQ entries)
- **`inspectFailedJobs()`** — returns unresolved `DeadLetterJob` records joined with their `Delivery` and ordered `DeliveryAttempt[]` history.

---

## 4. Automatic Crash, Restart & Outage Recovery

```mermaid
flowchart TD
    A["Process Startup / Periodic Reconcile Sweep"] --> B["1. Orphaned RECEIVED IncomingMessages<br/>Missing OutboxEvent -> Re-enqueue INCOMING_POSTS"]
    A --> C["2. Pending & Expired-Lease OutboxEvents<br/>FOR UPDATE SKIP LOCKED -> Publish to BullMQ"]
    A --> D["3. Stranded PENDING Deliveries & EditSyncs<br/>Translation COMPLETED -> Enqueue DELIVERIES"]
    A --> E["4. Crashed Pre-Send DELIVERING<br/>externalSendStartedAt IS NULL -> Reclaim & Retry"]
    A --> F["5. Crashed Post-Send DELIVERING<br/>externalSendStartedAt IS NOT NULL"]
    F -- "Cached receipt in Redis<br/>DeliveryReceiptStore" --> G["Commit DELIVERED +<br/>Persist MessageSyncMapping<br/>(0 duplicate Telegram sends)"]
    F -- "No receipt exists" --> H["Mark UNCERTAIN +<br/>Record AMBIGUOUS Attempt +<br/>Record DeadLetterJob"]
    A --> I["6. Orphaned SYNCING EditSyncs<br/>Reclaim to RETRYING (edit-idempotent)"]
```

- **Redis interruption:** `channel_post` ingestion writes solely to PostgreSQL (`IncomingMessage` + `OutboxEvent`). While Redis is unreachable, `OutboxDispatcher` catches publication errors, applies jittered backoff without crashing, and drains all pending events automatically when Redis recovers.
- **Neon PostgreSQL interruption:**
  - During update reception: `SafePoller` catches `DurableReceiptError`, refuses to advance `committedOffset`, backs off, and lets Telegram redeliver the update once Neon returns.
  - During background processing: workers classify transient Prisma/pg errors as `temporary` and retry cleanly via BullMQ.
  - After Telegram already accepted a send: `DeliveryReceiptStore` caches the `telegramDestinationMessageId` in Redis immediately after Telegram responds. On retry or reconciliation after Neon recovers, Posta commits `DELIVERED` + `MessageSyncMapping` from the cached receipt without calling Telegram twice.
- **Graceful shutdown:** LIFO shutdown (`Telegram Bot -> Alert Monitor -> Processing Pipeline [OutboxDispatcher -> Workers -> Queues] -> Temp Media -> Redis -> PostgreSQL`) lets in-flight jobs finish before closing connections.

---

## 5. Honest Handling of Ambiguous Delivery Outcomes

Telegram's Bot API does **not** support client-provided idempotency keys on `sendMessage`, `sendPhoto`, `sendMediaGroup`, etc. Therefore, **mathematical exactly-once delivery across arbitrary network partitions or process crashes is impossible** when a failure occurs after HTTP request transmission and before the response arrives.

Posta minimizes duplicate broadcasts honestly by splitting the delivery window:

1. **Before `externalSendStartedAt`:** Guaranteed not sent → safe automatic retry (**at-least-once**).
2. **After Telegram responds, before PostgreSQL commits:** Cached in `DeliveryReceiptStore` (Redis) → automatically reconciled to `DELIVERED` + `MessageSyncMapping` with **zero duplicate send**.
3. **Between HTTP transmit and response receipt (irreducible ambiguity window):** Marked `DeliveryStatus.UNCERTAIN` + `DeliveryAttemptStatus.AMBIGUOUS` + `DeadLetterJob` (**at-most-once** on ambiguous outcomes; never blindly retried). Operators can explicitly resolve after inspecting the destination channel via:
   - `recoveryService.reconcileUncertainAsDelivered(...)` (confirms message landed, creates `MessageSyncMapping`, resolves DLQ)
   - `recoveryService.reconcileUncertainForRetry(...)` (confirms message never landed, resets to `PENDING`, enqueues controlled retry, resolves DLQ)

---

## 6. Privacy-Safe Operational Logging

[`src/reliability/operational-logger.ts`](../src/reliability/operational-logger.ts) and [`src/workers/worker-factory.ts`](../src/workers/worker-factory.ts) emit structured logs on every attempt, retry, failure, and recovery containing:
- `errorType`, `errorCategory`, `jobId`, `deliveryId`, `userId` (internal ID only), `destinationId`, `destinationChannelId`, `attemptNumber`, `maxAttempts`, `retryDelayMs`, `nextRetryAt`, and `finalStatus`.
- All error messages pass through `redactSecrets` (`BOT_TOKEN`, `DATABASE_URL`, `REDIS_URL`, OpenAI/Gemini keys, Bearer tokens are scrubbed), and raw private channel message contents are never logged.

---

## 7. Operational Alerting

[`src/reliability/alert-monitor.ts`](../src/reliability/alert-monitor.ts) evaluates all 6 alert conditions on a configurable interval (`ALERT_EVALUATION_INTERVAL_MS`, default `30s`) with cooldown deduplication (`ALERT_COOLDOWN_MS`, default `5m`) and automatic `resolved` notifications:

| Alert Type | Severity | Trigger Condition |
| :--- | :--- | :--- |
| `DATABASE_UNAVAILABLE` | `critical` | Neon PostgreSQL `ping()` health probe fails. |
| `REDIS_UNAVAILABLE` | `critical` | Redis `ping()` health probe fails. |
| `WORKER_UNAVAILABLE` | `critical` | Any registered BullMQ worker reports `running === false`. |
| `REPEATED_TRANSLATION_FAILURES` | `warning` | Consecutive translation failures ≥ `ALERT_TRANSLATION_FAILURE_THRESHOLD` (default `5`). |
| `LARGE_FAILED_JOB_BACKLOG` | `warning` | Unresolved `DeadLetterJob` + `OutboxEvent.DEAD_LETTER` ≥ `ALERT_FAILED_JOB_BACKLOG_THRESHOLD` (default `20`). |
| `HIGH_DELIVERY_FAILURE_RATE` | `critical` | Recent delivery failure rate ≥ `ALERT_DELIVERY_FAILURE_RATE_THRESHOLD` (default `25%`) with sample size ≥ `ALERT_DELIVERY_FAILURE_MIN_SAMPLES` (default `10`). |

Alerts dispatch asynchronously across pluggable sinks that operate **even when PostgreSQL or Redis are down**:
- **Structured Logger Sink** (always enabled — ready for Datadog, Loki, CloudWatch, Axiom).
- **Webhook Sink** (enabled when `ALERT_WEBHOOK_URL` is configured — Slack, Discord, PagerDuty, or custom endpoint).
- **Telegram Admin Chat Sink** (enabled when `ALERT_TELEGRAM_CHAT_ID` is configured).
