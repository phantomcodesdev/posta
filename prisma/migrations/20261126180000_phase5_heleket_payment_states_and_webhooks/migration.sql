-- Phase 5: Heleket payment states (UNDERPAID, OVERPAID, REVIEW_REQUIRED),
-- extended PaymentOrder tracking fields, and unique PaymentWebhookEvent table.

ALTER TYPE "PaymentOrderStatus" ADD VALUE IF NOT EXISTS 'UNDERPAID';
ALTER TYPE "PaymentOrderStatus" ADD VALUE IF NOT EXISTS 'OVERPAID';
ALTER TYPE "PaymentOrderStatus" ADD VALUE IF NOT EXISTS 'REVIEW_REQUIRED';

ALTER TABLE "payment_orders"
  ADD COLUMN IF NOT EXISTS "telegram_user_id" TEXT,
  ADD COLUMN IF NOT EXISTS "expected_network" TEXT,
  ADD COLUMN IF NOT EXISTS "provider_network" TEXT,
  ADD COLUMN IF NOT EXISTS "paid_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "requires_review" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "review_note" TEXT,
  ADD COLUMN IF NOT EXISTS "last_webhook_event_ref" TEXT,
  ADD COLUMN IF NOT EXISTS "last_reconciled_at" TIMESTAMP(3);

-- Backfill telegram_user_id and paid_at for any pre-existing orders safely
UPDATE "payment_orders" po
SET "telegram_user_id" = u."telegram_user_id"
FROM "users" u
WHERE po."user_id" = u."id"
  AND po."telegram_user_id" IS NULL;

UPDATE "payment_orders"
SET "paid_at" = COALESCE("settled_at", "verified_at")
WHERE "status" = 'PAID'
  AND "paid_at" IS NULL
  AND ("settled_at" IS NOT NULL OR "verified_at" IS NOT NULL);

CREATE INDEX IF NOT EXISTS "payment_orders_telegram_user_id_created_at_idx"
  ON "payment_orders"("telegram_user_id", "created_at" DESC);

CREATE INDEX IF NOT EXISTS "payment_orders_status_last_reconciled_at_idx"
  ON "payment_orders"("status", "last_reconciled_at");

CREATE INDEX IF NOT EXISTS "payment_orders_requires_review_created_at_idx"
  ON "payment_orders"("requires_review", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "payment_webhook_events" (
  "id" TEXT NOT NULL,
  "provider" "PaymentProvider" NOT NULL DEFAULT 'HELEKET',
  "event_key" TEXT NOT NULL,
  "payment_order_id" TEXT,
  "provider_invoice_id" TEXT NOT NULL,
  "order_number" TEXT NOT NULL,
  "provider_status" TEXT NOT NULL,
  "provider_tx_hash" TEXT,
  "provider_network" TEXT,
  "amount" TEXT NOT NULL,
  "currency" TEXT NOT NULL,
  "payment_amount" TEXT,
  "payment_amount_usd" TEXT,
  "is_final" BOOLEAN NOT NULL DEFAULT false,
  "outcome" TEXT NOT NULL,
  "payload_json" JSONB,
  "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "payment_webhook_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "payment_webhook_events_event_key_key"
  ON "payment_webhook_events"("event_key");

CREATE INDEX IF NOT EXISTS "payment_webhook_events_payment_order_id_received_at_idx"
  ON "payment_webhook_events"("payment_order_id", "received_at" DESC);

CREATE INDEX IF NOT EXISTS "payment_webhook_events_provider_invoice_id_idx"
  ON "payment_webhook_events"("provider_invoice_id");

CREATE INDEX IF NOT EXISTS "payment_webhook_events_order_number_idx"
  ON "payment_webhook_events"("order_number");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'payment_webhook_events_payment_order_id_fkey'
  ) THEN
    ALTER TABLE "payment_webhook_events"
      ADD CONSTRAINT "payment_webhook_events_payment_order_id_fkey"
      FOREIGN KEY ("payment_order_id") REFERENCES "payment_orders"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
