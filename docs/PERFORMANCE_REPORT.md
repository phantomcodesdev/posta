# Phase 16: Performance Report & Concurrency Engineering

## 1. Executive Summary

This report documents the baseline profiling, targeted optimizations, controlled before-and-after measurements, concurrency architecture, and remaining external latency limitations of the multi-user Telegram Distribution Bot (`posta`).

All optimizations were guided strictly by empirical stage-by-stage measurements collected against the live **Neon PostgreSQL** database (`us-east-1` pooler) and local **Redis 7.4 + BullMQ** stack using the reproducible benchmark harness ([scripts/benchmark-pipeline.ts](../scripts/benchmark-pipeline.ts)), **without compromising transactional outbox durability, crash-after-send receipt reconciliation, idempotency, or per-user tenant isolation**.

### Key Outcomes (Before vs. After)

- **Ordinary text post end-to-end latency (p95):** reduced from **12,945 ms → 3,634 ms** (`-71.9%`, **3.56x faster**), bringing end-to-end delivery squarely inside the **3–5 second target** even across a ~205–263 ms remote transatlantic database RTT.
- **5-user shared-source ingestion (`handleChannelUpdate`):** reduced from **5,783 ms → 619 ms** (`-89.3%`, **9.34x faster**).
- **5-user shared-source end-to-end completion (10 deliveries):** reduced from **23,695 ms → 4,662 ms** (`-80.3%`, **5.08x faster**), eliminating an 8.3x `FOR UPDATE` row-lock convoy.
- **23-destination / 3-language fan-out (10 `pt`, 8 `es`, 5 `de`):** reduced from **20,472 ms → 7,202 ms** (`-64.8%`, **2.84x faster**) while invoking the external translation API **exactly 3 times** (not 23).
- **Multi-user concurrent burst fairness (1 heavy user with 23 destinations + 3 light users):** light users completed in **4,567 ms** (down from **11,697 ms**, `-61.0%`), finishing well ahead of the heavy broadcast (**6,595 ms**, down from **21,320 ms**).

---

## 2. Measurement Methodology & Test Environment

### Instrumentation

Lightweight, O(1)-memory telemetry was added before any optimization in [src/performance/metrics.ts](../src/performance/metrics.ts) and wired across:

- **Ingestion ([src/services/source/source-post-ingestion.service.ts](../src/services/source/source-post-ingestion.service.ts)):** Telegram update reception total, database source-lookup duration, and durable incoming record + outbox creation duration.
- **Queue & Workers ([src/workers/worker-factory.ts](../src/workers/worker-factory.ts)):** Queue waiting time (`startedAt - job.timestamp`), worker execution duration, and retry rate across all 4 BullMQ queues.
- **Translation & Delivery ([src/services/distribution/pipeline-stages.service.ts](../src/services/distribution/pipeline-stages.service.ts)):** Translation execution duration, cache hit rate, Telegram delivery duration, and true end-to-end latency (`deliveredAt - incomingMessage.receivedAt`).
- **Node.js Runtime:** `monitorEventLoopDelay({ resolution: 20 })` (mean, p95, max) and `process.memoryUsage()` (`heapUsedMb`, `heapTotalMb`, `rssMb`), exposed via `runtime.getPerformanceSnapshot()`.

### Benchmark Conditions

- **Reproducible command:** `npm run perf:benchmark` ([scripts/benchmark-pipeline.ts](../scripts/benchmark-pipeline.ts))
- **Runtime:** Node.js `v24.18.0`, macOS host
- **Database:** Live Neon PostgreSQL (`us-east-1` pooler) — measured single-query RTT p50 **263 ms** (baseline) / **205 ms** (post-optimization); cold connection spikes up to 1.5–1.7 s.
- **Queue / Coordination:** Local Docker Redis `7.4-alpine` (`appendonly yes`, `noeviction`), BullMQ `6.4.2`.
- **Simulated External API Latencies (controlled, deterministic — zero real Telegram channel spam):**
  - Translation provider HTTP call: **180 ms** fixed latency per uncached API request.
  - Telegram Bot API send call (`sendMessage` / `sendMediaGroup`): **40 ms** fixed latency per request.
- **Workloads Tested:**
  1. **Workload 1:** 6 sequential ordinary text posts (1 user → 1 destination).
  2. **Workload 2:** 1 post fanned out to **23 destinations** across **3 languages** (10 `pt`, 8 `es`, 5 `de`).
  3. **Workload 3:** 1 post in a **shared source** registered by **5 independent users** (2 destinations each = 10 deliveries across `es` and `fr`).
  4. **Workload 4:** **Concurrent burst & fairness** — 1 heavy user (23 destinations) + 3 light users (1 destination each) firing simultaneously.

---

## 3. Baseline Measurements (Before Optimization — Run `85887337`)

Before changing any pipeline code, the baseline run revealed severe database round-trip amplification and lock contention:

| Stage / Workload Metric | Baseline Value (BEFORE) | Root Cause Identified |
|---|---|---|
| Raw Neon single-query RTT (p50) | 263 ms | Remote cross-region TCP + TLS RTT |
| W1 Ingestion `dbLookup` avg | **636.45 ms** | Prisma `include: { user: { settings, destinations } }` executed multiple sequential queries loading full settings & destination rows unused during ingestion |
| W1 Ingestion `durableRecord` avg | **906.93 ms** | Interactive `prisma.$transaction` cost 4 sequential RTTs (`BEGIN`, `INSERT incoming`, `INSERT outbox`, `COMMIT`) |
| W1 Translation duration avg (180 ms API) | **409.67 ms** | `TranslationCache.get()` ran a redundant Neon `findReusable` query (~230 ms) on every Redis cache miss even though Stage 3 already loaded the `Translation` row from PostgreSQL |
| W1 Worker processing avg / p95 | **2,522 ms / 3,549 ms** | Stage 1 (~6 RTTs), Stage 2 (~7–17 RTTs), Stage 3 (~12 RTTs), Stage 4 (~11 sequential RTTs per delivery!) + 3 RTTs per outbox hop |
| W1 True E2E p50 / p95 | **9,863 ms / 12,945 ms** | ~45 sequential Neon RTTs per ordinary text post |
| W1 Wall-clock E2E p50 / p95 | **11,323 ms / 14,157 ms** | Far above the 3–5 s target |
| W2 23-dest fan-out total / E2E p95 | **20,472 ms / 17,856 ms** | O(4L) loop inside Stage 2 + 11 sequential RTTs per delivery + `pg.Pool` max=10 starving 10 delivery workers (`queueWait` p95 = **4,068 ms**) |
| W3 5-user shared source ingestion | **5,783 ms** (`durableRecord`: 5,163 ms) | Sequential `for (const binding of activeBindings)` opening 5 separate 4-RTT transactions (~20 sequential RTTs) |
| W3 5-user shared source worker p95 | **10,514 ms** (max **13,241 ms**) | **Row-lock convoy:** all 5 Stage 2 jobs acquired exclusive `SELECT ... FOR UPDATE` on the same 2 `translations` rows and held the lock across 8 Neon RTTs (~2.1 s each × 5 users) |
| W3 5-user total / E2E p95 | **23,695 ms / 17,727 ms** | Sequential ingestion + Stage 2 lock convoy |
| W4 Burst — 3 light users completed | **11,697 ms** | Un-interleaved outbox dispatch + pool contention + heavy Stage 4 latency |
| W4 Burst — all 26 deliveries completed | **21,320 ms** | Same as above |

---

## 4. Optimizations Implemented

Every optimization preserves full PostgreSQL durability, transactional outbox guarantees, crash-after-send Redis receipt reconciliation, and per-user tenant isolation.

### 4.1 Lean Single-RTT Ingestion Lookup & Atomic Multi-User Batch Persistence

- **[src/repositories/source.repository.ts](../src/repositories/source.repository.ts):** Added `findActiveIngestionBindingsByTelegramChannelId()`, executing **1 single SQL `JOIN` + aggregated active-destination count** instead of Prisma's multi-query nested `include` of full settings and destination rows.
- **[src/repositories/incoming-message.repository.ts](../src/repositories/incoming-message.repository.ts):** Added `recordBatchIdempotently()`, using **1 atomic PostgreSQL data-modifying CTE** (`UNNEST` → `INSERT INTO incoming_messages ... ON CONFLICT DO NOTHING RETURNING` → `INSERT INTO outbox_events`) with zero explicit `BEGIN`/`COMMIT` network round-trips. Persistence for 1 user OR 50 users sharing a source drops from `O(4U)` RTTs to **`O(1)` (1 RTT)**.
- **[src/services/source/source-post-ingestion.service.ts](../src/services/source/source-post-ingestion.service.ts):** Uses the batch CTE for standard non-album posts and **bounded concurrency** (`mapWithConcurrency`, `INGESTION_FANOUT_CONCURRENCY`, default `8` — never unlimited `Promise.all`) for album and edited-post fan-outs.

### 4.2 Fair Multi-User Outbox Dispatch & Parallel Status Commit

- **[src/queue/outbox/outbox-dispatcher.ts](../src/queue/outbox/outbox-dispatcher.ts):**
  - Interleaves claimed outbox batches round-robin across `userId` via `interleaveByKey()` ([src/performance/concurrency.ts](../src/performance/concurrency.ts)) so a single heavy user's 23+ jobs never monopolize BullMQ ahead of light users while preserving per-user FIFO ordering.
  - Publishes BullMQ jobs with bounded concurrency (`mapWithConcurrency`, `OUTBOX_DISPATCH_CONCURRENCY`, default `16`).
  - Runs `markDispatchedBatch` and `markAggregatesQueuedBatchBestEffort` in parallel (`Promise.all`), cutting outbox commit latency in half at every pipeline stage boundary.

### 4.3 Stage 1 (`processIncomingPost`) Single-RTT Atomic SQL CTE

- **[src/services/distribution/pipeline-stages.service.ts](../src/services/distribution/pipeline-stages.service.ts):** Collapsed `findFirst({ include: { user, source } })` + interactive `$transaction([update incoming, enqueueMany outbox])` (6–7 Neon RTTs) into **1 atomic PostgreSQL CTE** for standard non-album posts that joins `incoming_messages + users + sources`, verifies active status, updates `incoming_messages`, and inserts the `USER_DISTRIBUTION` outbox event atomically.

### 4.4 Stage 2 (`prepareUserDistribution`) O(1)-RTT Batching & `FOR SHARE` Lock-Convoy Elimination

- **[src/services/distribution/pipeline-stages.service.ts](../src/services/distribution/pipeline-stages.service.ts):**
  - Replaced multi-RTT Prisma `include` for user + settings with a single flat `users LEFT JOIN user_settings` executed in parallel with `incomingMessages.findByIdForUser` and `destinations.listActiveByUserId`.
  - Replaced the per-language `for (const targetLanguage of sortedLanguages)` `O(4L)` loop and exclusive `SELECT ... FOR UPDATE` lock convoy with a **2-RTT lock-safe protocol**:
    1. **Step 2a (1 RTT autocommit):** Batch `INSERT INTO translations ... ON CONFLICT DO NOTHING` + conditional `FAILED → PENDING` reset across all grouped languages.
    2. **Step 2b (1 RTT atomic CTE):** Acquires PostgreSQL **`FOR SHARE`** locks on all grouped `translations` rows (in deterministic sorted language order), batch-inserts all `deliveries`, enqueues `TRANSLATIONS` or `DELIVERIES` outbox events, and marks `incoming_messages = PROCESSED` in one statement.
  - **Concurrency safety proof:** In PostgreSQL, `FOR SHARE` is **compatible with `FOR SHARE`** (allowing N concurrent users sharing a source to prepare distributions simultaneously with zero convoy), while **conflicting with `UPDATE`** (strictly serializing against Stage 3's `UPDATE translations SET status = 'COMPLETED'` so no delivery is ever missed by translation fan-out).

### 4.5 Stage 3 (`executeTranslation`) Redundant DB Lookup Removal & Single-RTT Fan-Out

- **[src/translation/cache.ts](../src/translation/cache.ts), [src/translation/translation.service.ts](../src/translation/translation.service.ts), [src/services/distribution/pipeline-stages.service.ts](../src/services/distribution/pipeline-stages.service.ts):**
  - Loaded `translation` and `incoming_messages LEFT JOIN user_settings` in parallel (1 RTT instead of 4 sequential RTTs).
  - Added `skipDatabaseCacheLookup: true` when called from Stage 3 (Redis Tier-1 cache stays active at ~1 ms; skips redundant ~230 ms Neon `findReusable` query because Stage 3 already verified the canonical PostgreSQL `Translation` row).
  - Collapsed waiting delivery + edit-sync fan-out inside the completion transaction into **1 single SQL CTE** for standard deliveries and edit syncs, preserving the exact multi-caption album MVCC snapshot check whenever album items are present.

### 4.6 Stage 4 (`executeDelivery`) 11 RTTs → 3 RTTs

- **[src/repositories/delivery.repository.ts](../src/repositories/delivery.repository.ts) & [src/services/distribution/pipeline-stages.service.ts](../src/services/distribution/pipeline-stages.service.ts):**
  - Added `findExecutionContextForUser()` — **1 single SQL `JOIN`** loading `delivery`, `destination`, `incomingMessage`, `translation`, and `preserveFormatting` with UTC-safe timestamp hydration (replacing 5 queries across 2 RTTs).
  - Moved Redis `rateLimiter.acquireChatSlot()` ahead of DB claiming so paced deliveries incur zero wasted PostgreSQL writes.
  - Added `claimAndStartExternalSendAttempt()` — **1 single SQL CTE** combining `claimForDelivery` + `markExternalSendStarted` + `recordAttemptStarted` (replacing 3 sequential RTTs).
  - Optimized `markDeliveredForUser()` to use a single `UPDATE deliveries ... RETURNING` (replacing `updateMany` + `findFirst`) and bounded `mapWithConcurrency(..., 5)` for album item receipts.
  - Parallelized post-send persistence (`markDeliveredForUser`, `completeAttempt`, `persistMessageSyncMappingsForDelivery`) in `Promise.all` **prior to clearing the Redis receipt**, saving 4 sequential RTTs per delivery while keeping 100% crash-after-send reconciliation safety.

### 4.7 Connection Pooling, Controlled Concurrency & Node.js Memory Hardening

- **[src/config/env.ts](../src/config/env.ts) & [src/app.ts](../src/app.ts):** Added configurable `DATABASE_POOL_MAX` (default `20`, up from hardcoded `10`), `INGESTION_FANOUT_CONCURRENCY` (default `8`), and `OUTBOX_DISPATCH_CONCURRENCY` (default `16`).
- **Bounded In-Memory Structures (Zero Leak Under Long Uptime):**
  - [src/distribution/rate-limiter.ts](../src/distribution/rate-limiter.ts): Expired-entry pruning + 5,000-entry hard cap on local fallback rate-limit maps.
  - [src/reliability/retry-policy.ts](../src/reliability/retry-policy.ts): 1,000-entry hard cap & expiry pruning on provider cooldown maps.
  - [src/reliability/alert-monitor.ts](../src/reliability/alert-monitor.ts): 10,000-entry hard cap + O(1) `splice` compaction replacing O(N) `shift()` loop.
  - [src/services/distribution/pipeline-stages.service.ts](../src/services/distribution/pipeline-stages.service.ts): 2,000-entry hard cap on `translationRateLimitAttempts`.
  - [src/performance/metrics.ts](../src/performance/metrics.ts): Fixed-size `Float64Array` ring buffers (`BoundedRingBuffer`, `SlidingRateWindow`) with deterministic `close()` teardown of `monitorEventLoopDelay`.

---

## 5. Before vs. After Benchmark Comparison

Both runs executed identical workloads against live Neon PostgreSQL and local Redis with fixed simulated external latencies (**180 ms** translation API, **40 ms** Telegram Bot API).

### Workload 1: Ordinary Text Posts (`N = 6`, 1 User → 1 Destination)

| Metric | BEFORE (`85887337`) | AFTER (`83d50fc1`) | Delta / Speedup |
|---|---:|---:|---:|
| Neon single-query RTT (p50) | 263 ms | 205 ms | -22.1% (network variance) |
| **Wall-clock E2E avg** | 11,685 ms | **4,159 ms** | **-64.4% (2.81x faster)** |
| **Wall-clock E2E p50** | 11,323 ms | **4,057 ms** | **-64.2% (2.79x faster)** |
| **Wall-clock E2E p95 / p99** | 14,157 ms | **4,399 ms** | **-68.9% (3.22x faster)** |
| **True Pipeline E2E (`receivedAt→deliveredAt`) avg** | 10,438 ms | **3,533 ms** | **-66.2% (2.95x faster)** |
| **True Pipeline E2E p50** | 9,863 ms | **3,560 ms** | **-63.9% (2.77x faster)** |
| **True Pipeline E2E p95 / p99** | 12,945 ms | **3,634 ms** | **-71.9% (3.56x faster)** |
| Ingestion Reception avg | 1,543.66 ms | **420.44 ms** | **-72.8% (3.67x faster)** |
| Ingestion `dbLookup` avg | 636.45 ms | **213.30 ms** | **-66.5% (2.98x faster)** |
| Ingestion `durableRecord` avg | 906.93 ms | **206.89 ms** | **-77.2% (4.38x faster)** |
| BullMQ `queueWait` avg / p95 | 2.83 ms / 4 ms | **2.29 ms / 4 ms** | Healthy (< 5 ms) |
| Worker Processing avg / p95 | 2,522 ms / 3,549 ms | **738 ms / 1,334 ms** | **-70.7% avg / -62.4% p95** |
| Translation Service avg (180 ms API) | 409.67 ms | **183.67 ms** | **-55.2% (overhead 230ms→4ms)** |
| Delivery Send avg (40 ms API) | 42.00 ms | **41.00 ms** | External API floor |
| Effective Job Throughput | 21.0 jobs/min | **57.7 jobs/min** | **+175% (2.75x)** |

### Workload 2: Grouped Translation Fan-Out (1 User → 23 Destinations: 10 `pt`, 8 `es`, 5 `de`)

| Metric | BEFORE (`85887337`) | AFTER (`83d50fc1`) | Delta / Speedup |
|---|---:|---:|---:|
| External Translation API Calls | 3 (not 23) | **3 (not 23)** | 87% fewer API calls |
| Telegram Deliveries Completed | 23 / 23 | **23 / 23** | 100% success |
| **Total Wall-clock Completion** | 20,472 ms | **7,202 ms** | **-64.8% (2.84x faster)** |
| Ingestion Reception | 1,706.80 ms | **411.97 ms** | **-75.9% (4.14x faster)** |
| Queue Wait p95 | 4,068 ms | **2,322 ms** | **-42.9%** |
| Worker Processing p50 / p95 | 3,228 ms / 4,409 ms | **834 ms / 2,303 ms** | **-74.2% p50 / -47.8% p95** |
| True Pipeline E2E p50 / p95 | 14,792 ms / 17,856 ms | **5,397 ms / 6,146 ms** | **-63.5% p50 / -65.6% p95** |

### Workload 3: Shared Source Multi-User Fan-Out (5 Users Sharing 1 Source → 10 Deliveries)

| Metric | BEFORE (`85887337`) | AFTER (`83d50fc1`) | Delta / Speedup |
|---|---:|---:|---:|
| External Translation API Calls (5 users × 2 langs) | 2 (shared) | **2 (shared)** | 80% cross-user reuse |
| **Ingestion Wall-clock** | 5,783 ms | **619 ms** | **-89.3% (9.34x faster)** |
| Ingestion `durableRecord` | 5,162.58 ms | **310.25 ms** | **-94.0% (16.64x faster)** |
| Queue Wait p95 | 3,012 ms | **10 ms** | **-99.7%** |
| **Worker Processing p95 / max** | 10,514 ms / 13,241 ms | **1,261 ms / 1,396 ms** | **-88.0% / -89.5% (convoy gone)** |
| **Total Wall-clock Completion** | 23,695 ms | **4,662 ms** | **-80.3% (5.08x faster)** |
| **True Pipeline E2E p50 / p95** | 13,242 ms / 17,727 ms | **3,707 ms / 4,107 ms** | **-72.0% / -76.8%** |

### Workload 4: Concurrent Multi-User Burst & Fairness (Heavy User 23 Dests + 3 Light Users)

| Metric | BEFORE (`85887337`) | AFTER (`83d50fc1`) | Delta / Speedup |
|---|---:|---:|---:|
| **All 3 Light Users Completed** | 11,697 ms | **4,567 ms** | **-61.0% (2.56x faster)** |
| **All 26 Deliveries Completed** | 21,320 ms | **6,595 ms** | **-69.1% (3.23x faster)** |
| Queue Wait p95 | 3,123 ms | **1,537 ms** | **-50.8%** |
| Worker Processing p50 / p95 | 3,013 ms / 3,762 ms | **787 ms / 1,407 ms** | **-73.9% p50 / -62.6% p95** |
| True Pipeline E2E p50 / p95 | 14,632 ms / 17,667 ms | **4,252 ms / 5,785 ms** | **-70.9% p50 / -67.3% p95** |
| Node.js Event Loop Delay max | 54.62 ms | **35.88 ms** | **-34.3% jitter reduction** |
| Heap Used / RSS | 61.42 MB / 215.91 MB | **61.60 MB / 244.70 MB** | Flat & stable (no leaks) |

---

## 6. Evaluation Against the 3–5 Second Performance Target

- **Measured result in local dev against remote Neon (`~205 ms` DB RTT):**
  - Ordinary text posts achieve **3.56 s p50 / 3.63 s p95** pipeline E2E (**4.06 s p50 / 4.40 s p95** wall-clock), **meeting the 3–5 second target even over a high-latency cross-region database link**.
  - The remaining ~3.3 s of non-API time in this local benchmark consists almost entirely of **~12–14 serial pipeline stage + outbox hops × ~205 ms remote Neon RTT (~2.5–2.9 s)** plus outbox nudge/poll timing.
- **Expected production latency breakdown when co-located in the same AWS region as Neon (`us-east-1`, ~5–15 ms DB RTT):**
  - Application + PostgreSQL + Redis orchestration overhead: **~150–350 ms**.
  - **External Translation Provider (uncontrollable):** typically **400–1,500 ms** for short-to-medium posts on `gpt-4o-mini` / `gemini-2.5-flash` (cached/reused translations: **~1–5 ms**).
  - **Telegram Bot API (uncontrollable):** typically **80–250 ms** per `sendMessage`, plus mandatory per-chat pacing (`TELEGRAM_PER_CHAT_MIN_INTERVAL_MS=1100`) and global cap (`TELEGRAM_GLOBAL_RATE_LIMIT_MAX=25/sec`).
  - **Total realistic production E2E for ordinary text posts (light–moderate load):** **~0.8–2.5 seconds** (well inside 3–5 s), unless upstream OpenAI/Gemini or Telegram experiences transient spikes or rate limiting.

> **Important Scope Honesty:** These benchmarks validate pipeline efficiency, concurrency bounds, translation grouping, and fairness under controlled simulated external APIs. They do **not** claim unlimited production throughput; real-world ceiling is governed by external Telegram Bot API limits (~30 msgs/sec global, ~1 msg/sec/channel), OpenAI/Gemini RPM/TPM quotas, and Neon compute tier / connection limits.

---

## 7. Recommended Production Concurrency Profiles

All concurrency parameters are environment-configurable via [src/config/env.ts](../src/config/env.ts) and [.env.example](../.env.example).

| Variable | Small / Light (< 20 users) | Standard Production (Default, 20–200 users) | High Fan-Out (200+ users, dedicated Neon + Redis) |
|---|---:|---:|---:|
| `DATABASE_POOL_MAX` | `10` | **`20`** | `35–50` (keep ≤ Neon pooler limit) |
| `INGESTION_FANOUT_CONCURRENCY` | `4` | **`8`** | `12–16` |
| `OUTBOX_BATCH_SIZE` | `30` | **`50`** | `100` |
| `OUTBOX_DISPATCH_CONCURRENCY` | `8` | **`16`** | `24–32` |
| `OUTBOX_POLL_INTERVAL_MS` | `1000` | **`1000`** (nudge-driven) | `500` |
| `WORKER_CONCURRENCY_INCOMING` | `3` | **`5`** | `8–10` |
| `WORKER_CONCURRENCY_DISTRIBUTION` | `4` | **`6`** | `10–12` |
| `WORKER_CONCURRENCY_TRANSLATION` | `4` | **`6`** | `10–15` (stay within LLM RPM/TPM) |
| `WORKER_CONCURRENCY_DELIVERY` | `6` | **`10`** | `15–20` (BullMQ global limiter still caps ≤ 25/sec) |
| `TELEGRAM_GLOBAL_RATE_LIMIT_MAX` | `20` / `1000ms` | **`25` / `1000ms`** | **`25` / `1000ms`** (hard Telegram safety margin) |
| `TELEGRAM_PER_CHAT_MIN_INTERVAL_MS` | `1100` | **`1100`** | **`1100`** |

**Rule of Thumb for Neon Pool Sizing:**
Ensure `DATABASE_POOL_MAX` is sized safely above concurrent active DB-using workers (e.g., `~60–75%` of total worker concurrency sum, since translation and delivery workers spend most wall time waiting on external HTTP I/O rather than holding DB connections), while keeping total connections across all Node.js replicas well below Neon's pooled connection quota.

---

## 8. Remaining Bottlenecks & Operational Limitations

1. **Multi-stage Outbox Hop Count (Architectural Trade-off):**
   Each post traverses 4 durable queue boundaries (`INCOMING_POSTS → USER_DISTRIBUTION → TRANSLATIONS → DELIVERIES`). This provides strict stage isolation, crash recovery, and independent scaling, at the cost of 4 outbox `claimBatch` + `markDispatchedBatch` cycles. When co-located with Neon (~10 ms RTT), this adds only ~80 ms; over cross-region links (~205 ms RTT), it accounts for ~1.6 s. **Production deployment MUST co-locate the Node.js runtime in the same region as Neon PostgreSQL (`us-east-1`).**
2. **External Translation API Latency & Quotas:**
   Uncached LLM translation calls dominate latency for unique text posts and long multi-chunk messages. Language grouping (`10 pt + 8 es + 5 de = 3 calls`) and two-tier Redis + PostgreSQL caching minimize call volume, but cold unique posts still wait on upstream OpenAI/Gemini response times.
3. **Telegram Bot API Rate Limits:**
   Telegram enforces strict global (~30 req/s) and per-channel (~1 msg/s, ~20 msg/min for bursty channels) limits. Large fan-outs (e.g., 100 destinations for a single post) will necessarily pace over ~4–5 seconds at the delivery layer regardless of database speed.
4. **Media Album Debounce Window:**
   Telegram delivers album items as separate `channel_post` updates. `ALBUM_COLLECTION_WINDOW_MS` (default `1500 ms`) intentionally waits to coalesce all items before sealing, adding a predictable debounce floor to album end-to-end time.
5. **Single-Process Outbox Dispatcher Scaling:**
   Horizontal scaling across multiple bot worker replicas is already safe because `outboxRepository.claimBatch()` uses `FOR UPDATE SKIP LOCKED`, though deploying multiple replicas requires verifying total `replicas × DATABASE_POOL_MAX` against Neon pooler limits and ensuring only webhook mode (never competing `getUpdates` pollers) is used for Telegram update ingestion.
