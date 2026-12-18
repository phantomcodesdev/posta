# Credit Balance Enforcement & Delivery Billing Architecture

This document describes the mandatory credit balance enforcement, atomic credit reservation and settlement lifecycle, failure/retry/uncertain handling, exempt-account rules, and audit ledger implemented in the Telegram Distribution Bot.

---

## 1. Core Billing Rule

**`1 credit = 1 successful delivery of 1 source post (or 1 media album) to 1 active destination.`**

- 1 post → 1 destination = **1 credit**
- 1 post → 5 destinations = **5 credits**
- 1 post → 10 destinations = **10 credits**
- 1 media album (regardless of how many photos, videos, or documents are in the album) → 1 destination = **1 credit**
- 1 media album → 5 destinations = **5 credits**
- Number of target languages or translations performed does **not** increase the per-destination charge.
- Fixed credit exchange rate: **USD 10 = 1,000 credits** (minimum purchase: USD 10 / 1,000 credits; USD 1 = 100 credits across all packages).
- Lifetime access (**USD 500 one-time**) includes **2,000 complimentary credits** granted once upon verified Heleket payment. When those credits are exhausted, there is no automatic refill or reset; users must purchase additional credits via Heleket to continue distributing.

---

## 2. Credit Check Enforcement Points

Credit and entitlement enforcement is layered across every entry point so no user can distribute messages without sufficient available credits (or explicit administrator exemption):

| Enforcement Point                            | File                                                                              | Behavior                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Source Channel Ingestion**                 | `src/services/source/source-post-ingestion.service.ts`                            | Computes `requiredCredits = max(1, activeDestinationCount)` for non-edited posts (using posting-verified active destinations). If `availableCreditBalance < requiredCredits`, rejects ingestion (`ENTITLEMENT_INELIGIBLE`), creates zero jobs, and sends a deduplicated credit alert with a **Buy Credits** button.                        |
| **Stage 1 (Incoming Post Dispatch)**         | `src/services/distribution/pipeline-stages.service.ts`                            | Re-verifies account eligibility before dispatching user distribution jobs; marks `IncomingMessage` / `IncomingMediaGroup` as `SKIPPED` (preserving source history) and emits a deduplicated alert if blocked by credits.                                                                                                                   |
| **Stage 2 (Per-User Distribution Planning)** | `src/services/distribution/pipeline-stages.service.ts`                            | Enforces the **All-or-Nothing Atomic Batch Reservation** policy inside a single PostgreSQL transaction via `entitlementService.reserveBatchDeliveryCredits({ userId, deliveryIds, tx })` before creating any `Delivery` or `OutboxEvent` rows (covers text, media-only, and multi-item album posts).                                       |
| **Stage 4 (Delivery Execution Worker)**      | `src/services/distribution/pipeline-stages.service.ts`                            | Passes `deliveryId` into `checkDistributionEligibility` (so already-reserved jobs still execute when remaining unreserved balance hits `0`), then calls atomic `reserveDeliveryCredit({ userId, deliveryId })` before invoking Telegram. Unreserved pending jobs at `0` available credits are strictly blocked (`SKIPPED`) and never sent. |
| **Manual Retry (`retryFailedDelivery`)**     | `src/services/reporting/reporting.service.ts`, `src/bot/handlers/menu.handler.ts` | Verifies entitlement, atomically reserves 1 credit before calling `prepareManualRetryForUser` (and silently releases if DB preparation rejects), preventing zero-credit bypasses via crafted retry callbacks. Displays a **Buy Credits** button on `INSUFFICIENT_CREDITS`.                                                                 |
| **Resume Distribution (`/resume`)**          | `src/bot/handlers/menu.handler.ts`, `src/bot/handlers/conversation.handler.ts`    | Blocks resuming distribution when available credits are `0`, displaying the exact insufficient-credit message and **Buy Credits** button.                                                                                                                                                                                                  |

---

## 3. All-or-Nothing Insufficient Balance Policy

When a non-exempt user has fewer available credits than active verified destinations (for example, **3 available credits** and **5 active destinations** requiring **5 credits**):

1. The system **never** silently starts a partial distribution (e.g. delivering to 3 of 5 destinations).
2. `reserveBatchDeliveryCredits` acquires a row-level lock (`SELECT ... FROM user_entitlements WHERE user_id = $1 FOR UPDATE OF ue`), computes `additionalNeeded` for all eligible destinations, and verifies `availableCreditBalance >= additionalNeeded`.
3. If `availableCreditBalance < additionalNeeded`:
   - **Zero** credits are reserved.
   - **Zero** `Delivery` rows are created.
   - **Zero** `OutboxEvent` / delivery jobs are enqueued.
   - The `IncomingMessage` (and `IncomingMediaGroup` for albums) is marked `SKIPPED` so source message history is preserved.
   - A deduplicated notification is sent explaining the exact shortfall (e.g. _5 credits are required for your 5 active destinations, but only 3 credits are available_) alongside a **Buy Credits** button.

### Exact Zero-Credit User Message

Whenever a non-exempt user has `0` available credits and distribution is blocked or depleted:

> `You have insufficient distribution credits. Your messages cannot be delivered until you purchase additional credits.`

Displayed with an inline **Buy Credits** button (`buildZeroCreditsNotificationKeyboard` / `buildManualRetryResultKeyboard`).

---

## 4. Atomic Credit Reservation & Settlement Lifecycle

All credit reservations and deductions execute inside PostgreSQL transactions using `SELECT ... FROM user_entitlements WHERE user_id = $1 FOR UPDATE OF ue`.

```
  Stage 2 (All-or-Nothing Batch)         Stage 4 (Telegram Send)
  ──────────────────────────────         ───────────────────────
  Available >= N active destinations
          │
          ▼
   [HELD] (reserved_credit_balance += N)
   + Ledger: CREDIT_RESERVATION (-1 per delivery)
          │
          ├──► Telegram Confirmed Success
          │        └─► [CAPTURED] (credit_balance -= 1, reserved -= 1)
          │            + Ledger: DELIVERY_DEBIT (-1, idempotent per deliveryId)
          │
          ├──► Transient Error / 429 Rate Limit / Pre-Send Worker Crash
          │        └─► Status: RETRYING (keeps SAME [HELD] reservation!)
          │            Automatic retry reuses existing HELD reservation (0 duplicate holds/charges)
          │
          ├──► Confirmed Permanent Failure / Retry Budget Exhausted / Terminal Translation Failure / Cancelled Before Send
          │        └─► [RELEASED] (reserved_credit_balance -= 1, credit_balance unchanged)
          │            + Ledger: CREDIT_RESERVATION_RELEASE (+1)
          │            + Deduplicated user notification (reservation_released)
          │
          └──► Ambiguous Timeout / Partial Album / Post-Send Crash Without Receipt
                   ├─► First checks Redis DeliveryReceiptStore & MessageSyncMapping
                   │     └─► If confirmed sent: [CAPTURED] + mark DELIVERED (0 resend)
                   └─► Still unresolved: Status = UNCERTAIN, DeadLetterJob recorded,
                         CreditReservation remains [HELD] (0 resend, 0 second charge)
                         ├─► Operator reconcileUncertainAsDelivered ──► [CAPTURED] + DELIVERY_DEBIT
                         ├─► Operator reconcileUncertainForRetry     ──► Reuses [HELD] on controlled retry
                         └─► Operator reconcileUncertainAsFailed     ──► [RELEASED] + CREDIT_RESERVATION_RELEASE
```

### Key Guarantees

- **Spending Priority:** Upon capture (`DELIVERY_DEBIT`), credits are consumed in deterministic order:
  1. Lifetime Complimentary Credits (`complimentary_credit_balance`)
  2. Administrative Complimentary Credits (`admin_complimentary_credit_balance`, earliest-expiring grant first)
  3. Purchased Credits (`purchased_credit_balance`, non-expiring)
- **Strict Non-Negative Balances:** Row-level locking (`FOR UPDATE OF ue`) guarantees `credit_balance >= 0`, `reserved_credit_balance >= 0`, and `available_credit_balance = max(0, credit_balance - reserved_credit_balance)` even under heavy concurrency.
- **Duplicate Protection:** Duplicate Telegram updates or duplicate queue deliveries hit `Delivery` uniqueness (`(user_id, incoming_message_id, destination_id)`), `CreditReservation` uniqueness (`delivery_id`), and `CreditTransaction` idempotency keys (`delivery-debit:<deliveryId>`) — preventing double reservations, double sends, or double charges.
- **Pending Jobs When Balance Reaches Zero:**
  - Unreserved pending jobs (`PENDING` without an existing `HELD` reservation) are strictly blocked before sending and marked `SKIPPED`.
  - In-flight jobs that already hold a valid `HELD` reservation complete normally and follow the standard settlement/release rules without being erroneously blocked by `available === 0`.
  - Source message history and delivery history are never deleted when credits reach zero.

---

## 5. Failure, Retry & `UNCERTAIN` Delivery Handling (Telegram API Ambiguity)

### Why Unavoidable Delivery Ambiguity Exists

The Telegram Bot API does **not** provide client-supplied idempotency keys for `sendMessage`, `sendPhoto`, or `sendMediaGroup`. Consequently, if a network timeout, socket reset, or worker crash occurs _after_ an HTTP request leaves the bot server (`external_send_started_at IS NOT NULL`) and _before_ Telegram's JSON response (`message_id`) is persisted to Redis or PostgreSQL, the system cannot know with 100% certainty whether Telegram accepted and published the message in the destination channel.

### How the Bot Handles It Safely

1. **Immediate Post-Send Receipt Caching:** Immediately after Telegram returns a `message_id`, the worker writes a receipt to Redis (`DeliveryReceiptStore`) before committing PostgreSQL updates. If PostgreSQL experiences a transient failure right after Telegram succeeds, the subsequent retry reconciles from the cached receipt, captures the credit idempotently once, marks `DELIVERED`, and sends **zero** duplicate Telegram messages.
2. **Safe Reconciliation Before Escalating to `UNCERTAIN`:** On ambiguous timeouts or post-send crash recovery, both Stage 4 (`executeDelivery`) and `DeliveryRecoveryService.recoverPendingWorkOnce` check both `DeliveryReceiptStore` and existing `MessageSyncMapping` records before marking `UNCERTAIN`.
3. **Hold-Pending-Reconciliation Policy (No Blind Resend, No Premature Release, No Double Charge):**
   - If delivery remains ambiguous (`TelegramAmbiguousTimeoutError`, `TelegramPartialAlbumDeliveryError`, or post-send crash with no receipt/mapping):
     - `Delivery.status` is set to `UNCERTAIN`.
     - A `DeadLetterJob` record is written for operator inspection.
     - `entitlementService.markDeliveryReservationUncertain` keeps `CreditReservation.status = HELD` with the uncertainty reason recorded — it does **not** immediately release the reservation, does **not** blindly re-send a duplicate post, and does **not** charge a second credit.
   - Operators resolve `UNCERTAIN` rows explicitly through `DeliveryRecoveryService`:
     - `reconcileUncertainAsDelivered`: confirms Telegram delivery, captures the `HELD` reservation (`DELIVERY_DEBIT`), records `MessageSyncMapping`, and marks `DELIVERED`.
     - `reconcileUncertainForRetry`: transitions `UNCERTAIN → PENDING` for a controlled retry that **reuses** the existing `HELD` reservation.
     - `reconcileUncertainAsFailed`: confirms the post was never published, transitions `UNCERTAIN → FAILED`, releases the `HELD` reservation (`CREDIT_RESERVATION_RELEASE`), and notifies the user.

---

## 6. Exempt Users

Administrators authenticated with `ADMIN_PASSWORD` may grant `EXEMPT` access to specific accounts:

- Exempt users are **not** required to purchase lifetime access or credits.
- `reserveBatchDeliveryCredits`, `reserveDeliveryCredit`, and `consumeDeliveryCredits` short-circuit with `{ ok: true, exempted: true }` — creating **zero** `CreditReservation` rows and **zero** `DELIVERY_DEBIT` rows.
- Every delivery executed for an exempt user is still fully tracked in `deliveries` and explicitly flagged with `Delivery.exemptAtDelivery = true` (`deliveries.exempt_at_delivery`) for complete operational reporting and billing auditability.
- **Suspension Overrides Exemption:** Suspending an exempt user immediately transitions effective access to `SUSPENDED` and blocks all ingestion, planning, delivery, and bot workflows.

---

## 7. Credit Ledger & Auditability

Every credit state change writes an append-only row in `credit_transactions` with a unique `idempotency_key` and full post-operation balance snapshots (`balance_after`, `complimentary_balance_after`, `admin_complimentary_balance_after`, `purchased_balance_after`). No balance is ever modified silently.

| `CreditTransactionType`      | Trigger                                               | Balance Effect                                                               |
| ---------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------- |
| `LIFETIME_BONUS`             | Verified $500 lifetime Heleket payment                | `+2,000` (`complimentary_credit_balance`)                                    |
| `PURCHASED_CREDITS`          | Verified Heleket credit package webhook               | `+pack.credits` (`purchased_credit_balance`)                                 |
| `CREDIT_RESERVATION`         | New `HELD` credit reservation acquired                | Reserves `-1` available credit (`reserved_credit_balance += 1`)              |
| `DELIVERY_DEBIT`             | Confirmed successful destination delivery             | Captures reservation (`credit_balance -= 1`, `reserved_credit_balance -= 1`) |
| `CREDIT_RESERVATION_RELEASE` | Confirmed failed/cancelled/reconciled-failed delivery | Returns `+1` reserved credit (`reserved_credit_balance -= 1`)                |
| `ADMIN_GRANT`                | Authenticated admin credit grant                      | `+amount` (`admin_complimentary_credit_balance`)                             |
| `ADMIN_REVOCATION`           | Admin revocation or expired admin grant sweep         | `-amount` (`admin_complimentary_credit_balance`)                             |
| `REVERSAL_CORRECTION`        | Authenticated admin correction                        | `±amount`                                                                    |
| `REFUND_REVERSAL_FLAG`       | Disputed/reversed payment review audit                | `0` (audit marker)                                                           |

---

## 8. Deduplicated User Notifications

`entitlementService.notifyCreditEventIfNeeded` serializes notification checks on `user_entitlements FOR UPDATE` using `last_credit_alert_key`, `last_credit_alert_at`, and `zero_credit_notified_at` (with a 6-hour cooldown per alert key, immediately cleared whenever credits are purchased or granted) to notify users without spamming duplicates when:

1. Available credit balance reaches `0` after delivery (`delivery_depleted`).
2. Available credits are insufficient for the active destination count (`insufficient_credits_for_destinations`, specifying required vs available credits).
3. Distribution is blocked at `0` credits (`distribution_blocked`).
4. A reserved credit is released back to available balance (`reservation_released`, deduplicated per `deliveryId`).
5. A verified Heleket credit purchase restores available balance and distribution (`BillingService.onUserNotification`).

---

## 9. Concurrency & Outage Resilience

- **Simultaneous Source Posts:** Concurrent `prepareUserDistribution` calls serialize on `user_entitlements FOR UPDATE OF ue` inside a single transaction. With 5 available credits and 5 active destinations, exactly one post reserves all 5 credits and prepares 5 deliveries while concurrent posts are atomically skipped with 0 partial deliveries.
- **Simultaneous Destination Deliveries:** Concurrent Stage 4 workers serialize per user on `user_entitlements FOR UPDATE OF ue`; balances can never go negative.
- **Concurrent Credit Purchase & Deliveries:** Heleket webhook settlement and delivery capture both lock `user_entitlements FOR UPDATE`, producing exact arithmetic reconciliation with complete ledger rows.
- **Redis Interruption:** Authoritative billing state lives in PostgreSQL. During a Redis outage, `DeliveryReceiptStore` fails open safely while PostgreSQL enforces reservation, capture, and idempotency without double charging.
- **PostgreSQL Interruption Post-Send:** Credit capture executes idempotently before `markDeliveredForUser`, and the Redis post-send receipt ensures retries reconcile cleanly with zero duplicate Telegram sends and zero double charges.

---

## 10. Verification Coverage

| Suite                                          | File                                                                          | Scope                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 9 Unit & Guard Tests**                 | `tests/billing/phase9-credit-enforcement.test.ts`                             | Exact zero-credit copy, Buy Credits keyboards, insufficient-for-destinations (5 vs 3) & reservation-released messages, `CREDIT_RESERVATION` / `CREDIT_RESERVATION_RELEASE` UI formatting, ingestion all-or-nothing pre-check, manual retry reservation & rollback guards.                                                                                                                                                                                                                                                                                                                                                                    |
| **Phase 9 Live Neon Integration Suite**        | `tests/billing/phase9-credit-enforcement.integration.test.ts`                 | Live Neon PostgreSQL end-to-end verification of zero balance, `PAYMENT_REQUIRED`, `EXEMPT` (`exemptAtDelivery = true`), suspended exempt, 3-vs-5 / 4-vs-5 / 5-vs-5 all-or-nothing, 4-photo album to 5 destinations = 5 credits, automatic retry (429 + 500) reservation reuse, permanent failure release + alert, `UNCERTAIN` hold & `reconcileUncertainAsDelivered` / `reconcileUncertainAsFailed`, pending unreserved vs `HELD` job at 0 balance, Heleket pending/failed/paid/duplicate webhooks, simultaneous source posts, simultaneous deliveries, concurrent purchase + delivery, Redis outage, and PostgreSQL post-send interruption. |
| **Phase 7 Full Monetization & Security Audit** | `tests/acceptance/phase7-monetization-and-security-audit.integration.test.ts` | Live Neon regression audit verifying lifetime access, credit wallet, Heleket payments, admin security, and Phase 9 reservation-retention semantics across retries, pre-send reclaim, and `UNCERTAIN` recovery.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **Phase 3 Credit Wallet & Billing Suite**      | `tests/billing/credit-wallet-and-billing.integration.test.ts`                 | Live Neon regression suite covering credit pricing, priority order, admin grants/expirations, and pagination.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
