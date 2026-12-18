-- Phase 9: Enforce credit balance before every destination delivery
-- Adds ledger transaction types for reservation and reservation release,
-- records exempt status on Delivery rows, and tracks deduplicated credit alerts.

ALTER TYPE "CreditTransactionType" ADD VALUE IF NOT EXISTS 'CREDIT_RESERVATION';
ALTER TYPE "CreditTransactionType" ADD VALUE IF NOT EXISTS 'CREDIT_RESERVATION_RELEASE';

ALTER TABLE "deliveries"
  ADD COLUMN IF NOT EXISTS "exempt_at_delivery" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "user_entitlements"
  ADD COLUMN IF NOT EXISTS "last_credit_alert_key" TEXT,
  ADD COLUMN IF NOT EXISTS "last_credit_alert_at" TIMESTAMP(3);
