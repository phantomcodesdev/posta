-- Phase 15: Delivery Attempt Audit History for Failure Classification, Retry Tracking, and Recovery

CREATE TYPE "DeliveryAttemptStatus" AS ENUM (
  'STARTED',
  'SUCCEEDED',
  'RATE_LIMITED',
  'RETRYABLE_FAILED',
  'PERMANENT_FAILED',
  'AMBIGUOUS'
);

CREATE TABLE "delivery_attempts" (
  "id" TEXT NOT NULL,
  "delivery_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "destination_id" TEXT NOT NULL,
  "attempt_number" INTEGER NOT NULL,
  "job_id" TEXT,
  "attempt_token" TEXT,
  "status" "DeliveryAttemptStatus" NOT NULL DEFAULT 'STARTED',
  "error_category" TEXT,
  "error_code" TEXT,
  "error_message" TEXT,
  "retry_after_ms" INTEGER,
  "next_retry_at" TIMESTAMP(3),
  "telegram_message_id" TEXT,
  "duration_ms" INTEGER,
  "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completed_at" TIMESTAMP(3),

  CONSTRAINT "delivery_attempts_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "delivery_attempts_delivery_id_attempt_number_idx"
  ON "delivery_attempts"("delivery_id", "attempt_number");

CREATE INDEX "delivery_attempts_user_id_started_at_idx"
  ON "delivery_attempts"("user_id", "started_at" DESC);

CREATE INDEX "delivery_attempts_status_started_at_idx"
  ON "delivery_attempts"("status", "started_at");

ALTER TABLE "delivery_attempts"
  ADD CONSTRAINT "delivery_attempts_delivery_id_fkey"
  FOREIGN KEY ("delivery_id") REFERENCES "deliveries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "delivery_attempts"
  ADD CONSTRAINT "delivery_attempts_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "delivery_attempts"
  ADD CONSTRAINT "delivery_attempts_destination_id_user_id_fkey"
  FOREIGN KEY ("destination_id", "user_id") REFERENCES "destinations"("id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;
