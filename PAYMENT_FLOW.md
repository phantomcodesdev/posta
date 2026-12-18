# Payment Flow & Lifecycle Architecture

This document explains the end-to-end payment lifecycle for one-time lifetime access purchases, credit package purchases, normalized payment states, background reconciliation, and user/admin interfaces.

---

## 1. Separated Architecture

Payment processing is split across strictly separated modules so the payment gateway **never** directly touches wallet balances or entitlement state:

1. **Provider Abstraction & Transport** ([payment-provider.ts](file:///Users/Apple/Dev/posta/src/billing/payment-provider.ts), [heleket.client.ts](file:///Users/Apple/Dev/posta/src/billing/heleket.client.ts)) — Signs API requests, creates invoices, queries invoice info, and verifies webhook signatures/IPs.
2. **Billing & Settlement Service** ([billing.service.ts](file:///Users/Apple/Dev/posta/src/services/billing/billing.service.ts)) — Creates internal `PaymentOrder` records, enforces pricing rules, validates order/user/amount/currency/network match, deduplicates webhook events via `PaymentWebhookEvent`, transitions normalized order statuses, and atomically applies entitlements and wallet credits inside a single PostgreSQL transaction.
3. **Background Reconciliation Service** ([payment-reconciliation.service.ts](file:///Users/Apple/Dev/posta/src/services/billing/payment-reconciliation.service.ts)) — Periodically polls open/pending orders via `POST /v1/payment/info` to recover missed webhooks and expire stale invoices while respecting provider rate limits.
4. **Entitlement & Wallet Engine** ([entitlement.service.ts](file:///Users/Apple/Dev/posta/src/services/billing/entitlement.service.ts)) — Manages `AccountAccessState`, credit categories (`LIFETIME_COMPLIMENTARY`, `ADMIN_COMPLIMENTARY`, `PURCHASED`), atomic credit reservations/debits, and package catalog validation.
5. **User & Admin Telegram Interfaces** ([menu.handler.ts](file:///Users/Apple/Dev/posta/src/bot/handlers/menu.handler.ts), [admin.handler.ts](file:///Users/Apple/Dev/posta/src/bot/handlers/admin.handler.ts)) — Presents invoices, pending/confirmed status, paginated payment history, and password-protected admin payment filtering.

---

## 2. One-Time Lifetime Access Flow (USD 500 + 2,000 Bonus Credits)

1. User opens `/account` (or taps **Purchase Lifetime Access**).
2. Server verifies:
   - Account is not `SUSPENDED`.
   - Account is not `EXEMPT` (exempt users never generate unnecessary invoices).
   - Account does not already own `LIFETIME_ACTIVE` (strictly one-time purchase — no recurring invoices or subscriptions).
3. Server reads the protected `BillingConfig` price (default USD 500) and bonus credits (default 2,000).
4. Creates a unique `PaymentOrder` (`order_number = ord_lt_...`, `telegram_user_id`, `amount_cents = 50000`, `credits_to_grant = 2000`, `status = PENDING`).
5. Calls Heleket `POST /v1/payment` with `accuracy_payment_percent: 0`, `is_payment_multiple: true`, `url_callback`, and `additional_data: {"userId","telegramUserId","kind":"LIFETIME_ACCESS"}`.
6. Updates `PaymentOrder` to `AWAITING_PAYMENT` with `provider_invoice_id`, `payment_url`, and `expires_at`, and displays the hosted Heleket payment link. Pending orders also appear in `/account` and `/payments`.
7. **Zero credits and zero lifetime activation occur prior to verified confirmation.**
8. Upon verified Heleket webhook (or background reconciliation lookup):
   - Locks `payment_orders` row `FOR UPDATE` and `user_entitlements` row `FOR UPDATE`.
   - Validates signature, IP, order ID, invoice ID, embedded user ownership, currency, network, and paid amount.
   - Marks order `PAID` (or `OVERPAID` with review flag), sets `paid_at`, `verified_at`, `settled_at`.
   - Activates `lifetime_active = true` (`LIFETIME_ACTIVE` unless suspended).
   - Grants **exactly 2,000 complimentary credits** using unique `idempotency_key = "lifetime-bonus:<userId>"`.
   - Notifies the user on Telegram.

---

## 3. Credit Package Purchase Flow (USD 10 = 1,000 Credits)

Default fixed-rate packages (stored in PostgreSQL `credit_packages`):

| Package Code  | Credits | Price (USD)   |
| ------------- | ------- | ------------- |
| `pack_1000`   | 1,000   | $10 (minimum) |
| `pack_5000`   | 5,000   | $50           |
| `pack_10000`  | 10,000  | $100          |
| `pack_20000`  | 20,000  | $200          |
| `pack_50000`  | 50,000  | $500          |
| `pack_100000` | 100,000 | $1,000        |

1. User selects a package callback (`cp:<packCode>`) from `/credits → Buy Credits`.
2. Server ignores any client-supplied price/quantity and loads the active package directly from PostgreSQL `credit_packages`, re-validating the USD 10 / 1,000-credit minimum floor and fixed USD 1 = 100 credits exchange rate.
3. Server confirms the user has `LIFETIME_ACTIVE` (rejects `PAYMENT_REQUIRED`, `EXEMPT`, and `SUSPENDED`).
4. Creates `PaymentOrder` (`ord_cr_...`) and Heleket invoice, returning the hosted payment link.
5. After verified Heleket confirmation, grants the exact package quantity in the non-expiring `PURCHASED` credit category using unique `idempotency_key = "credit-purchase:<orderId>"` and notifies the user with updated balances.

---

## 4. Normalized Payment Statuses & Official Heleket Mapping

| Official Heleket Status                                                 | Normalized Internal `PaymentOrderStatus`     | Benefit Granted?                        | Manual Review Flagged?                                       |
| ----------------------------------------------------------------------- | -------------------------------------------- | --------------------------------------- | ------------------------------------------------------------ |
| `check`, `process`, `confirm_check`                                     | `PENDING` / `AWAITING_PAYMENT` / `VERIFYING` | No                                      | No                                                           |
| `paid`                                                                  | `PAID`                                       | **Yes (once)**                          | No                                                           |
| `paid_over`                                                             | `OVERPAID`                                   | **Yes (exact ordered benefit once)**    | **Yes** (`requires_review = true`, surplus note)             |
| `wrong_amount_waiting`                                                  | `UNDERPAID`                                  | **No** (user notified to pay remainder) | No (until finalized)                                         |
| `wrong_amount`                                                          | `UNDERPAID`                                  | **No**                                  | **Yes** (`requires_review = true`, user entitlement flagged) |
| `cancel` (at/after `expires_at`)                                        | `EXPIRED`                                    | No                                      | No                                                           |
| `cancel` (before `expires_at`)                                          | `CANCELLED`                                  | No                                      | No                                                           |
| `fail`                                                                  | `FAILED`                                     | No                                      | No                                                           |
| `locked` (AML), `system_fail`, `refund_process`, `refund_fail`, unknown | `REVIEW_REQUIRED`                            | **No**                                  | **Yes** (`requires_review = true`, audit entry recorded)     |
| `disputed`                                                              | `DISPUTED`                                   | No (history preserved)                  | **Yes**                                                      |
| `refund_paid`, `reversed`, `chargeback`                                 | `REVERSED`                                   | No (history preserved)                  | **Yes**                                                      |

---

## 5. Background Payment Reconciliation

`PaymentReconciliationService` runs on a controlled interval (`HELEKET_RECONCILIATION_INTERVAL_MS`, default 60s) with a non-overlapping lock:

- Queries up to `HELEKET_RECONCILIATION_BATCH_SIZE` (default 20) open orders (`PENDING`, `AWAITING_PAYMENT`, `VERIFYING`, `UNDERPAID`) created within the last 48 hours, prioritizing least-recently reconciled orders (`last_reconciled_at ASC NULLS FIRST`).
- Waits `HELEKET_RECONCILIATION_REQUEST_DELAY_MS` (default 250 ms) between provider API requests to respect Heleket rate limits.
- Calls `POST /v1/payment/info` and pipes the verified result into the exact same transactional idempotent settlement path (`settleVerifiedPaymentEvent`), recovering missed webhooks without duplicate grants.
- Expires stale orders that never received a `provider_invoice_id` locally without wasting API calls.

---

## 6. User Payment History & Admin Payment Management

- **User Payment History (`/payments`):** Paginated (`ph:<page>`) showing purchase type, amount, currency, paid crypto amount & blockchain network (when available), credits purchased, created & paid UTC timestamps, normalized status, and provider references (`Invoice` UUID and blockchain `Tx` hash).
- **Admin Payment Management (`/admin → Payment Management`):** Strictly behind password authentication (`AdminAuthService.assertAuthorized`), providing live status counts and instant filter tabs for **All**, **Pending**, **Paid/Overpaid**, **Failed/Cancelled**, **Expired**, and **Review Required**, plus **Search Payments by User** (`@username` or numeric Telegram ID) and **Resolve Payment Review Flag**.
