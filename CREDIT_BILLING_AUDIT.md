# Credit Billing & Accounting Audit

**Audit Date:** 2026-11-26  
**Scope:** Fixed Credit Pricing, Package Integrity, 1-Credit-Per-Successful-Delivery Accounting, Multi-Destination & Media/Album Billing, Spending Priority, Concurrency, and Uncertain Outcome Handling.

---

## 1. Credit Pricing Verification

Exact fixed exchange rate enforced server-side in `src/billing/credit-packs.ts` and `src/services/billing/entitlement.service.ts`:

| Package Code  | Credits | Price (USD) | Effective Rate   | Verified |
| ------------- | ------: | ----------: | ---------------- | -------- |
| `pack_1000`   |   1,000 |      $10.00 | $1 = 100 credits | **PASS** |
| `pack_5000`   |   5,000 |      $50.00 | $1 = 100 credits | **PASS** |
| `pack_10000`  |  10,000 |     $100.00 | $1 = 100 credits | **PASS** |
| `pack_20000`  |  20,000 |     $200.00 | $1 = 100 credits | **PASS** |
| `pack_50000`  |  50,000 |     $500.00 | $1 = 100 credits | **PASS** |
| `pack_100000` | 100,000 |   $1,000.00 | $1 = 100 credits | **PASS** |

**Pricing Guardrails Verified (`credit-pricing-and-wallet.test.ts`, `credit-wallet-and-billing.integration.test.ts`):**

- Minimum purchase floor strictly enforced: **USD 10 / 1,000 credits** (`BELOW_MINIMUM_PRICE` / `BELOW_MINIMUM_CREDITS`).
- Discounts, bonus multipliers, overcharging, and non-USD pricing rejected by `validateCreditPackagePricing`.
- Users cannot pass custom quantities or prices via Telegram callbacks (`cp:<packId>` resolves strictly against active database `credit_packages`; server determines `amountCents` and `creditsToGrant`).
- Only initial complimentary grant is the **2,000 credits** included with a verified $500 lifetime purchase.

---

## 2. Distribution Billing & Media Type Verification

Verified against live Neon PostgreSQL in `tests/billing/credit-wallet-and-billing.integration.test.ts` and `tests/acceptance/phase7-monetization-and-security-audit.integration.test.ts`:

| Scenario                                                     | Expected Charge                                     | Observed Result                                                                         | Status   |
| ------------------------------------------------------------ | --------------------------------------------------- | --------------------------------------------------------------------------------------- | -------- |
| Single destination (text)                                    | 1 credit                                            | 1 credit                                                                                | **PASS** |
| Multiple destinations (2 dests, 10 dests)                    | 1 credit per active destination                     | Exact 2 / 10 credits                                                                    | **PASS** |
| Different languages & translation reuse (3 langs → 10 dests) | 10 credits (translation adds 0 extra cost)          | 10 credits (3 translation calls, 10 deliveries)                                         | **PASS** |
| Photo delivery                                               | 1 credit per destination                            | 1 credit per destination                                                                | **PASS** |
| Video delivery                                               | 1 credit per destination                            | 1 credit per destination                                                                | **PASS** |
| Document delivery                                            | 1 credit per destination                            | 1 credit per destination                                                                | **PASS** |
| Media albums (3-photo & 4-photo albums, 1, 2 & 5 dests)      | 1 credit per destination (NOT per photo)            | Exact 1 / 2 / 5 credits                                                                 | **PASS** |
| Failed delivery (Telegram 4xx/5xx or translation failure)    | 0 credits                                           | Reservation released immediately; 0 deducted                                            | **PASS** |
| Automatic retry after transient failure                      | 1 credit total once delivered                       | 0 on failure + 1 on success = 1 credit                                                  | **PASS** |
| Duplicate Telegram update / duplicate delivery job           | 0 extra credits                                     | Ignored via DB idempotency (`delivery-credit:<deliveryId>`)                             | **PASS** |
| Worker restart / pre-send crash recovery                     | 1 credit total                                      | Reservation released on reclaim; 1 credit upon delivery                                 | **PASS** |
| Redis interruption during delivery                           | 1 credit                                            | PostgreSQL remains authoritative; 1 credit deducted                                     | **PASS** |
| PostgreSQL blip after Telegram send succeeds                 | 1 credit total, 0 duplicate sends                   | Reconciled from Redis receipt; 0 extra send, 0 double-charge                            | **PASS** |
| Concurrent deliveries exceeding remaining balance            | Never negative; exact available credits spent       | `SELECT ... FOR UPDATE` + `CreditReservation` zero-overdraw verified                    | **PASS** |
| Insufficient credit balance (0 credits)                      | 0 deliveries, history preserved, user notified once | Blocked; `zeroCreditNotifiedAt` deduplicates notice; resumes automatically after top-up | **PASS** |
| Exempt user distribution                                     | 0 credits deducted; deliveries still recorded       | 5 deliveries recorded, 0 credit transactions                                            | **PASS** |
| Suspended user distribution & credit purchase                | Blocked; never auto-restored by payment             | Blocked across pipeline, commands, and callbacks                                        | **PASS** |

---

## 3. Credit Spending Priority & Ledger Integrity

Verified in `tests/billing/credit-wallet-and-billing.integration.test.ts`:

1. **`LIFETIME_COMPLIMENTARY`** credits consumed first.
2. **`ADMIN_COMPLIMENTARY`** credits consumed second using **FEFO** (earliest `expiresAt` first, then non-expiring grants); expired admin grants are automatically zeroed out before balance reads/deductions.
3. **`PURCHASED`** credits consumed last and never expire automatically.
4. Every balance change writes an immutable `CreditTransaction` audit row with running snapshots (`balanceAfter`, `complimentaryBalanceAfter`, `adminComplimentaryBalanceAfter`, `purchasedBalanceAfter`) and a unique `idempotencyKey`.

---

## 4. Uncertain Telegram Send Outcome Investigation

**Question Audited:** _What happens if Telegram accepts a message externally, but the network drops or the worker crashes before a destination `message_id` is recorded?_

1. **Before External Send:** `reserveDeliveryCredit` locks `user_entitlements FOR UPDATE` and creates a `CreditReservation(status = RESERVED)` for 1 credit. `claimAndStartExternalSendAttempt` sets `status = DELIVERING` and `externalSendStartedAt = NOW()`.
2. **If Telegram Succeeds & Receipt Cached in Redis, Then DB Blips/Worker Crashes:**
   - **Phase 7 Audit Fix Applied:** In `pipeline-stages.service.ts` (Steps 2 & 7) and `recovery.service.ts` (Step 5), idempotent `consumeDeliveryCredits` now commits **strictly before** `markDeliveredForUser`.
   - If the DB fails before `markDeliveredForUser`, the Redis receipt remains intact; on retry/recovery, Step 2 reconciles from the cached receipt without re-calling Telegram, `consumeDeliveryCredits` returns `{ alreadyDeducted: true }` (zero double-charge), and `markDeliveredForUser` commits `DELIVERED`.
3. **If Ambiguous Timeout or Worker Crash Occurs After `externalSendStartedAt` With NO Receipt:**
   - The system **never blindly resends** (preventing duplicate channel posts) and **immediately releases the `CreditReservation`** (`DELIVERY_UNCERTAIN` / `CRASH_AFTER_EXTERNAL_SEND_STARTED_UNCERTAIN`), resulting in **0 credit charges**.
   - The delivery is marked `UNCERTAIN` and logged to `dead_letter_jobs` for operator inspection. If an operator later confirms the message landed on Telegram and invokes `reconcileUncertainAsDelivered`, exactly 1 credit is deducted idempotently.

---

## 5. Known Limitations & Residual Risks

- **Zero-Credit Race When Balance Is Shared Across Many Simultaneous Posts:** `CreditReservation` guarantees the wallet balance can never go negative, but if a user has 1 credit left and 2 destination deliveries race concurrently, 1 succeeds (consuming the final credit) and the other is cleanly `SKIPPED` with a deduplicated low-credit notification.
- **Edit Synchronization Cost:** Synchronizing an edit (`edited_channel_post`) to an already-delivered destination message does **not** charge an extra credit (consistent with 1 credit per destination delivery).
- **Uncertain Outcome Manual Resolution:** `UNCERTAIN` deliveries require explicit operator reconciliation (`reconcileUncertainAsDelivered` or `reconcileUncertainForRetry`); this is an intentional trade-off because Telegram's Bot API does not offer a client-supplied idempotency key on `sendMessage`.
