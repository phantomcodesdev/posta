-- Phase 14: Edited Posts and Message Synchronization

CREATE TYPE "EditSyncStatus" AS ENUM (
  'PENDING',
  'QUEUED',
  'SYNCING',
  'SYNCED',
  'UNCHANGED',
  'SKIPPED',
  'FALLBACK_APPLIED',
  'RETRYING',
  'FAILED',
  'UNCERTAIN'
);

ALTER TABLE "incoming_messages"
    ADD COLUMN "edit_fingerprint" TEXT,
    ADD COLUMN "edit_version" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "source_edited_at" TIMESTAMP(3);

CREATE TABLE "message_sync_mappings" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "source_id" TEXT NOT NULL,
    "incoming_message_id" TEXT NOT NULL,
    "delivery_id" TEXT NOT NULL,
    "destination_id" TEXT NOT NULL,
    "source_telegram_channel_id" TEXT NOT NULL,
    "source_telegram_message_id" TEXT NOT NULL,
    "source_media_group_id" TEXT,
    "destination_telegram_channel_id" TEXT NOT NULL,
    "destination_telegram_message_id" TEXT NOT NULL,
    "destination_overflow_message_ids" JSONB,
    "destination_media_group_id" TEXT,
    "original_message_type" "IncomingMessageType" NOT NULL,
    "last_synced_media_file_unique_id" TEXT,
    "last_synced_edit_fingerprint" TEXT,
    "last_synced_edit_version" INTEGER NOT NULL DEFAULT 0,
    "delivered_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_edited_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "message_sync_mappings_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "delivery_edit_syncs" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "incoming_message_id" TEXT NOT NULL,
    "delivery_id" TEXT,
    "mapping_id" TEXT,
    "destination_id" TEXT NOT NULL,
    "translation_id" TEXT,
    "edit_fingerprint" TEXT NOT NULL,
    "edit_version" INTEGER NOT NULL,
    "source_edited_at" TIMESTAMP(3),
    "edit_operation" TEXT,
    "fallback_policy" TEXT NOT NULL DEFAULT 'record_only',
    "status" "EditSyncStatus" NOT NULL DEFAULT 'PENDING',
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "resulting_destination_message_id" TEXT,
    "last_error" TEXT,
    "error_code" TEXT,
    "synced_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "delivery_edit_syncs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "message_sync_mappings_user_id_incoming_message_id_destination_id_key" ON "message_sync_mappings"("user_id", "incoming_message_id", "destination_id");
CREATE INDEX "message_sync_mappings_user_id_source_telegram_channel_id_source_telegram_message_id_idx" ON "message_sync_mappings"("user_id", "source_telegram_channel_id", "source_telegram_message_id");
CREATE INDEX "message_sync_mappings_delivery_id_idx" ON "message_sync_mappings"("delivery_id");
CREATE INDEX "message_sync_mappings_destination_id_idx" ON "message_sync_mappings"("destination_id");

CREATE UNIQUE INDEX "delivery_edit_syncs_user_id_incoming_message_id_destination_id_edit_fingerprint_key" ON "delivery_edit_syncs"("user_id", "incoming_message_id", "destination_id", "edit_fingerprint");
CREATE INDEX "delivery_edit_syncs_user_id_incoming_message_id_idx" ON "delivery_edit_syncs"("user_id", "incoming_message_id");
CREATE INDEX "delivery_edit_syncs_translation_id_status_idx" ON "delivery_edit_syncs"("translation_id", "status");
CREATE INDEX "delivery_edit_syncs_status_created_at_idx" ON "delivery_edit_syncs"("status", "created_at");

ALTER TABLE "message_sync_mappings"
    ADD CONSTRAINT "message_sync_mappings_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "message_sync_mappings"
    ADD CONSTRAINT "message_sync_mappings_source_id_user_id_fkey"
    FOREIGN KEY ("source_id", "user_id") REFERENCES "sources"("id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "message_sync_mappings"
    ADD CONSTRAINT "message_sync_mappings_incoming_message_id_user_id_fkey"
    FOREIGN KEY ("incoming_message_id", "user_id") REFERENCES "incoming_messages"("id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "message_sync_mappings"
    ADD CONSTRAINT "message_sync_mappings_delivery_id_fkey"
    FOREIGN KEY ("delivery_id") REFERENCES "deliveries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "message_sync_mappings"
    ADD CONSTRAINT "message_sync_mappings_destination_id_user_id_fkey"
    FOREIGN KEY ("destination_id", "user_id") REFERENCES "destinations"("id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "delivery_edit_syncs"
    ADD CONSTRAINT "delivery_edit_syncs_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "delivery_edit_syncs"
    ADD CONSTRAINT "delivery_edit_syncs_incoming_message_id_user_id_fkey"
    FOREIGN KEY ("incoming_message_id", "user_id") REFERENCES "incoming_messages"("id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "delivery_edit_syncs"
    ADD CONSTRAINT "delivery_edit_syncs_delivery_id_fkey"
    FOREIGN KEY ("delivery_id") REFERENCES "deliveries"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "delivery_edit_syncs"
    ADD CONSTRAINT "delivery_edit_syncs_mapping_id_fkey"
    FOREIGN KEY ("mapping_id") REFERENCES "message_sync_mappings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "delivery_edit_syncs"
    ADD CONSTRAINT "delivery_edit_syncs_destination_id_user_id_fkey"
    FOREIGN KEY ("destination_id", "user_id") REFERENCES "destinations"("id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "delivery_edit_syncs"
    ADD CONSTRAINT "delivery_edit_syncs_translation_id_fkey"
    FOREIGN KEY ("translation_id") REFERENCES "translations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
