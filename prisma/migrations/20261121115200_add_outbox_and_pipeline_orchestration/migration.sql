-- CreateEnum
CREATE TYPE "OutboxQueue" AS ENUM ('INCOMING_POSTS', 'USER_DISTRIBUTION', 'TRANSLATIONS', 'DELIVERIES');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'DISPATCHING', 'DISPATCHED', 'DEAD_LETTER');

-- AlterEnum
ALTER TYPE "DeliveryStatus" ADD VALUE 'UNCERTAIN';

-- AlterTable
ALTER TABLE "deliveries" ADD COLUMN     "attempt_token" TEXT,
ADD COLUMN     "claimed_at" TIMESTAMP(3),
ADD COLUMN     "external_send_completed_at" TIMESTAMP(3),
ADD COLUMN     "external_send_started_at" TIMESTAMP(3),
ADD COLUMN     "idempotency_key" TEXT,
ADD COLUMN     "reconciliation_note" TEXT;

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" TEXT NOT NULL,
    "queue" "OutboxQueue" NOT NULL,
    "job_name" TEXT NOT NULL,
    "job_id" TEXT NOT NULL,
    "dedupe_key" TEXT NOT NULL,
    "aggregate_type" TEXT NOT NULL,
    "aggregate_id" TEXT NOT NULL,
    "user_id" TEXT,
    "payload_json" JSONB NOT NULL,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 10,
    "next_attempt_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "locked_at" TIMESTAMP(3),
    "locked_by" TEXT,
    "dispatched_at" TIMESTAMP(3),
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dead_letter_jobs" (
    "id" TEXT NOT NULL,
    "queue" "OutboxQueue" NOT NULL,
    "job_name" TEXT NOT NULL,
    "job_id" TEXT NOT NULL,
    "user_id" TEXT,
    "aggregate_type" TEXT,
    "aggregate_id" TEXT,
    "payload_json" JSONB NOT NULL,
    "error_message" TEXT NOT NULL,
    "error_code" TEXT,
    "attempts_made" INTEGER NOT NULL,
    "max_attempts" INTEGER NOT NULL,
    "failed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMP(3),
    "resolution_note" TEXT,

    CONSTRAINT "dead_letter_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "outbox_events_dedupe_key_key" ON "outbox_events"("dedupe_key");

-- CreateIndex
CREATE INDEX "outbox_events_status_next_attempt_at_idx" ON "outbox_events"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "outbox_events_status_locked_at_idx" ON "outbox_events"("status", "locked_at");

-- CreateIndex
CREATE INDEX "outbox_events_aggregate_type_aggregate_id_idx" ON "outbox_events"("aggregate_type", "aggregate_id");

-- CreateIndex
CREATE INDEX "outbox_events_user_id_idx" ON "outbox_events"("user_id");

-- CreateIndex
CREATE INDEX "dead_letter_jobs_failed_at_idx" ON "dead_letter_jobs"("failed_at" DESC);

-- CreateIndex
CREATE INDEX "dead_letter_jobs_queue_resolved_at_idx" ON "dead_letter_jobs"("queue", "resolved_at");

-- CreateIndex
CREATE INDEX "dead_letter_jobs_user_id_idx" ON "dead_letter_jobs"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "dead_letter_jobs_queue_job_id_key" ON "dead_letter_jobs"("queue", "job_id");

-- CreateIndex
CREATE UNIQUE INDEX "deliveries_idempotency_key_key" ON "deliveries"("idempotency_key");

-- CreateIndex
CREATE INDEX "deliveries_status_claimed_at_idx" ON "deliveries"("status", "claimed_at");

-- CreateIndex
CREATE INDEX "deliveries_translation_id_status_idx" ON "deliveries"("translation_id", "status");

-- AddForeignKey
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dead_letter_jobs" ADD CONSTRAINT "dead_letter_jobs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
