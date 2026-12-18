-- Phase 3: Credit Wallet, Distribution Billing, Fixed Credit Pricing, Admin Grants & Reservations

-- 1. Extend CreditTransactionType enum with explicit admin grant, revocation, and correction movements
ALTER TYPE "CreditTransactionType" ADD VALUE IF NOT EXISTS 'ADMIN_GRANT';
ALTER TYPE "CreditTransactionType" ADD VALUE IF NOT EXISTS 'ADMIN_REVOCATION';
ALTER TYPE "CreditTransactionType" ADD VALUE IF NOT EXISTS 'REVERSAL_CORRECTION';

-- 2. Create CreditCategory and CreditReservationStatus enums
CREATE TYPE "CreditCategory" AS ENUM (
  'LIFETIME_COMPLIMENTARY',
  'ADMIN_COMPLIMENTARY',
  'PURCHASED',
  'MIXED',
  'SYSTEM'
);

CREATE TYPE "CreditReservationStatus" AS ENUM (
  'HELD',
  'CAPTURED',
  'RELEASED'
);

-- 3. Extend user_entitlements with administrative complimentary balance, reservations, and zero-credit notification tracking
ALTER TABLE "user_entitlements"
  ADD COLUMN "admin_complimentary_credit_balance" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "reserved_credit_balance" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "zero_credit_notified_at" TIMESTAMP(3);

ALTER TABLE "user_entitlements"
  ADD CONSTRAINT "user_entitlements_non_negative_balances_chk"
  CHECK (
    "credit_balance" >= 0
    AND "complimentary_credit_balance" >= 0
    AND "admin_complimentary_credit_balance" >= 0
    AND "purchased_credit_balance" >= 0
    AND "reserved_credit_balance" >= 0
  );

-- 4. Create credit_packages table for database-managed fixed-rate packages
CREATE TABLE "credit_packages" (
  "id" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "credits" INTEGER NOT NULL,
  "price_cents" INTEGER NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'USD',
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "display_order" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "credit_packages_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "credit_packages_min_purchase_chk" CHECK ("credits" >= 1000 AND "price_cents" >= 1000)
);

CREATE UNIQUE INDEX "credit_packages_code_key" ON "credit_packages"("code");
CREATE INDEX "credit_packages_is_active_display_order_idx" ON "credit_packages"("is_active", "display_order");

-- Seed the 6 exact fixed-rate packages (USD 10 = 1,000 credits; USD 1 = 100 credits)
INSERT INTO "credit_packages" ("id", "code", "name", "credits", "price_cents", "currency", "is_active", "display_order", "created_at", "updated_at")
VALUES
  ('pkg_1000',   'pack_1000',   '1,000 Credits',   1000,   1000,   'USD', true, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('pkg_5000',   'pack_5000',   '5,000 Credits',   5000,   5000,   'USD', true, 2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('pkg_10000',  'pack_10000',  '10,000 Credits',  10000,  10000,  'USD', true, 3, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('pkg_20000',  'pack_20000',  '20,000 Credits',  20000,  20000,  'USD', true, 4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('pkg_50000',  'pack_50000',  '50,000 Credits',  50000,  50000,  'USD', true, 5, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('pkg_100000', 'pack_100000', '100,000 Credits', 100000, 100000, 'USD', true, 6, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;

-- 5. Link payment_orders to credit_packages (preserving immutable order amount/credits snapshots)
ALTER TABLE "payment_orders"
  ADD COLUMN "credit_package_id" TEXT;

CREATE INDEX "payment_orders_credit_package_id_idx" ON "payment_orders"("credit_package_id");

ALTER TABLE "payment_orders"
  ADD CONSTRAINT "payment_orders_credit_package_id_fkey"
  FOREIGN KEY ("credit_package_id") REFERENCES "credit_packages"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

-- 6. Create admin_credit_grants table (supports optional explicit expiration and FEFO spending)
CREATE TABLE "admin_credit_grants" (
  "id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "initial_credits" INTEGER NOT NULL,
  "remaining_credits" INTEGER NOT NULL,
  "granted_by" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "expires_at" TIMESTAMP(3),
  "expired_at" TIMESTAMP(3),
  "revoked_at" TIMESTAMP(3),
  "revoked_by" TEXT,
  "grant_transaction_id" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "admin_credit_grants_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "admin_credit_grants_credits_chk" CHECK ("initial_credits" > 0 AND "remaining_credits" >= 0 AND "remaining_credits" <= "initial_credits")
);

CREATE UNIQUE INDEX "admin_credit_grants_grant_transaction_id_key" ON "admin_credit_grants"("grant_transaction_id");
CREATE INDEX "admin_credit_grants_user_id_remaining_credits_expires_at_idx" ON "admin_credit_grants"("user_id", "remaining_credits", "expires_at");
CREATE INDEX "admin_credit_grants_expires_at_expired_at_idx" ON "admin_credit_grants"("expires_at", "expired_at");

ALTER TABLE "admin_credit_grants"
  ADD CONSTRAINT "admin_credit_grants_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- 7. Create credit_reservations table (concurrency guard preventing parallel workers from overdrawing)
CREATE TABLE "credit_reservations" (
  "id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "delivery_id" TEXT NOT NULL,
  "amount" INTEGER NOT NULL,
  "status" "CreditReservationStatus" NOT NULL DEFAULT 'HELD',
  "reason" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolved_at" TIMESTAMP(3),
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "credit_reservations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "credit_reservations_amount_chk" CHECK ("amount" > 0)
);

CREATE UNIQUE INDEX "credit_reservations_delivery_id_key" ON "credit_reservations"("delivery_id");
CREATE INDEX "credit_reservations_user_id_status_idx" ON "credit_reservations"("user_id", "status");

ALTER TABLE "credit_reservations"
  ADD CONSTRAINT "credit_reservations_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- 8. Extend credit_transactions with category, admin balance snapshot, expiration, and unique delivery-debit invariant
ALTER TABLE "credit_transactions"
  ADD COLUMN "category" "CreditCategory" NOT NULL DEFAULT 'SYSTEM',
  ADD COLUMN "admin_complimentary_balance_after" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "admin_credit_grant_id" TEXT,
  ADD COLUMN "expires_at" TIMESTAMP(3);

CREATE INDEX "credit_transactions_admin_credit_grant_id_idx" ON "credit_transactions"("admin_credit_grant_id");
CREATE UNIQUE INDEX "credit_transactions_delivery_debit_unique_idx"
  ON "credit_transactions"("delivery_id")
  WHERE "type" = 'DELIVERY_DEBIT' AND "delivery_id" IS NOT NULL;

-- Backfill category on any existing Phase 2 ledger rows
UPDATE "credit_transactions"
SET "category" = CASE
  WHEN "type" = 'LIFETIME_BONUS' THEN 'LIFETIME_COMPLIMENTARY'::"CreditCategory"
  WHEN "type" = 'PURCHASED_CREDITS' THEN 'PURCHASED'::"CreditCategory"
  WHEN "type" = 'DELIVERY_DEBIT' THEN 'MIXED'::"CreditCategory"
  ELSE 'SYSTEM'::"CreditCategory"
END
WHERE "category" = 'SYSTEM'::"CreditCategory";

-- 9. Extend billing_config with fixed exchange rate and minimum purchase settings
ALTER TABLE "billing_config"
  ADD COLUMN "credits_per_usd" INTEGER NOT NULL DEFAULT 100,
  ADD COLUMN "min_credit_purchase_credits" INTEGER NOT NULL DEFAULT 1000,
  ADD COLUMN "min_credit_purchase_cents" INTEGER NOT NULL DEFAULT 1000;

ALTER TABLE "billing_config"
  ADD CONSTRAINT "billing_config_rate_and_min_chk"
  CHECK (
    "credits_per_usd" > 0
    AND "min_credit_purchase_credits" >= 1000
    AND "min_credit_purchase_cents" >= 1000
  );
