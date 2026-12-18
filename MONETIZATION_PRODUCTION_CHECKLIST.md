# Monetization, Access Control & Credit Enforcement — Production Readiness Checklist

**Audit Date:** 2026-11-27  
**System:** Multi-User Telegram Distribution Bot (`posta`)  
**Monetization Model:** Mandatory USD 500 One-Time Lifetime Access (+2,000 complimentary credits) · Fixed Credit Pricing (`USD 10 = 1,000 credits`, min `$10 / 1,000`) · Strict `1 credit = 1 successful destination delivery` · Heleket Sole Payment Provider · Password-Protected `/admin` Panel.

---

## 1. Honest Go / No-Go Verdict

| Domain                                                                 | Status                      | Summary                                                                                                                                                         |
| ---------------------------------------------------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Application Code, Security Fixes & Database Schema (14 Migrations)** | **PASS**                    | All 4 Phase 10 audit findings remediated; `format:check`, `prisma:validate`, `typecheck`, `build`, `lint`: **0 errors, 0 warnings**.                            |
| **Automated Unit & Security Verification**                             | **PASS**                    | **27/27 unit test files — 170/170 tests passed** (0 failed, 0 skipped).                                                                                         |
| **Automated Live Neon PostgreSQL Integration Verification**            | **PASS**                    | **7/7 audit integration suites — 20/20 tests passed** (0 failed, 0 skipped), covering Phases 3, 4, 5, 7, 8, 9, and 10 end-to-end.                               |
| **Production Environment Provisioning & Live Smoke Check**             | **PENDING OPERATOR ACTION** | Local `.env` is development-only and lacks live Heleket keys, `ADMIN_PASSWORD`, `WEBHOOK_DOMAIN`, `WEBHOOK_SECRET`, TLS `REDIS_URL`, and `DIRECT_DATABASE_URL`. |

**Overall Verdict:** **CONDITIONALLY READY FOR PRODUCTION.** The codebase has passed all critical access-control, credit-enforcement, Heleket security, admin security, multi-user isolation, and failure-recovery audits. Complete every operator item in Sections 2–6 below before opening the bot to real paying users.

---

## 2. Database & Migration Checklist (Neon PostgreSQL)

- [ ] Provision production Neon PostgreSQL database and obtain **both** connection strings:
  - `DATABASE_URL` — Neon **pooled** (`-pooler`) URL with `?sslmode=verify-full` (runtime queries).
  - `DIRECT_DATABASE_URL` — Neon **direct** (non-pooled) URL with `?sslmode=verify-full` (Prisma migrations; replace placeholder hostname `HOST.REGION.aws.neon.tech`).
- [ ] Run `npm run prisma:migrate:deploy` non-destructively and verify all **14** migrations are applied with `0` unfinished or rolled-back entries (including `20261127040000_phase9_credit_enforcement_ledger_and_exempt_delivery`).
- [ ] Size `DATABASE_POOL_MAX` appropriately (`RECEIVER_DATABASE_POOL_MAX=10`, `WORKER_DATABASE_POOL_MAX=20` in `docker-compose.prod.yml`).
- [ ] Confirm automated Neon point-in-time recovery (PITR) / backups are enabled.

---

## 3. Redis & Background Queue Checklist

- [ ] Provision managed Redis with TLS and authentication: `REDIS_URL=rediss://default:<strong-password>@<host>:6379` (`parseEnv` enforces `rediss://` + password for non-loopback hosts when `NODE_ENV=production`).
- [ ] Configure Redis `maxmemory-policy noeviction` and persistence (AOF) so BullMQ jobs, locks, and delivery receipts are never evicted under memory pressure.
- [ ] Confirm split process roles (`docker-compose.prod.yml`):
  - `receiver` (`PROCESS_ROLE=receiver`, `PORT=3000`, `TELEGRAM_MODE=webhook`, `HELEKET_RECONCILIATION_ENABLED=false`) — **deploy 1 replica** while `AdminAuthService` sessions remain in memory (or use sticky routing).
  - `worker` (`PROCESS_ROLE=worker`, `PORT=3001`, `HELEKET_RECONCILIATION_ENABLED=true`) — runs BullMQ pipeline workers, outbox dispatcher, delivery recovery, alert monitor, and Heleket pending-order reconciliation.

---

## 4. Telegram Bot & Public HTTPS Webhook Checklist

- [ ] Set production `BOT_TOKEN` in secret manager (never commit to Git; `parseEnv` rejects placeholders in production).
- [ ] Set `NODE_ENV=production`, `TELEGRAM_MODE=webhook`, `WEBHOOK_DOMAIN=https://<your-production-domain>`, `WEBHOOK_PATH=/telegram/webhook`, and a random 32+ character `WEBHOOK_SECRET` (`[A-Za-z0-9_-]`).
- [ ] Terminate TLS at reverse proxy (Caddy / Nginx / Cloudflare) forwarding:
  - `POST https://<your-production-domain>/telegram/webhook` -> `127.0.0.1:3000/telegram/webhook`
  - `POST https://<your-production-domain>/payments/heleket/webhook` -> `127.0.0.1:3000/payments/heleket/webhook`
- [ ] Ensure reverse proxy preserves client origin IP (`X-Forwarded-For`) accurately and strips client-spoofed `X-Forwarded-For` headers at the edge.
- [ ] Register webhook using `npx tsx scripts/manage-webhook.ts set` (never run polling and webhook simultaneously).
- [ ] Configure translation provider credentials (`TRANSLATION_PROVIDER=openai` + `OPENAI_API_KEY`, or `TRANSLATION_PROVIDER=gemini` + `GEMINI_API_KEY`).

---

## 5. Heleket Payment Gateway Checklist (Sole Payment Provider)

- [ ] Confirm business pricing environment defaults remain exact:
  - `LIFETIME_ACCESS_PRICE_USD=500`
  - `LIFETIME_ACCESS_CURRENCY=USD`
  - `LIFETIME_BONUS_CREDITS=2000`
  - `CREDITS_PER_DELIVERY=1`
  - `CREDITS_PER_USD=100`
- [ ] Configure Heleket production credentials in secret manager (from `Business -> Merchants -> Settings`):
  - `HELEKET_MERCHANT_ID=<merchant-uuid>`
  - `HELEKET_PAYMENT_API_KEY=<payments-api-key>` (**NOT** the Payout API key)
  - `HELEKET_API_BASE_URL=https://api.heleket.hk`
  - `HELEKET_WEBHOOK_PATH=/payments/heleket/webhook`
  - `HELEKET_WEBHOOK_CALLBACK_URL=https://<your-production-domain>/payments/heleket/webhook` (or rely on `WEBHOOK_DOMAIN + HELEKET_WEBHOOK_PATH`)
  - `HELEKET_ALLOWED_WEBHOOK_IPS=31.133.220.8`
  - `HELEKET_INVOICE_LIFETIME_SECONDS=3600` (within Heleket's documented `300..43200` range)
- [ ] Configure worker reconciliation cadence:
  - `HELEKET_RECONCILIATION_ENABLED=true` (on `worker` only; `false` on `receiver`)
  - `HELEKET_RECONCILIATION_INTERVAL_MS=60000`
  - `HELEKET_RECONCILIATION_BATCH_SIZE=20`
  - `HELEKET_RECONCILIATION_REQUEST_DELAY_MS=250`
- [ ] Verify unsigned/forged `POST /payments/heleket/webhook` requests return HTTP `403` and create zero database mutations.

---

## 6. Password-Protected Administration Security Checklist

- [ ] Generate a high-entropy random `ADMIN_PASSWORD` (recommended **24+ characters**; minimum enforced length is 12; placeholders rejected in production) and store exclusively in the host secret manager / `.env.production` (outside Git).
- [ ] Optionally set `ADMIN_TELEGRAM_USER_IDS=<comma-separated-owner-ids>` as an additional defense-in-depth allowlist alongside mandatory password verification.
- [ ] Confirm session & brute-force defaults:
  - `ADMIN_SESSION_TTL_SECONDS=1800` (30 minutes)
  - `ADMIN_INACTIVITY_TIMEOUT_SECONDS=600` (10 minutes)
  - `ADMIN_MAX_LOGIN_ATTEMPTS=5`
  - `ADMIN_LOCKOUT_SECONDS=900` (15 minutes)
  - `ADMIN_LOGIN_RATE_LIMIT_MAX=10`
  - `ADMIN_LOGIN_RATE_LIMIT_WINDOW_SECONDS=60`
- [ ] Verify `/admin` rejects wrong passwords, deletes the password message in private chat, denies group/supergroup attempts, and records sanitized entries in `admin_audit_logs` with zero secret leakage.
- [ ] Password rotation runbook: update `ADMIN_PASSWORD` in secret manager and restart `receiver` (immediately invalidates all existing in-memory admin sessions).

---

## 7. Monitoring, Alerting & Operational Recovery Checklist

- [ ] Configure operator alerts (`ALERT_WEBHOOK_URL` and/or `ALERT_TELEGRAM_CHAT_ID`) for translation failures, failed job backlog, and delivery failure rate spikes.
- [ ] Monitor `/healthz` and `/readyz` on both `receiver:3000` and `worker:3001` (already wired into `docker-compose.prod.yml` healthchecks).
- [ ] Operational runbook for `UNCERTAIN` deliveries:
  - Query deliveries with `status = 'UNCERTAIN'` and verify in the destination Telegram channel whether the message landed.
  - If sent: invoke `DeliveryRecoveryService.reconcileUncertainAsDelivered` (captures the `HELD` credit reservation once and marks `DELIVERED`).
  - If unsent and should retry: invoke `DeliveryRecoveryService.reconcileUncertainForRetry` (re-queues while preserving the `HELD` reservation).
  - If unsent and abandoned: invoke `DeliveryRecoveryService.reconcileUncertainAsFailed` (releases the `HELD` credit reservation back to available balance and marks `FAILED`).
- [ ] Operational runbook for flagged Heleket payments (`requiresReview = true`): inspect via `/admin` -> **Payment Lookup** (`review` filter) for final underpayments (`wrong_amount`), overpayments (`paid_over`), AML locks (`locked`), or disputes/refunds.

---

## 8. Non-Destructive Pre-Launch Smoke Verification (Operator Actions)

Run these checks on the provisioned production host **before** announcing public access:

1. **Preflight Check:** Execute `npx tsx scripts/preflight-check.ts` and confirm every critical check returns `"ok": true`:
   - `env_validation`
   - `translation_api_key`
   - `heleket_payment_gateway`
   - `admin_password_security`
   - `database_neon` (`14 applied migrations, 0 unfinished`)
   - `redis_connection` (`tls=true`, `evictionPolicy=noeviction`)
   - `telegram_bot_api`
2. **Heleket Read-Only Auth Check:** Verify merchant credentials via read-only `POST /v1/payment/services` (moves zero funds).
3. **Heleket Test Webhook Check:** Trigger `POST /v1/test-webhook/payment` against the public HTTPS webhook URL to verify reverse proxy TLS, `X-Forwarded-For` (`31.133.220.8`), and MD5 signature validation end-to-end.
4. **Access Control Smoke Check (Non-Paying Test Account):** Send `/start`, `/source`, `/destinations`, and `/credits` from a non-paying Telegram account and confirm the `$500` payment activation screen appears and zero restricted actions execute.
5. **Admin Smoke Check:** Log into `/admin` with `ADMIN_PASSWORD` in private chat, verify message deletion and user lookup, then run `/admin_logout`.
6. **Optional Live Minimum-Value Purchase (Requires Explicit Owner Approval):** Execute one minimum **$10 (1,000 credits)** purchase on a `LIFETIME_ACTIVE` owner account and confirm invoice -> payment -> webhook verification -> exact `+1,000` credit settlement -> `/payments` & `/credit_history` display.

---

## 9. Master Automated Verification Evidence (Executed 2026-11-27)

| Verification Gate                                                             | Scope                                                                                     | Result                                |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------- |
| `npm run format:check`                                                        | Prettier across full repository                                                           | **PASS**                              |
| `npm run prisma:validate`                                                     | Prisma 7 schema & 14 migrations                                                           | **PASS**                              |
| `npm run typecheck`                                                           | TypeScript strict mode (`tsc --noEmit`)                                                   | **PASS (0 errors)**                   |
| `npm run build`                                                               | Production build (`dist/`)                                                                | **PASS**                              |
| `npm run lint`                                                                | ESLint (`strictTypeChecked`)                                                              | **PASS (0 errors, 0 warnings)**       |
| `npm run test:unit`                                                           | All 27 unit, UX, billing, Heleket, access-control, and admin security test files          | **PASS (27/27 files, 170/170 tests)** |
| `tests/billing/credit-wallet-and-billing.integration.test.ts`                 | Live Neon: 6 credit packs, 1-credit fan-out/albums, FEFO priority, zero-overdraw          | **PASS (3/3 tests)**                  |
| `tests/acceptance/phase7-monetization-and-security-audit.integration.test.ts` | Live Neon: multi-user A/B/C, media billing, restart durability, 7 recovery scenarios      | **PASS (2/2 tests)**                  |
| `tests/billing/heleket-phase5-payments.integration.test.ts`                   | Live Neon: Heleket lifetime + 6 packs, security rejections, reconciliation, admin filters | **PASS (3/3 tests)**                  |
| `tests/admin/admin-management.integration.test.ts`                            | Live Neon: admin user lookup, exemptions, credits, pricing, packages, suspensions, audits | **PASS (3/3 tests)**                  |
| `tests/security/phase8-mandatory-payment-access.integration.test.ts`          | Live Neon: mandatory `$500` access, backend gates, priority order, exemption removal      | **PASS (1/1 test)**                   |
| `tests/billing/phase9-credit-enforcement.integration.test.ts`                 | Live Neon: zero-credit block, all-or-nothing batch, retries, `UNCERTAIN`, concurrency     | **PASS (5/5 tests)**                  |
| `tests/acceptance/phase10-final-access-and-credit-audit.integration.test.ts`  | Live Neon: Sections 1–9 + regression tests for all 4 Phase 10 audit findings              | **PASS (3/3 tests)**                  |
