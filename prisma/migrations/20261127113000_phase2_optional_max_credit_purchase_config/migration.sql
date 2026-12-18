-- Phase 2: Custom Credit Purchase Amounts — Optional Admin-Configured Maximum
-- Adds nullable max_credit_purchase_cents (NULL = no maximum by default) to billing_config
-- and adds BILLING_CONFIG_UPDATED to AdminAuditAction for auditable limit changes.

ALTER TYPE "AdminAuditAction" ADD VALUE IF NOT EXISTS 'BILLING_CONFIG_UPDATED';

ALTER TABLE "billing_config"
  ADD COLUMN IF NOT EXISTS "max_credit_purchase_cents" INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'billing_config_max_ge_min_credit_purchase'
  ) THEN
    ALTER TABLE "billing_config"
      ADD CONSTRAINT "billing_config_max_ge_min_credit_purchase"
      CHECK (
        "max_credit_purchase_cents" IS NULL
        OR "max_credit_purchase_cents" >= "min_credit_purchase_cents"
      );
  END IF;
END $$;
