# Heleket Payment Gateway Integration Guide

Heleket is the **sole payment provider** for every payment in this Telegram Distribution Bot:

1. **One-Time Lifetime Bot Access** — USD 500 default (includes **2,000 complimentary distribution credits** granted strictly after verified payment).
2. **Additional Credit Package Purchases** — Fixed exchange rate **USD 10 = 1,000 credits** (minimum purchase USD 10 / 1,000 credits) across all 6 configured packages (`1,000`, `5,000`, `10,000`, `20,000`, `50,000`, `100,000` credits).

---

## 1. Verified Official API Specification

All endpoints, request/response structures, signing rules, IP addresses, and status codes in this codebase were verified directly against Heleket's live official API documentation:

- **Live Official Documentation:** `https://doc.heleket.hk/` (`https://doc.heleket.hk/llms.txt`)
- **Live Official API Endpoint:** `https://api.heleket.hk/`
- **Note on `.money` / `.com` Domains:** During Phase 5 verification, `https://doc.heleket.money/` returned Cloudflare HTTP `521` and `api.heleket.com` had no DNS records, whereas `https://doc.heleket.hk/`, `https://heleket.hk/`, and `https://api.heleket.hk/` are live and authoritative. `HELEKET_API_BASE_URL` defaults to `https://api.heleket.hk` and remains configurable via `.env`.

### Verified Endpoints Used

| Method & Path                   | Purpose                                                                                                                                                                        | Implementation                                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `POST /v1/payment`              | Create a hosted cryptocurrency invoice (`amount`, `currency`, `order_id`, `url_callback`, `lifetime`, `is_payment_multiple`, `accuracy_payment_percent: 0`, `additional_data`) | `HeleketClient.createInvoice` ([heleket.client.ts](file:///Users/Apple/Dev/posta/src/billing/heleket.client.ts)) |
| `POST /v1/payment/info`         | Look up authoritative invoice status (`uuid` or `order_id`) for reconciliation and missed webhook recovery                                                                     | `HeleketClient.getPaymentInfo`                                                                                   |
| `POST /v1/payment/services`     | Retrieve enabled merchant currencies, networks, min/max limits, and commissions (`{}`)                                                                                         | `HeleketClient.listPaymentServices`                                                                              |
| `POST /v1/payment/resend`       | Re-trigger a webhook for finalized `paid`, `paid_over`, or `wrong_amount` invoices                                                                                             | `HeleketClient.resendWebhook`                                                                                    |
| `POST /v1/test-webhook/payment` | Official Heleket test webhook generator (verifies webhook endpoint & signature without real funds)                                                                             | `HeleketClient.sendTestPaymentWebhook`                                                                           |

### Supported Currencies & Networks

Per Heleket's official documentation (`https://heleket.hk/llms.txt` and `POST /v1/payment/services`), Heleket supports **17 cryptocurrencies across 8 networks** (including BTC, ETH, USDT on TRON/ETH/BSC/POLYGON, USDC on ETH/BSC/POLYGON/TRON, TRX, BNB, TON, LTC, BCH, DOGE, DAI, MATIC, DASH, XMR).

When invoices are created with `"currency": "USD"` and no fixed `network`/`to_currency`, Heleket's hosted payment form lets the payer choose any enabled cryptocurrency and blockchain network configured in the merchant's Heleket dashboard.

---

## 2. Merchant Account Setup

1. Create a Heleket account at `https://dash.heleket.hk/login` and open **Business → Merchants → Create merchant**.
2. Open the merchant **Settings** tab, submit your domain/bot verification request, and wait for merchant moderation approval.
3. Copy two values from **Business → Merchants → Settings**:
   - **Merchant UUID** → `HELEKET_MERCHANT_ID`
   - **Payment API Key** → `HELEKET_PAYMENT_API_KEY` (never use the Payout API key; mixing keys causes signature validation failures).
4. Enable the cryptocurrencies and networks you want to accept in your merchant settings.

---

## 3. Environment Configuration (`.env`)

Configure the following environment variables on your server (see [.env.example](file:///Users/Apple/Dev/posta/.env.example)):

```env
# Billing defaults
LIFETIME_ACCESS_PRICE_USD=500
LIFETIME_ACCESS_CURRENCY=USD
LIFETIME_BONUS_CREDITS=2000
CREDITS_PER_DELIVERY=1
CREDITS_PER_USD=100

# Heleket Payment Gateway
HELEKET_MERCHANT_ID=your-merchant-uuid
HELEKET_PAYMENT_API_KEY=your-payment-api-key
HELEKET_API_BASE_URL=https://api.heleket.hk
HELEKET_WEBHOOK_PATH=/payments/heleket/webhook
# Defaults to WEBHOOK_DOMAIN + HELEKET_WEBHOOK_PATH if omitted
HELEKET_WEBHOOK_CALLBACK_URL=https://bot.example.com/payments/heleket/webhook
# Official documented Heleket webhook IP address
HELEKET_ALLOWED_WEBHOOK_IPS=31.133.220.8
# Invoice expiration lifetime in seconds (Heleket allows 300..43200; default 3600 = 1 hour)
HELEKET_INVOICE_LIFETIME_SECONDS=3600

# Background Payment Reconciliation
HELEKET_RECONCILIATION_ENABLED=true
HELEKET_RECONCILIATION_INTERVAL_MS=60000
HELEKET_RECONCILIATION_BATCH_SIZE=20
HELEKET_RECONCILIATION_REQUEST_DELAY_MS=250
```

> **Fail-Closed Placeholder Protection:** Placeholder credentials containing `replace-with`, `replace_with`, `your_merchant`, or `changeme` are automatically treated as unconfigured so no live API calls are attempted with sample values.

---

## 4. Webhook Setup in Production

1. Expose your bot's HTTPS server publicly at `https://<your-domain>/payments/heleket/webhook` (mounted in both Telegram webhook mode and the standalone health/payment HTTP server).
2. Set `HELEKET_WEBHOOK_CALLBACK_URL` (or `WEBHOOK_DOMAIN` + `HELEKET_WEBHOOK_PATH`). Every invoice created via `POST /v1/payment` automatically passes this exact `url_callback`.
3. Set `HELEKET_ALLOWED_WEBHOOK_IPS=31.133.220.8` (Heleket's officially documented webhook sender IP). Ensure your reverse proxy sets `X-Forwarded-For` cleanly if sitting in front of Node.js.
4. Verified webhooks return `HTTP 200` immediately after atomic database processing; rejected signatures or unauthorized IPs return `HTTP 403`; malformed or mismatched payloads return `HTTP 400`; non-JSON `Content-Type` returns `HTTP 415`; transient database/runtime errors return `HTTP 500` so Heleket retries automatically.

### Documented Settlement & Exception Business Rules

- **Underpayment (`wrong_amount` / `wrong_amount_waiting` or `payment_amount_usd < expected`):**
  - Never awards credits or activates lifetime access.
  - Preserves actual paid crypto/USD amounts, network, and transaction hash on the invoice and flags `requiresReview = true` (and account review flag on final underpayment) for administrator review.
- **Overpayment (`paid_over` or `payment_amount_usd > expected`):**
  - Awards the **exact originally invoiced** benefit once (`2,000` complimentary credits for lifetime access, or exact calculated credits for credit purchases).
  - Never silently alters `creditsToGrant`.
  - Sets invoice status to `OVERPAID`, flags `requiresReview = true`, and preserves actual paid amounts and surplus details in `reviewNote` and `metadataJson` for accounting review.
- **Expired, Failed, and Cancelled Invoices (`EXPIRED`, `FAILED`, `CANCELLED`):**
  - Direct webhooks (`source = 'webhook'`) arriving with `paid`/`paid_over` for an already expired, failed, or cancelled invoice **never** grant benefits automatically; the invoice transitions to `REVIEW_REQUIRED` with actual payment evidence preserved for review.
  - Genuine late payments on terminal non-paid invoices may only be settled via explicit authoritative Heleket API reconciliation (`POST /v1/payment/info` with `allowTerminalLatePaymentReconciliation: true`), requiring `is_final === true`, non-empty `txHash`, matching invoice identifiers/currency/owner, and verified paid amount `>= expected`.
  - `DISPUTED`, `REVERSED`, and `REVIEW_REQUIRED` invoices never auto-grant benefits.
- **End-to-End Traceability:**
  - Every settled payment links Heleket `providerInvoiceId` (`uuid`) and `providerTxHash` (`txid`) -> internal `PaymentOrder` (`id`, `orderNumber`) -> `PaymentWebhookEvent` (`eventKey`, `outcome`) -> wallet `CreditTransaction` (`id`, `idempotencyKey`, `paymentOrderId`) without logging any secrets.

---

## 5. Official Testing / Sandbox Availability & Safe Testing Procedure

- **Official Sandbox Availability:** Heleket does **not** offer a separate sandbox domain or testnet fake-funds API environment.
- **Official Test Mechanism:** Heleket provides `POST https://api.heleket.hk/v1/test-webhook/payment`, which delivers a validly signed test webhook for any supported `status` (`paid`, `paid_over`, `wrong_amount`, `cancel`, `fail`, `locked`, etc.) to your `url_callback` **without spending real funds**.
- **Automated Test Suites (Zero Real Funds):**
  - Unit & contract tests: `npx vitest run tests/billing/heleket-phase5-provider-and-security.test.ts tests/billing/heleket-and-ux.test.ts`
  - Live Neon PostgreSQL integration tests (with signed mock Heleket HTTP transport): `npx vitest run tests/billing/heleket-phase5-payments.integration.test.ts`
- Never test using real cryptocurrency funds without explicit business-owner approval.
