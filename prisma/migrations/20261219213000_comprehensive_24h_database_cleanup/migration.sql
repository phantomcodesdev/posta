-- Comprehensive 24-Hour Operational Database Cleanup & Retention System
-- 1. Ensures every operational message/delivery/processing table has a reliable immutable
--    UTC `created_at` timestamp and dedicated index for bounded batch deletion.
-- 2. Updates operational child foreign keys on `incoming_messages` and `deliveries` to
--    ON DELETE CASCADE so foreign keys never block 24-hour cleanup indefinitely.
--    (Zero financial, billing, credit, payment, user, source, destination, or audit tables
--    reference these operational tables via foreign key.)

-- 1. Add reliable creation timestamps to operational tables that previously used only
--    received_at / started_at / failed_at, backfilling existing rows accurately.
ALTER TABLE "incoming_messages"
  ADD COLUMN IF NOT EXISTS "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
UPDATE "incoming_messages"
  SET "created_at" = "received_at"
  WHERE "created_at" <> "received_at";

ALTER TABLE "delivery_attempts"
  ADD COLUMN IF NOT EXISTS "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
UPDATE "delivery_attempts"
  SET "created_at" = "started_at"
  WHERE "created_at" <> "started_at";

ALTER TABLE "dead_letter_jobs"
  ADD COLUMN IF NOT EXISTS "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
UPDATE "dead_letter_jobs"
  SET "created_at" = "failed_at"
  WHERE "created_at" <> "failed_at";

-- 2. Add dedicated timestamp indexes for fast, bounded batch cleanup scans
CREATE INDEX IF NOT EXISTS "incoming_messages_created_at_idx"
  ON "incoming_messages"("created_at");

CREATE INDEX IF NOT EXISTS "incoming_messages_received_at_idx"
  ON "incoming_messages"("received_at");

CREATE INDEX IF NOT EXISTS "deliveries_created_at_idx"
  ON "deliveries"("created_at");

CREATE INDEX IF NOT EXISTS "delivery_attempts_created_at_idx"
  ON "delivery_attempts"("created_at");

CREATE INDEX IF NOT EXISTS "delivery_media_items_created_at_idx"
  ON "delivery_media_items"("created_at");

CREATE INDEX IF NOT EXISTS "message_sync_mappings_created_at_idx"
  ON "message_sync_mappings"("created_at");

CREATE INDEX IF NOT EXISTS "delivery_edit_syncs_created_at_idx"
  ON "delivery_edit_syncs"("created_at");

CREATE INDEX IF NOT EXISTS "dead_letter_jobs_created_at_idx"
  ON "dead_letter_jobs"("created_at");

-- 3. Allow clean permanent deletion of expired operational incoming_messages and deliveries
--    without FK deadlocks (strictly scoped to operational child tables; never touches financial data).
ALTER TABLE "deliveries"
  DROP CONSTRAINT IF EXISTS "deliveries_incoming_message_id_user_id_fkey";
ALTER TABLE "deliveries"
  ADD CONSTRAINT "deliveries_incoming_message_id_user_id_fkey"
  FOREIGN KEY ("incoming_message_id", "user_id")
  REFERENCES "incoming_messages"("id", "user_id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "delivery_media_items"
  DROP CONSTRAINT IF EXISTS "delivery_media_items_incoming_message_id_user_id_fkey";
ALTER TABLE "delivery_media_items"
  ADD CONSTRAINT "delivery_media_items_incoming_message_id_user_id_fkey"
  FOREIGN KEY ("incoming_message_id", "user_id")
  REFERENCES "incoming_messages"("id", "user_id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "message_sync_mappings"
  DROP CONSTRAINT IF EXISTS "message_sync_mappings_incoming_message_id_user_id_fkey";
ALTER TABLE "message_sync_mappings"
  ADD CONSTRAINT "message_sync_mappings_incoming_message_id_user_id_fkey"
  FOREIGN KEY ("incoming_message_id", "user_id")
  REFERENCES "incoming_messages"("id", "user_id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "delivery_edit_syncs"
  DROP CONSTRAINT IF EXISTS "delivery_edit_syncs_incoming_message_id_user_id_fkey";
ALTER TABLE "delivery_edit_syncs"
  ADD CONSTRAINT "delivery_edit_syncs_incoming_message_id_user_id_fkey"
  FOREIGN KEY ("incoming_message_id", "user_id")
  REFERENCES "incoming_messages"("id", "user_id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "delivery_edit_syncs"
  DROP CONSTRAINT IF EXISTS "delivery_edit_syncs_delivery_id_fkey";
ALTER TABLE "delivery_edit_syncs"
  ADD CONSTRAINT "delivery_edit_syncs_delivery_id_fkey"
  FOREIGN KEY ("delivery_id")
  REFERENCES "deliveries"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
