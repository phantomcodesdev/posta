# Phase 12: Telegram Post Distribution and Delivery Engine

This document describes the production Telegram delivery engine implemented in `src/distribution/`, `src/services/distribution/pipeline-stages.service.ts`, `src/workers/pipeline/index.ts`, and `src/app.ts`.

---

## 1. End-to-End Delivery Flow

Every post published in a registered source channel flows through four isolated, database-backed stages:

1. **Ingestion (`SourcePostIngestionService`)**: Persists an independent `IncomingMessage` per subscribed user in Neon PostgreSQL, attaching `receivedByBotId` inside `payloadJson` so media `file_id` scope is verifiable at delivery time.
2. **Per-User Distribution Preparation (`prepareUserDistribution`)**: Loads only that user's `ACTIVE` posting-verified destinations (`botCanPost = true`), groups them by normalized BCP-47 `targetLanguage`, creates an independent `Delivery` row per `(userId, incomingMessageId, destinationId)`, and ensures canonical `Translation` rows.
3. **Translation (`executeTranslation`)**: Translates each unique `(contentFingerprint, configFingerprint, targetLanguage, provider)` once via the real translation provider (`TranslationService`), persists the result, and atomically enqueues `DELIVERIES` outbox events for waiting deliveries.
4. **Telegram Delivery (`executeDelivery` → `TelegramDeliverySender`)**:
   - Verifies tenant ownership (`findByIdForUser`) and delivery state machine eligibility.
   - Reconciles cached post-send Redis receipts (`deliveryReceiptStore`) before ever invoking Telegram.
   - Enforces per-destination rate limiting and shared `429 retry_after` cooldowns via Redis Lua (`createTelegramRateLimiter`).
   - Formats text/caption safely as Telegram HTML (`telegram-formatter.ts`) respecting `UserSettings.preserveFormatting`.
   - Calls the native Telegram Bot API method (`sendMessage`, `sendPhoto`, `sendVideo`, `sendDocument`, `sendAudio`, `sendAnimation`, `sendVoice`).
   - Persists the returned `telegramDestinationMessageId`, `deliveredAt`, and latency metrics (`queueWaitMs`, `translationDurationMs`, `deliveryDurationMs`, `totalLatencyMs`) in Neon PostgreSQL.

---

## 2. Strict Multi-User Isolation

- Every delivery query, state mutation, destination lookup, and destination permission revocation is scoped with `(id, userId)` at the Prisma repository level.
- When two users subscribe to the same source channel, ingestion creates separate `IncomingMessage` records and separate `user-distributions` jobs—never sharing destination lists between users.
- If User A's destination returns a permanent Telegram denial (`403 Forbidden` or `400 CHAT_WRITE_FORBIDDEN`), only User A's destination record is transitioned to `PERMISSION_ERROR` (`botCanPost = false`); User B's channels and deliveries continue unaffected.

---

## 3. Formatting, Escaping, and Length Limits

Implemented in [telegram-formatter.ts](file:///Users/Apple/Dev/posta/src/distribution/telegram-formatter.ts):

| Scenario | Behavior |
|---|---|
| Special characters (`&`, `<`, `>`) | Always escaped (`&amp;`, `&lt;`, `&gt;`) for Telegram `parse_mode: 'HTML'` so malformed tags never trigger `400 Bad Request: can't parse entities`. |
| Unchanged / same-language posts | Re-renders original Telegram UTF-16 `MessageEntity` spans (`bold`, `italic`, `underline`, `strikethrough`, `spoiler`, `code`, `pre`, `blockquote`, `expandable_blockquote`, safe `text_link`) with crossing-span protection. |
| Translated posts (`preserveFormatting = true`) | Preserves fenced code blocks (`` ```lang ... ``` ``), inline code (`` `...` ``), and balanced single-line bold (`**...**`), while escaping all prose strictly. |
| Plain mode (`preserveFormatting = false`) | Sends strictly HTML-escaped plain text without markup conversion. |
| Long text messages (> 4,096 UTF-16 chars) | Split on plain text BEFORE HTML rendering across paragraph (`\n\n`), line (`\n`), or word boundaries—preserving UTF-16 surrogate pairs (emojis)—and chained via `reply_parameters: { message_id }` to the primary post. |
| Long media captions (> 1,024 UTF-16 chars) | Media is delivered cleanly first via its native method, followed immediately by chained `sendMessage` continuation part(s) replying to the media message so neither media nor translated text is truncated. |

---

## 4. Media Delivery and `file_id` Bot-Context Scoping

Supported incoming media types (`PHOTO`, `VIDEO`, `DOCUMENT`, `AUDIO`, `ANIMATION`, `VOICE`) are delivered via their native Telegraf Bot API methods (`sendPhoto`, `sendVideo`, `sendDocument`, `sendAudio`, `sendAnimation`, `sendVoice`) reusing the stored Telegram `file_id` directly—avoiding unnecessary file downloads and re-uploads while preserving `has_spoiler` for photos, videos, and animations.

**Important Telegram Platform Constraint:** Telegram `file_id` values are scoped strictly to the bot account (bot token) that received the update. During ingestion, `SourcePostIngestionService` records `receivedByBotId` inside `IncomingMessage.payloadJson`. Before sending media, `TelegramDeliverySender` compares `metadata.receivedByBotId` against the active bot's ID (`bot.botInfo?.id`) and raises `TelegramInvalidContentError` (non-retryable) if they do not match rather than letting Telegram fail obscurely across rotated bot identities.

---

## 5. Delivery State Machine

Enforced by [delivery-state-machine.ts](file:///Users/Apple/Dev/posta/src/distribution/delivery-state-machine.ts) and [delivery.repository.ts](file:///Users/Apple/Dev/posta/src/repositories/delivery.repository.ts):

```mermaid
stateDiagram-v2
    [*] --> PENDING
    PENDING --> QUEUED: Outbox dispatched
    PENDING --> DELIVERING: Direct claim
    PENDING --> CANCELLED: Destination paused/removed
    PENDING --> SKIPPED: Translation skipped / no post rights
    PENDING --> FAILED: Translation failed permanently

    QUEUED --> DELIVERING: Worker atomic claim
    QUEUED --> RETRYING: Pre-send rate-limit delay
    QUEUED --> CANCELLED: Destination paused/removed
    QUEUED --> SKIPPED: Destination lacks post rights

    DELIVERING --> DELIVERED: Telegram returned message_id
    DELIVERING --> RETRYING: 429 retry_after / 5xx / pre-connect network error
    DELIVERING --> FAILED: 403 / 400 / 401 / retries exhausted
    DELIVERING --> UNCERTAIN: Mid-flight timeout or post-send crash
    DELIVERING --> CANCELLED: Destination paused/removed before send
    DELIVERING --> SKIPPED: Destination permission revoked before send

    RETRYING --> DELIVERING: Next attempt claim
    RETRYING --> CANCELLED: Destination paused/removed
    RETRYING --> FAILED: Retry budget exhausted

    UNCERTAIN --> DELIVERED: Receipt or operator reconciliation
    UNCERTAIN --> FAILED: Operator confirms failure
    UNCERTAIN --> CANCELLED: Operator cancels

    DELIVERED --> [*]
    FAILED --> [*]
    SKIPPED --> [*]
    CANCELLED --> [*]
```

Terminal states (`DELIVERED`, `FAILED`, `SKIPPED`, `CANCELLED`) are immutable; repository mutations refuse to overwrite finalized deliveries.

---

## 6. Two-Layer Rate Limiting & `retry_after` Coordination

Telegram enforces both a global outbound budget (~30 messages/second across all chats) and stricter per-channel/per-chat flood limits (~1 message/second burst ceiling per channel).

1. **Global Rate Limiter (BullMQ Worker Limiter)**:
   - Configured on `deliveries-worker` via `TELEGRAM_GLOBAL_RATE_LIMIT_MAX` (default `25`) per `TELEGRAM_GLOBAL_RATE_LIMIT_WINDOW_MS` (default `1000` ms), preserving safety headroom below Telegram's global ceiling.
2. **Per-Destination Pacing & Shared `429` Cooldown (`src/distribution/rate-limiter.ts`)**:
   - An atomic Redis Lua script (`ACQUIRE_SLOT_LUA`) checks both:
     - Shared per-chat cooldown key (`<prefix>cooldown:<chatId>`), populated monotonically whenever Telegram responds with `429 Too Many Requests` (`parameters.retry_after` + jitter).
     - Per-chat pacing key (`<prefix>pace:<chatId>`), spacing sends to the **same** destination by `TELEGRAM_PER_CHAT_MIN_INTERVAL_MS` (default `1100` ms) while allowing deliveries to **different** destination channels to run in parallel.
   - When throttled (either pre-send pacing/cooldown or live `429`), the delivery claim is cleanly released (`RETRYING`), and `deliveries-worker` calls `job.moveToDelayed(Date.now() + delayMs, token)` and throws BullMQ's `DelayedError` so retries are scheduled accurately without burning normal failure attempts or flooding logs with false errors.
   - Actual HTTP `429` responses are still bounded by `maxRateLimitAttempts` (default `10`) so pathological flood bans eventually transition to `FAILED` + `DeadLetterJob` instead of looping forever.

---

## 7. Error Classification Matrix

Implemented in [delivery-errors.ts](file:///Users/Apple/Dev/posta/src/distribution/delivery-errors.ts):

| Error Class | Trigger | Retryable? | Delivery State | Destination Impact | Dead Letter? |
|---|---|---|---|---|---|
| `TelegramRateLimitError` | HTTP `429` (`parameters.retry_after`) | Yes (delayed via `DelayedError`) | `RETRYING` (or `FAILED` if budget exhausted) | None (shared Redis cooldown set) | Only if retry budget exhausted |
| `TelegramDestinationAccessError` | HTTP `403` (bot kicked, blocked, forbidden) | No (`UnrecoverableError`) | `FAILED` | `PERMISSION_ERROR`, `botCanPost = false` (tenant-scoped) | Yes |
| `TelegramPermissionError` | HTTP `400` (`not enough rights`, `CHAT_WRITE_FORBIDDEN`, etc.) | No (`UnrecoverableError`) | `FAILED` | `PERMISSION_ERROR`, `botCanPost = false` (tenant-scoped) | Yes |
| `TelegramInvalidDestinationError` | HTTP `400` (`chat not found`, `CHANNEL_INVALID`, etc.) | No (`UnrecoverableError`) | `FAILED` | `PERMISSION_ERROR`, `botCanPost = false` (tenant-scoped) | Yes |
| `TelegramInvalidContentError` | HTTP `400` (bad `file_id`, cross-bot `file_id`, empty text, parse error) | No (`UnrecoverableError`) | `FAILED` | None | Yes |
| `TelegramBotAuthError` | HTTP `401` (`Unauthorized`) | No (`UnrecoverableError`) | `FAILED` | None | Yes |
| `TelegramServerError` | HTTP `5xx` (`500`, `502`, `503`, `504`) | Yes (BullMQ exponential backoff + jitter) | `RETRYING` → `FAILED` on exhaustion | None | On exhaustion |
| `TelegramTransientNetworkError` | Pre-connect errors (`ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`, `ENETUNREACH`) | Yes (BullMQ exponential backoff + jitter) | `RETRYING` → `FAILED` on exhaustion | None | On exhaustion |
| `TelegramAmbiguousTimeoutError` | Send timeout (`TELEGRAM_SEND_TIMEOUT_MS`) or mid-flight drop (`ETIMEDOUT`, `ECONNRESET`, `socket hang up`) | **No** (suppresses blind double-post) | `UNCERTAIN` | None | Yes (`TELEGRAM_AMBIGUOUS_TIMEOUT`) |

---

## 8. Duplicate Prevention & Honest Telegram API Guarantees

- **Guaranteed Prevention of Logical Duplicates:**
  - Unique constraint `@@unique([userId, incomingMessageId, destinationId])` on `deliveries`.
  - Deterministic BullMQ `jobId` (`delivery__<deliveryId>`).
  - Atomic `claimForDelivery` (`UPDATE ... WHERE status IN ('PENDING','QUEUED','RETRYING')`).
  - Redis post-send receipt store (`deliveryReceiptStore`): if Telegram succeeds and returns `message_id` but PostgreSQL commit fails transiently, the next worker attempt reconciles the cached receipt to `DELIVERED` with zero second Telegram call.
- **Honest Platform Limit (Ambiguous In-Flight Window):**
  - The Telegram Bot API does **not** accept a client-supplied idempotency key on `sendMessage` or media send endpoints.
  - If the worker crashes or the HTTP connection times out **after** `externalSendStartedAt` is recorded and **before** Telegram's response is received, the message may or may not have been published in the destination channel.
  - Rather than falsely claiming strict exactly-once delivery or blindly re-sending (which causes duplicate public posts), the engine marks the delivery `UNCERTAIN` and writes a durable `DeadLetterJob` for safe operator inspection and reconciliation.

---

## 9. Testing Delivery Against Private Test Channels

To validate real end-to-end Telegram Bot API delivery safely against a private channel without exposing public channels or secrets:

1. Create a **private Telegram channel** (e.g., `Posta Delivery Smoke Test`).
2. Add your bot as a **Channel Administrator** with **Post Messages** enabled.
3. Obtain its numeric channel ID (`-100...`) by forwarding a test post from that channel to your bot or via `getUpdates`.
4. Add `BOT_TOKEN` and `TEST_PRIVATE_DESTINATION_CHANNEL_ID=-100...` to your local `.env` (which is `.gitignore`d—never commit secrets).
5. Run the opt-in live delivery smoke test:

```bash
npm run test:delivery:live
```

The live test sends a single clearly marked HTML-formatted test message to your private channel using `createTelegramDeliverySender`, asserts that Telegram returns a valid numeric `telegramDestinationMessageId`, and exits cleanly.
