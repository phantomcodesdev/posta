-- CreateEnum
CREATE TYPE "AccountAccessState" AS ENUM ('PAYMENT_REQUIRED', 'LIFETIME_ACTIVE', 'EXEMPT', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "PaymentProvider" AS ENUM ('HELEKET');

-- CreateEnum
CREATE TYPE "PaymentOrderKind" AS ENUM ('LIFETIME_ACCESS', 'CREDIT_PACK');

-- CreateEnum
CREATE TYPE "PaymentOrderStatus" AS ENUM ('PENDING', 'AWAITING_PAYMENT', 'VERIFYING', 'PAID', 'FAILED', 'EXPIRED', 'CANCELLED', 'DISPUTED', 'REVERSED');

-- CreateEnum
CREATE TYPE "CreditTransactionType" AS ENUM ('LIFETIME_BONUS', 'PURCHASED_CREDITS', 'DELIVERY_DEBIT', 'ADMIN_ADJUSTMENT', 'REFUND_REVERSAL_FLAG');

-- CreateTable
CREATE TABLE "user_entitlements" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "access_state" "AccountAccessState" NOT NULL DEFAULT 'PAYMENT_REQUIRED',
    "lifetime_active" BOOLEAN NOT NULL DEFAULT false,
    "lifetime_purchased_at" TIMESTAMP(3),
    "lifetime_payment_order_id" TEXT,
    "lifetime_payment_amount_cents" INTEGER,
    "lifetime_payment_currency" TEXT,
    "lifetime_payment_provider" "PaymentProvider",
    "lifetime_bonus_grant_tx_id" TEXT,
    "lifetime_bonus_credits_granted" INTEGER NOT NULL DEFAULT 0,
    "credit_balance" INTEGER NOT NULL DEFAULT 0,
    "complimentary_credit_balance" INTEGER NOT NULL DEFAULT 0,
    "purchased_credit_balance" INTEGER NOT NULL DEFAULT 0,
    "is_exempt" BOOLEAN NOT NULL DEFAULT false,
    "exempt_granted_at" TIMESTAMP(3),
    "exempt_granted_by" TEXT,
    "exempt_reason" TEXT,
    "is_suspended" BOOLEAN NOT NULL DEFAULT false,
    "suspended_at" TIMESTAMP(3),
    "suspended_by" TEXT,
    "suspension_reason" TEXT,
    "flagged_for_review" BOOLEAN NOT NULL DEFAULT false,
    "review_reason" TEXT,
    "review_flagged_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_entitlements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_orders" (
    "id" TEXT NOT NULL,
    "order_number" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "kind" "PaymentOrderKind" NOT NULL,
    "provider" "PaymentProvider" NOT NULL DEFAULT 'HELEKET',
    "amount_cents" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "credits_to_grant" INTEGER NOT NULL DEFAULT 0,
    "status" "PaymentOrderStatus" NOT NULL DEFAULT 'PENDING',
    "provider_invoice_id" TEXT,
    "payment_url" TEXT,
    "provider_status" TEXT,
    "provider_paid_amount" TEXT,
    "provider_paid_currency" TEXT,
    "provider_tx_hash" TEXT,
    "verified_at" TIMESTAMP(3),
    "settled_at" TIMESTAMP(3),
    "disputed_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3),
    "failure_reason" TEXT,
    "metadata_json" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "credit_transactions" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "type" "CreditTransactionType" NOT NULL,
    "amount" INTEGER NOT NULL,
    "balance_after" INTEGER NOT NULL,
    "complimentary_balance_after" INTEGER NOT NULL,
    "purchased_balance_after" INTEGER NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "payment_order_id" TEXT,
    "delivery_id" TEXT,
    "description" TEXT NOT NULL,
    "metadata_json" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "credit_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_config" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "lifetime_price_cents" INTEGER NOT NULL DEFAULT 50000,
    "lifetime_currency" TEXT NOT NULL DEFAULT 'USD',
    "lifetime_bonus_credits" INTEGER NOT NULL DEFAULT 2000,
    "credits_per_delivery" INTEGER NOT NULL DEFAULT 1,
    "updated_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "billing_config_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "user_entitlements_user_id_key" ON "user_entitlements"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "user_entitlements_lifetime_payment_order_id_key" ON "user_entitlements"("lifetime_payment_order_id");

-- CreateIndex
CREATE UNIQUE INDEX "user_entitlements_lifetime_bonus_grant_tx_id_key" ON "user_entitlements"("lifetime_bonus_grant_tx_id");

-- CreateIndex
CREATE INDEX "user_entitlements_access_state_idx" ON "user_entitlements"("access_state");

-- CreateIndex
CREATE INDEX "user_entitlements_is_suspended_idx" ON "user_entitlements"("is_suspended");

-- CreateIndex
CREATE INDEX "user_entitlements_flagged_for_review_idx" ON "user_entitlements"("flagged_for_review");

-- CreateIndex
CREATE UNIQUE INDEX "payment_orders_order_number_key" ON "payment_orders"("order_number");

-- CreateIndex
CREATE UNIQUE INDEX "payment_orders_provider_invoice_id_key" ON "payment_orders"("provider_invoice_id");

-- CreateIndex
CREATE UNIQUE INDEX "payment_orders_id_user_id_key" ON "payment_orders"("id", "user_id");

-- CreateIndex
CREATE INDEX "payment_orders_user_id_created_at_idx" ON "payment_orders"("user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "payment_orders_user_id_kind_status_idx" ON "payment_orders"("user_id", "kind", "status");

-- CreateIndex
CREATE INDEX "payment_orders_status_created_at_idx" ON "payment_orders"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "credit_transactions_idempotency_key_key" ON "credit_transactions"("idempotency_key");

-- CreateIndex
CREATE INDEX "credit_transactions_user_id_created_at_idx" ON "credit_transactions"("user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "credit_transactions_user_id_type_idx" ON "credit_transactions"("user_id", "type");

-- CreateIndex
CREATE INDEX "credit_transactions_payment_order_id_idx" ON "credit_transactions"("payment_order_id");

-- CreateIndex
CREATE INDEX "credit_transactions_delivery_id_idx" ON "credit_transactions"("delivery_id");

-- AddForeignKey
ALTER TABLE "user_entitlements" ADD CONSTRAINT "user_entitlements_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_orders" ADD CONSTRAINT "payment_orders_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credit_transactions" ADD CONSTRAINT "credit_transactions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credit_transactions" ADD CONSTRAINT "credit_transactions_payment_order_id_user_id_fkey" FOREIGN KEY ("payment_order_id", "user_id") REFERENCES "payment_orders"("id", "user_id") ON DELETE NO ACTION ON UPDATE CASCADE;
