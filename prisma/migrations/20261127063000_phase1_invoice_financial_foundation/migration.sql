-- Phase 1: Invoice Database and Financial Foundation
-- Extends existing PaymentOrder (unified invoice model), UserEntitlement, CreditTransaction,
-- AdminCreditGrant, and AdminAuditLog without duplicating payment or wallet tables.
-- Adds relational foreign keys, duplicate-allocation prevention, balance invariants,
-- immutable commercial terms on existing invoices, and paid-invoice non-reversion guards.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'InvoiceType') THEN
    CREATE TYPE "InvoiceType" AS ENUM ('CREDIT_PURCHASE', 'LIFETIME_PURCHASE');
  END IF;
END $$;

-- 1. Extend payment_orders (canonical invoice table)
ALTER TABLE "payment_orders"
  ADD COLUMN IF NOT EXISTS "invoice_type" "InvoiceType",
  ADD COLUMN IF NOT EXISTS "package_code_snapshot" TEXT,
  ADD COLUMN IF NOT EXISTS "package_name_snapshot" TEXT,
  ADD COLUMN IF NOT EXISTS "provider_payer_address" TEXT,
  ADD COLUMN IF NOT EXISTS "expired_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "failed_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "cancelled_at" TIMESTAMP(3);

-- Backfill invoice_type deterministically from existing kind column before setting NOT NULL
UPDATE "payment_orders"
SET "invoice_type" = CASE
  WHEN "kind" = 'LIFETIME_ACCESS' THEN 'LIFETIME_PURCHASE'::"InvoiceType"
  ELSE 'CREDIT_PURCHASE'::"InvoiceType"
END
WHERE "invoice_type" IS NULL;

ALTER TABLE "payment_orders"
  ALTER COLUMN "invoice_type" SET NOT NULL;

-- Backfill telegram_user_id and immutable credit package snapshots for any pre-existing orders
UPDATE "payment_orders" po
SET "telegram_user_id" = u."telegram_user_id"
FROM "users" u
WHERE po."user_id" = u."id"
  AND po."telegram_user_id" IS NULL;

UPDATE "payment_orders" po
SET
  "package_code_snapshot" = COALESCE(po."package_code_snapshot", cp."code"),
  "package_name_snapshot" = COALESCE(po."package_name_snapshot", cp."name")
FROM "credit_packages" cp
WHERE po."credit_package_id" = cp."id"
  AND (po."package_code_snapshot" IS NULL OR po."package_name_snapshot" IS NULL);

-- Backfill lifecycle timestamps safely for any pre-existing orders
UPDATE "payment_orders"
SET "paid_at" = COALESCE("paid_at", "settled_at", "verified_at", "updated_at")
WHERE "status" IN ('PAID', 'OVERPAID')
  AND "paid_at" IS NULL;

UPDATE "payment_orders"
SET "expired_at" = "updated_at"
WHERE "status" = 'EXPIRED'
  AND "expired_at" IS NULL;

UPDATE "payment_orders"
SET "failed_at" = "updated_at"
WHERE "status" = 'FAILED'
  AND "failed_at" IS NULL;

UPDATE "payment_orders"
SET "cancelled_at" = "updated_at"
WHERE "status" = 'CANCELLED'
  AND "cancelled_at" IS NULL;

-- 2. Extend admin_audit_logs with direct relational link to invoices
ALTER TABLE "admin_audit_logs"
  ADD COLUMN IF NOT EXISTS "payment_order_id" TEXT;

-- 3. Defensive hygiene before adding new relational foreign keys
UPDATE "user_entitlements" ue
SET "lifetime_payment_order_id" = NULL
WHERE ue."lifetime_payment_order_id" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "payment_orders" po WHERE po."id" = ue."lifetime_payment_order_id"
  );

UPDATE "user_entitlements" ue
SET "lifetime_bonus_grant_tx_id" = NULL
WHERE ue."lifetime_bonus_grant_tx_id" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "credit_transactions" ct WHERE ct."id" = ue."lifetime_bonus_grant_tx_id"
  );

UPDATE "credit_transactions" ct
SET "admin_credit_grant_id" = NULL
WHERE ct."admin_credit_grant_id" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "admin_credit_grants" g WHERE g."id" = ct."admin_credit_grant_id"
  );

-- 4. Establish missing relational foreign keys
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'user_entitlements_lifetime_payment_order_id_fkey'
  ) THEN
    ALTER TABLE "user_entitlements"
      ADD CONSTRAINT "user_entitlements_lifetime_payment_order_id_fkey"
      FOREIGN KEY ("lifetime_payment_order_id") REFERENCES "payment_orders"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'user_entitlements_lifetime_bonus_grant_tx_id_fkey'
  ) THEN
    ALTER TABLE "user_entitlements"
      ADD CONSTRAINT "user_entitlements_lifetime_bonus_grant_tx_id_fkey"
      FOREIGN KEY ("lifetime_bonus_grant_tx_id") REFERENCES "credit_transactions"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'credit_transactions_admin_credit_grant_id_fkey'
  ) THEN
    ALTER TABLE "credit_transactions"
      ADD CONSTRAINT "credit_transactions_admin_credit_grant_id_fkey"
      FOREIGN KEY ("admin_credit_grant_id") REFERENCES "admin_credit_grants"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'admin_audit_logs_payment_order_id_fkey'
  ) THEN
    ALTER TABLE "admin_audit_logs"
      ADD CONSTRAINT "admin_audit_logs_payment_order_id_fkey"
      FOREIGN KEY ("payment_order_id") REFERENCES "payment_orders"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- 5. Indexes and duplicate-allocation unique guard
CREATE INDEX IF NOT EXISTS "payment_orders_user_id_invoice_type_status_idx"
  ON "payment_orders"("user_id", "invoice_type", "status");

CREATE INDEX IF NOT EXISTS "payment_orders_status_expires_at_idx"
  ON "payment_orders"("status", "expires_at");

CREATE INDEX IF NOT EXISTS "payment_orders_provider_tx_hash_idx"
  ON "payment_orders"("provider_tx_hash");

CREATE INDEX IF NOT EXISTS "admin_audit_logs_payment_order_id_created_at_idx"
  ON "admin_audit_logs"("payment_order_id", "created_at" DESC);

-- Prevent duplicate credit purchase or lifetime bonus wallet allocations per invoice at the DB level
CREATE UNIQUE INDEX IF NOT EXISTS "credit_transactions_unique_invoice_grant_idx"
  ON "credit_transactions"("payment_order_id", "type")
  WHERE "payment_order_id" IS NOT NULL
    AND "type" IN ('PURCHASED_CREDITS', 'LIFETIME_BONUS');

-- 6. Financial consistency CHECK constraints
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'payment_orders_amount_cents_positive'
  ) THEN
    ALTER TABLE "payment_orders"
      ADD CONSTRAINT "payment_orders_amount_cents_positive"
      CHECK ("amount_cents" > 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'payment_orders_credits_to_grant_non_negative'
  ) THEN
    ALTER TABLE "payment_orders"
      ADD CONSTRAINT "payment_orders_credits_to_grant_non_negative"
      CHECK ("credits_to_grant" >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'payment_orders_kind_invoice_type_consistent'
  ) THEN
    ALTER TABLE "payment_orders"
      ADD CONSTRAINT "payment_orders_kind_invoice_type_consistent"
      CHECK (
        ("kind" = 'LIFETIME_ACCESS' AND "invoice_type" = 'LIFETIME_PURCHASE')
        OR ("kind" = 'CREDIT_PACK' AND "invoice_type" = 'CREDIT_PURCHASE')
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'payment_orders_paid_has_timestamp'
  ) THEN
    ALTER TABLE "payment_orders"
      ADD CONSTRAINT "payment_orders_paid_has_timestamp"
      CHECK (
        "status" NOT IN ('PAID', 'OVERPAID')
        OR "paid_at" IS NOT NULL
        OR "settled_at" IS NOT NULL
        OR "verified_at" IS NOT NULL
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'user_entitlements_balances_non_negative'
  ) THEN
    ALTER TABLE "user_entitlements"
      ADD CONSTRAINT "user_entitlements_balances_non_negative"
      CHECK (
        "credit_balance" >= 0
        AND "complimentary_credit_balance" >= 0
        AND "admin_complimentary_credit_balance" >= 0
        AND "purchased_credit_balance" >= 0
        AND "reserved_credit_balance" >= 0
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'user_entitlements_balance_sum_consistent'
  ) THEN
    ALTER TABLE "user_entitlements"
      ADD CONSTRAINT "user_entitlements_balance_sum_consistent"
      CHECK (
        "credit_balance" = "complimentary_credit_balance"
          + "admin_complimentary_credit_balance"
          + "purchased_credit_balance"
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'user_entitlements_reserved_le_balance'
  ) THEN
    ALTER TABLE "user_entitlements"
      ADD CONSTRAINT "user_entitlements_reserved_le_balance"
      CHECK ("reserved_credit_balance" <= "credit_balance");
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'credit_transactions_balances_non_negative'
  ) THEN
    ALTER TABLE "credit_transactions"
      ADD CONSTRAINT "credit_transactions_balances_non_negative"
      CHECK (
        "balance_after" >= 0
        AND "complimentary_balance_after" >= 0
        AND "admin_complimentary_balance_after" >= 0
        AND "purchased_balance_after" >= 0
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'credit_transactions_balance_sum_consistent'
  ) THEN
    ALTER TABLE "credit_transactions"
      ADD CONSTRAINT "credit_transactions_balance_sum_consistent"
      CHECK (
        "balance_after" = "complimentary_balance_after"
          + "admin_complimentary_balance_after"
          + "purchased_balance_after"
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'credit_reservations_amount_positive'
  ) THEN
    ALTER TABLE "credit_reservations"
      ADD CONSTRAINT "credit_reservations_amount_positive"
      CHECK ("amount" > 0);
  END IF;
END $$;

-- 7. Database-level trigger enforcing invoice state monotonicity & immutable agreed commercial terms
CREATE OR REPLACE FUNCTION enforce_payment_order_financial_invariants()
RETURNS TRIGGER AS $$
BEGIN
  -- Existing invoices MUST retain their original agreed owner, type, provider, amount, currency, and credits.
  IF NEW."user_id" IS DISTINCT FROM OLD."user_id"
    OR NEW."kind" IS DISTINCT FROM OLD."kind"
    OR NEW."invoice_type" IS DISTINCT FROM OLD."invoice_type"
    OR NEW."provider" IS DISTINCT FROM OLD."provider"
    OR NEW."amount_cents" IS DISTINCT FROM OLD."amount_cents"
    OR NEW."currency" IS DISTINCT FROM OLD."currency"
    OR NEW."credits_to_grant" IS DISTINCT FROM OLD."credits_to_grant"
  THEN
    RAISE EXCEPTION 'INVOICE_COMMERCIAL_TERMS_IMMUTABLE: Agreed amount, currency, credit quantity, type, provider, and owner cannot be changed after invoice creation (order_number=%)', OLD."order_number"
      USING ERRCODE = '23514';
  END IF;

  -- A paid invoice (PAID or OVERPAID) MUST NEVER revert to any unpaid status.
  IF OLD."status" IN ('PAID', 'OVERPAID') AND NEW."status" IS DISTINCT FROM OLD."status" THEN
    IF NEW."status" IN (
      'PENDING',
      'AWAITING_PAYMENT',
      'VERIFYING',
      'EXPIRED',
      'FAILED',
      'CANCELLED',
      'UNDERPAID'
    ) THEN
      RAISE EXCEPTION 'PAID_INVOICE_CANNOT_REVERT_TO_UNPAID: Paid invoice % cannot transition from % to %', OLD."order_number", OLD."status", NEW."status"
        USING ERRCODE = '23514';
    END IF;

    IF OLD."settled_at" IS NOT NULL AND NEW."status" IN ('PAID', 'OVERPAID') THEN
      RAISE EXCEPTION 'SETTLED_INVOICE_STATUS_IMMUTABLE: Settled invoice % cannot switch from % to %', OLD."order_number", OLD."status", NEW."status"
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- Terminal non-paid statuses (EXPIRED, FAILED, CANCELLED) cannot revert to open unpaid statuses.
  IF OLD."status" IN ('EXPIRED', 'FAILED', 'CANCELLED')
    AND NEW."status" IN ('PENDING', 'AWAITING_PAYMENT', 'VERIFYING', 'UNDERPAID')
  THEN
    RAISE EXCEPTION 'TERMINAL_INVOICE_CANNOT_REOPEN: Terminal invoice % cannot transition from % to %', OLD."order_number", OLD."status", NEW."status"
      USING ERRCODE = '23514';
  END IF;

  -- REVERSED is strictly final.
  IF OLD."status" = 'REVERSED' AND NEW."status" IS DISTINCT FROM OLD."status" THEN
    RAISE EXCEPTION 'REVERSED_INVOICE_FINAL: Reversed invoice % cannot transition to %', OLD."order_number", NEW."status"
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "trg_payment_orders_financial_invariants" ON "payment_orders";
CREATE TRIGGER "trg_payment_orders_financial_invariants"
  BEFORE UPDATE ON "payment_orders"
  FOR EACH ROW
  EXECUTE FUNCTION enforce_payment_order_financial_invariants();
