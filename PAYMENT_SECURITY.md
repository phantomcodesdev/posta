# Payment Security & Anti-Fraud Controls

This document details all cryptographic, transactional, database, and operational security controls protecting Heleket payments, lifetime entitlements, and credit wallets.

---

## 1. Cryptographic Authentication & Webhook Verification

### Outbound API Request Signing

Every call to `https://api.heleket.hk/v1/*` sends:

- `merchant: <HELEKET_MERCHANT_ID>`
- `sign: md5(base64_encode(jsonBody) + HELEKET_PAYMENT_API_KEY)` (lowercase hex)
- `Content-Type: application/json`

### Inbound Webhook Validation (`/payments/heleket/webhook`)

Before any database mutation is considered, `HeleketClient.verifyWebhook` enforces:

1. **Provider Configuration Check:** Fails closed (`HELEKET_NOT_CONFIGURED`) if `HELEKET_PAYMENT_API_KEY` is missing or a placeholder.
2. **Source IP Allowlisting:** When `HELEKET_ALLOWED_WEBHOOK_IPS` is configured (recommended production value: `31.133.220.8`), any request from another IP is rejected immediately with HTTP `403` (`IP_NOT_ALLOWED`).
3. **Constant-Time Signature Verification:** Extracts `sign` from the JSON payload and validates `md5(base64_encode(signStrippedJson) + HELEKET_PAYMENT_API_KEY)` using `crypto.timingSafeEqual` (supporting PHP `json_encode` `\/` slash escaping as documented by Heleket, standard `JSON.stringify`, and raw byte-stripped JSON). Invalid or missing signatures return HTTP `403`.
4. **Payload Schema & Type Enforcement:** Validates required fields (`uuid`, `order_id`, `status`, `amount`, `currency`, `sign`) via Zod and rejects non-`payment` webhook types (such as static wallet callbacks).

---

## 2. Order, User, Amount, Currency, and Network Cross-Validation

Inside an atomic PostgreSQL transaction (`SELECT ... FROM payment_orders ... FOR UPDATE`), `BillingService.settleVerifiedPaymentEvent` verifies:

1. **Order Existence & Invoice Binding:** The order must exist in `payment_orders`, `event.orderNumber` must match `order.orderNumber`, and if `order.providerInvoiceId` is already stored, `event.providerInvoiceId` must match it identically (prevents invoice-swap / cross-order attribution attacks).
2. **User Ownership Binding:** Every created invoice embeds `additional_data` containing `{ userId, telegramUserId }`. If present in the webhook/lookup payload, both must match `order.userId` and `order.telegramUserId` (`USER_MISMATCH` rejected).
3. **Currency Match:** `event.currency` must match `order.currency` (`CURRENCY_MISMATCH` rejected).
4. **Network Match:** If `order.expectedNetwork` is pinned, `event.network` must match case-insensitively (`NETWORK_MISMATCH` rejected).
5. **Amount Match & Underpayment Defense:**
   - Invoices are always created with `accuracy_payment_percent: 0` so Heleket never silently marks an underpayment as paid.
   - For `paid` / `overpaid`, both invoice `amount` and (when present for USD orders) `payment_amount_usd` must be `>= order.amountCents` (`AMOUNT_MISMATCH` rejected).
   - For `wrong_amount` / `wrong_amount_waiting` (`UNDERPAID`), benefits are **never** granted automatically and finalized underpayments flag both `PaymentOrder.requiresReview = true` and `UserEntitlement.flaggedForReview = true`.
   - For `locked` (Heleket AML lock), `system_fail`, `refund_fail`, `refund_process`, or any unknown status (`REVIEW_REQUIRED`), benefits are **never** granted and the case is flagged for admin review.

---

## 3. Idempotency, Concurrency, and Replay Prevention

Multiple independent database invariants guarantee every successful payment produces its business effect **exactly once**, even under concurrent duplicate webhooks and simultaneous reconciliation sweeps:

| Defense Layer                   | Mechanism                                                                                                                               | Enforcement                                                              |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Row-level serialization         | `SELECT id FROM payment_orders ... FOR UPDATE` and `SELECT id FROM user_entitlements ... FOR UPDATE`                                    | Serializes concurrent webhooks & reconciler runs                         |
| Webhook event deduplication     | `payment_webhook_events.event_key` (`@unique`, deterministic SHA-256 fingerprint of invoice/order/status/amounts/network/txid/finality) | Rejects exact replayed webhook events as `duplicate_ignored`             |
| Order uniqueness                | `payment_orders.order_number` (`@unique`) and `payment_orders.provider_invoice_id` (`@unique`)                                          | Prevents duplicate orders or duplicate invoice bindings                  |
| Order settlement guard          | `(status IN ('PAID','OVERPAID')) AND settled_at IS NOT NULL`                                                                            | Prevents re-settling an already-paid order from a different webhook/poll |
| Credit ledger idempotency       | `credit_transactions.idempotency_key` (`@unique`: `lifetime-bonus:<userId>` and `credit-purchase:<orderId>`)                            | Hard PostgreSQL guarantee against double bonus or double credit grants   |
| Lifetime entitlement uniqueness | `user_entitlements.lifetime_payment_order_id` (`@unique`) & `lifetime_bonus_grant_tx_id` (`@unique`)                                    | Enforces one-time lifetime bonus grant per user                          |

---

## 4. Prohibited Claims & Untrusted Inputs

- **Never trust user-supplied pricing or quantities:** Telegram callbacks carry only a package code (`cp:pack_1000`); exact credit quantity and USD price are always loaded from PostgreSQL `credit_packages` and validated against the fixed USD 10 = 1,000 credits exchange rate.
- **Never trust screenshots or user-submitted transaction hashes:** There is no user flow to submit a txid or receipt image to unlock access or credits.
- **No unprotected "mark paid" admin command:** No bot command allows marking a `PaymentOrder` as `PAID` manually. Only verified Heleket webhooks or verified `POST /v1/payment/info` lookups can settle an order. Any manual credit accounting correction requires password-authenticated admin access (`AdminAuthService.assertAuthorized`), explicit confirmation, and creates an immutable `AdminAuditLog` entry plus a `REVERSAL_CORRECTION` ledger transaction.
- **Credential secrecy:** `HELEKET_PAYMENT_API_KEY` is registered with the runtime secret redactor ([redact.ts](file:///Users/Apple/Dev/posta/src/utils/redact.ts)) and Pino redaction paths ([logger.ts](file:///Users/Apple/Dev/posta/src/config/logger.ts)), and is never logged, persisted in PostgreSQL, or returned to Telegram users.
