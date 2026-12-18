# Heleket Production Readiness Checklist

**Audit Date:** 2026-11-26  
**Provider:** Heleket (Sole Payment Provider for $500 Lifetime Access & All Credit Packages)  
**Verified Official API Base URL:** `https://api.heleket.hk` (Docs: `https://doc.heleket.hk/`)

---

## 1. Integration & Security Audit Status

| Check                                                                                                                                 | Status       | Code / Test Evidence                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Official REST endpoints (`/v1/payment`, `/v1/payment/info`, `/v1/payment/services`, `/v1/payment/resend`, `/v1/test-webhook/payment`) | **Verified** | `src/billing/heleket.client.ts`, `tests/billing/heleket-phase5-provider-and-security.test.ts`                                                    |
| API authentication (`merchant` + `sign = md5(base64(jsonBody) + paymentApiKey)`)                                                      | **Verified** | `computeHeleketSignature`, `postSigned` in `src/billing/heleket.client.ts`                                                                       |
| Webhook signature verification (constant-time `timingSafeEqual`, PHP `\/` slash-escaped raw JSON support)                             | **Verified** | `verifyWebhookSignature` in `src/billing/heleket.client.ts`, `heleket-phase5-provider-and-security.test.ts`                                      |
| Webhook source IP allowlist (`31.133.220.8`)                                                                                          | **Verified** | `HELEKET_ALLOWED_WEBHOOK_IPS`, `normalizeSourceIp` (handles IPv4-mapped IPv6 `::ffff:`)                                                          |
| Order reference & provider invoice ID binding (prevents invoice swap)                                                                 | **Verified** | `settleVerifiedPaymentEvent` (`ORDER_MISMATCH` rejection) in `src/services/billing/billing.service.ts`                                           |
| User ownership cross-check via `additional_data` (`userId` & `telegramUserId`)                                                        | **Verified** | `parseAdditionalDataOwner` (`USER_MISMATCH` rejection)                                                                                           |
| Expected amount & USD paid-amount check (`amount >= order.amountCents` and `payment_amount_usd >= order.amountCents`)                 | **Verified** | `AMOUNT_MISMATCH` rejection in `billing.service.ts`, `heleket-phase5-payments.integration.test.ts`                                               |
| Currency & pinned network validation                                                                                                  | **Verified** | `CURRENCY_MISMATCH` & `NETWORK_MISMATCH` rejections                                                                                              |
| Replay & concurrent duplicate webhook idempotency (`payment_webhook_events` + `FOR UPDATE` row lock)                                  | **Verified** | `heleket-phase5-payments.integration.test.ts` (concurrent `Promise.all` webhooks)                                                                |
| Underpayment handling (`wrong_amount`, `wrong_amount_waiting`)                                                                        | **Verified** | Never grants lifetime access or credits; flags final underpayment for admin review; notifies user once                                           |
| Overpayment handling (`paid_over`)                                                                                                    | **Verified** | Grants exact purchased benefit once (`OVERPAID`); flags surplus in `reviewNote` for accounting review                                            |
| Expired (`cancel` past `expired_at` / `expired`) & Failed (`fail`) invoices                                                           | **Verified** | Transitions order without granting benefits; sends deduplicated user notification                                                                |
| AML Lock / System Fail / Dispute / Refund (`locked`, `system_fail`, `refund_*`, `disputed`)                                           | **Verified** | Preserves credit ledger history; flags order & account for admin review; sends clean user notification without internal notes                    |
| Missed webhook recovery via `PaymentReconciliationService` (`POST /v1/payment/info`)                                                  | **Verified** | `payment-reconciliation.service.ts`, `heleket-phase5-payments.integration.test.ts`, `phase7-monetization-and-security-audit.integration.test.ts` |
| Deduplicated user notifications across webhook retries & reconciliation sweeps                                                        | **Verified** | Persisted `metadataJson.notifiedOutcomes` inside locked `FOR UPDATE` tx (`phase6-account-and-payment-ux.test.ts`)                                |
| Heleket API 503 outage handling (invoice creation & reconciliation)                                                                   | **Verified** | Marks failed invoice `FAILED` (0 credits); preserves pending order during reconciliation outage and settles after recovery                       |
| Both payment types ($500 Lifetime + all 6 Credit Packs)                                                                               | **Verified** | `heleket-phase5-payments.integration.test.ts`                                                                                                    |

---

## 2. Production Deployment Checklist (Operator Actions Required)

### Credentials & Secrets (Must Stay Outside Git)

- [ ] Create/verify production Merchant in Heleket dashboard (`Business -> Merchants -> Settings`).
- [ ] Copy **Merchant UUID** into secret manager as `HELEKET_MERCHANT_ID`.
- [ ] Copy **Payments API Key** (NOT the Payout API key) into secret manager as `HELEKET_PAYMENT_API_KEY`.
- [ ] Confirm `HELEKET_API_BASE_URL=https://api.heleket.hk` (HTTPS enforced automatically when `NODE_ENV=production`).
- [ ] Confirm no placeholder strings (`replace-with-...`) remain; `parseEnv()` now rejects placeholder Heleket secrets in production.

### Public HTTPS Webhook Routing

- [ ] Configure `WEBHOOK_DOMAIN=https://<your-production-domain>` (or explicit `HELEKET_WEBHOOK_CALLBACK_URL=https://<your-production-domain>/payments/heleket/webhook`).
- [ ] Confirm `HELEKET_WEBHOOK_PATH=/payments/heleket/webhook` is exposed via TLS reverse proxy (Caddy/Nginx/Cloudflare) to the `receiver` service on port `3000`.
- [ ] Configure reverse proxy to preserve client IP in `X-Forwarded-For` so IP allowlist enforcement sees Heleket's origin IP (`31.133.220.8`).
- [ ] Set `HELEKET_ALLOWED_WEBHOOK_IPS=31.133.220.8`.
- [ ] Verify `POST /payments/heleket/webhook` returns HTTP `403` for unsigned/forged requests and HTTP `200` only after verified processing.

### Background Reconciliation & Process Roles

- [ ] In split-role deployments (`docker-compose.prod.yml`):
  - `receiver`: serves Telegram webhook + `/payments/heleket/webhook` (`HELEKET_RECONCILIATION_ENABLED=false`).
  - `worker`: runs `PaymentReconciliationService` (`HELEKET_RECONCILIATION_ENABLED=true`, `HELEKET_RECONCILIATION_INTERVAL_MS=60000`, `HELEKET_RECONCILIATION_BATCH_SIZE=20`, `HELEKET_RECONCILIATION_REQUEST_DELAY_MS=250`).
- [ ] Confirm `HELEKET_INVOICE_LIFETIME_SECONDS=3600` (within Heleket's documented `300..43200` range).

### Pre-Launch Smoke Verification (Requires Explicit Owner Approval)

- [ ] Run `npx tsx scripts/preflight-check.ts` on the production server and verify `heleket_payment_gateway: ok` and `database_neon: ok`.
- [ ] Call Heleket `POST /v1/payment/services` via credentials check (read-only, zero funds moved) to confirm merchant credentials are active.
- [ ] Trigger a Heleket `POST /v1/test-webhook/payment` test callback against your staging/production webhook URL to verify end-to-end TLS, IP allowlist (`31.133.220.8`), and MD5 signature verification.
- [ ] (Optional, with owner approval) Perform one real minimum **$10 (1,000 credits)** purchase and verify invoice creation → payment → webhook confirmation → balance update → `/payments` record.

---

## 3. Incomplete / Pending Items

- **Current workspace `.env`:** `HELEKET_MERCHANT_ID`, `HELEKET_PAYMENT_API_KEY`, `WEBHOOK_DOMAIN`, `WEBHOOK_SECRET`, and `HELEKET_ALLOWED_WEBHOOK_IPS` are not yet populated in the local `.env`.
- **Live cryptocurrency transaction test:** Intentionally not executed without explicit user approval.
