# Durable Message Processing & BullMQ Orchestration

This document describes the Phase 10 durable asynchronous processing pipeline separating Telegram update reception from user fan-out, language grouping, translation, and destination delivery.

---

## 1. End-to-End Processing Flow

```mermaid
flowchart LR
    TG["Telegram channel_post / edited_channel_post"] --> INGEST["SourcePostIngestionService"]
    INGEST -->|Single PostgreSQL TX| DB1["IncomingMessage (RECEIVED) + OutboxEvent (PENDING)"]
    DB1 --> DISP["OutboxDispatcher (FOR UPDATE SKIP LOCKED)"]
    DISP -->|Publish + Mark DISPATCHED| Q1["Queue: incoming-posts"]
    Q1 --> W1["Worker 1: incoming-posts-worker"]
    W1 -->|Verify User + Source Active| DB2["IncomingMessage (PROCESSING) + OutboxEvent"]
    DB2 --> DISP
    DISP --> Q2["Queue: user-distributions"]
    Q2 --> W2["Worker 2: user-distribution-worker"]
    W2 -->|Lookup Active Destinations + Group by Language| DB3["Delivery (PENDING) + Canonical Translation + OutboxEvent"]
    DB3 --> DISP
    DISP -->|Needs Translation| Q3["Queue: translations"]
    DISP -->|Cached Translation / Media-Only| Q4["Queue: deliveries"]
    Q3 --> W3["Worker 3: translations-worker"]
    W3 -->|Commit Translation COMPLETED + Fan-out Waiting Deliveries| DB4["OutboxEvent (DELIVERIES)"]
    DB4 --> DISP
    Q4 --> W4["Worker 4: deliveries-worker"]
    W4 -->|Atomic Claim + Receipt Cache + Commit DELIVERED| DB5["Delivery (DELIVERED / RETRYING / FAILED / UNCERTAIN)"]
    W1 & W2 & W3 & W4 -->|Attempts Exhausted / UnrecoverableError| DLQ["PostgreSQL: dead_letter_jobs"]
```

---

## 2. Why PostgreSQL Is the Durable Source of Truth (Transactional Outbox)

PostgreSQL (Neon) and Redis (BullMQ) are **two separate distributed systems** with no distributed two-phase commit (2PC) transaction. Writing to PostgreSQL and then calling `queue.add(...)` in Redis is **not atomic**:

- If Redis is temporarily unreachable after PostgreSQL commits, a naive producer would drop the job.
- If the Node.js process crashes between the PostgreSQL commit and Redis insertion, the work would be stranded indefinitely.
- If Redis were updated before PostgreSQL commits, workers could observe uncommitted/missing rows or process rolled-back transactions.

### How the Transactional Outbox Solves This

1. **Single ACID Database Transaction:** Every stage transition commits its domain mutation (`IncomingMessage`, `Delivery`, `Translation`) **together with** its `outbox_events` rows inside one PostgreSQL transaction (`prisma.$transaction`).
2. **Concurrent-Safe Claiming (`FOR UPDATE SKIP LOCKED`):** [outbox-dispatcher.ts](file:///Users/Apple/Dev/posta/src/queue/outbox/outbox-dispatcher.ts) claims batches of `PENDING` events (and expired `DISPATCHING` leases from crashed instances) using PostgreSQL `SELECT ... FOR UPDATE SKIP LOCKED`, making horizontal scaling across multiple app replicas safe.
3. **Post-Publish Acknowledgement:** An `OutboxEvent` is transitioned to `DISPATCHED` **strictly after** `queue.add(...)` succeeds against Redis. If Redis fails transiently, the row returns to `PENDING` with bounded exponential backoff + jitter (`attempts < maxAttempts`) or transitions to `DEAD_LETTER` + `dead_letter_jobs` once exhausted.
4. **Low Latency + Guaranteed Recovery:** Producers invoke `outboxDispatcher.nudge()` (best-effort) right after a transaction commits for sub-10ms dispatch in healthy conditions, while the periodic polling and lease-reclaim loop guarantees recovery after crashes or Redis/PostgreSQL outages.

---

## 3. Four-Stage Queue Separation & Lightweight Payloads

| Queue | Job Name | Purpose | Default Concurrency | Lock / Retry Policy |
| :--- | :--- | :--- | :---: | :--- |
| `incoming-posts` | `process-incoming-post` | Validate persisted post, verify active `User` and `Source`, schedule per-user distribution | `5` | 30s lock, 5 attempts, exp backoff 1s + 25% jitter |
| `user-distributions` | `prepare-user-distribution` | Load user settings & verified active destinations, group by `targetLanguage`, create `Delivery` rows, deduplicate canonical `Translation` rows | `6` | 30s lock, 5 attempts, exp backoff 1s + 25% jitter |
| `translations` | `translate-post` | Execute slow translation provider work (Phase 11) outside DB locks; fan out waiting `Delivery` rows on completion | `6` | 45s lock, 5 attempts, exp backoff 1.5s + 30% jitter |
| `deliveries` | `deliver-post` | Atomically claim `Delivery`, execute destination publishing (Phase 12), reconcile receipts, record latency metrics | `10` | 30s lock, 6 attempts, exp backoff 1.5s + 30% jitter |

### Isolation & Deduplication Guarantees

- **No Head-of-Line Blocking:** Slow translation calls run strictly in `translations` and never block `incoming-posts`, `user-distributions`, or media-only `deliveries`.
- **Small Redis Payloads:** BullMQ jobs carry **only stable identifiers** (`incomingPostId`, `userId`, `translationId`, `deliveryRecordId`, timestamps). Full text bodies, captions, formatting entities, and Telegram media descriptors remain in PostgreSQL (`incoming_messages`).
- **Multi-User Translation Reuse Without Cross-Contamination:** Canonical translations are keyed by `(contentFingerprint, configFingerprint, targetLanguage, provider)`. Multiple users sharing a source channel with default settings share a single `Translation` row and a single `translations` job; users with custom tone/instructions get an isolated `configFingerprint`.
- **Zero Fan-Out Race Condition:** Both `prepareUserDistribution` (`SELECT ... FROM translations WHERE id = $1 FOR UPDATE`, sorted alphabetically by `targetLanguage` to prevent deadlocks) and `executeTranslation` (`UPDATE translations SET status = 'COMPLETED'`) serialize on the canonical `Translation` row so concurrent users can never strand a `PENDING` delivery.

---

## 4. Idempotency & Limitations of Exactly-Once Delivery with Telegram

### Database-Backed Deduplication

- **Incoming Posts:** `incoming_messages` enforces `@@unique([sourceId, telegramChannelId, telegramMessageId])`. Duplicate updates produce zero new `IncomingMessage` or `OutboxEvent` rows.
- **Logical Deliveries:** `deliveries` enforces both `@@unique([userId, incomingMessageId, destinationId])` and a deterministic unique `idempotency_key` (`delivery:<userId>:<incomingMessageId>:<destinationId>`).
- **Atomic Claim Guard:** `claimForDelivery()` transitions a delivery to `DELIVERING` strictly via `WHERE status IN ('PENDING', 'QUEUED', 'RETRYING')` with a fresh `attempt_token`. Repeated jobs seeing `DELIVERED`, `SKIPPED`, or `UNCERTAIN` exit immediately without sending again.

### Why Strict Exactly-Once Delivery Is Impossible Across Telegram's Bot API

Telegram's Bot API (`sendMessage`, `sendPhoto`, `sendVideo`, `sendDocument`, etc.) does **not** support client-provided idempotency keys (`Idempotency-Key` or deduplicated `client_message_id`). Consequently, there is an irreducible uncertainty window between:

1. Our worker transmitting the HTTP request to Telegram (and Telegram publishing the post to the channel), and
2. Our worker receiving Telegram's response (`message_id`) and committing `status = DELIVERED` in PostgreSQL.

If the worker crashes or loses power/network **mid-flight inside that window**, no external system can prove with 100% certainty whether Telegram already published the message.

### Three-Tier Crash Recovery & Reconciliation Strategy

| Crash Point | Durable State Observed | Recovery Behavior | Duplicate Risk |
| :--- | :--- | :--- | :--- |
| **Before external send** | `status = DELIVERING`, `external_send_started_at IS NULL` | Reclaimed automatically to `RETRYING` and re-enqueued safely (`reclaimStaleBeforeExternalSend`) | **Zero** — send never started |
| **After Telegram responds, before PostgreSQL commit** | Receipt cached in Redis (`delivery-receipt:<deliveryId>`) containing `telegramDestinationMessageId` | Next retry or reconciler reads the cached receipt and commits `DELIVERED` in PostgreSQL **without calling Telegram again** | **Zero** — reconciled from receipt |
| **Mid-flight HTTP crash (after send started, no response)** | `status = DELIVERING`, `external_send_started_at IS NOT NULL`, no Redis receipt | Marked `DeliveryStatus.UNCERTAIN` with `reconciliation_note` + durable `dead_letter_jobs` entry (`CRASH_AFTER_EXTERNAL_SEND_STARTED`) instead of blindly double-posting | **Protected** — requires explicit verification before manual replay |

---

## 5. Worker Management, Retries & Operational Visibility

- **Configurable Concurrency:** Controlled per stage via `WORKER_CONCURRENCY_INCOMING`, `WORKER_CONCURRENCY_DISTRIBUTION`, `WORKER_CONCURRENCY_TRANSLATION`, and `WORKER_CONCURRENCY_DELIVERY`.
- **Bounded Retries Only:** Every queue enforces finite attempts (`5–6`), exponential backoff, and BullMQ v6 native `jitter` (`0.25–0.30`). Schema-corrupt or permanently missing records throw `UnrecoverableError` immediately.
- **Stalled Job Recovery:** Each worker uses a dedicated blocking Redis connection with explicit `lockDuration`, `stalledInterval`, and `maxStalledCount`.
- **Durable Dead-Letter Storage:** Exhausted jobs (and exhausted outbox events) are persisted in `dead_letter_jobs` in PostgreSQL and update their parent domain record to `FAILED` while BullMQ retains failed metadata for 7 days.
- **Graceful Shutdown Order (LIFO):** Stop Telegram bot ingestion → Stop outbox dispatcher (await active cycle) → Drain and close all 4 workers → Close BullMQ queues → Close Redis connections → Disconnect PostgreSQL pool.
- **Operational Visibility:** `pipeline.getOperationalSnapshot()` aggregates live BullMQ queue depths, per-worker counters (`completed`, `failed`, `terminalFailures`, `stalled`, `running`), PostgreSQL outbox metrics (`pending`, `dispatching`, `dispatched`, `deadLetter`, oldest pending timestamp), and unresolved dead-letter counts by queue.
