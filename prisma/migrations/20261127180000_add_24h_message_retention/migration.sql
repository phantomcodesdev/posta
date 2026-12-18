-- Automatic 24-Hour Message Content Data Retention
-- Adds retention purge tracking, indexed retention queries, and protects essential delivery history
-- and message sync mappings from accidental cascade deletion via IncomingMessage.

-- 1. Track permanent content deletion on incoming_messages while keeping lightweight metadata
ALTER TABLE "incoming_messages"
  ADD COLUMN IF NOT EXISTS "content_purged_at" TIMESTAMP(3);

-- 2. Indexed retention queries for controlled batch cleanup without full-table scans
CREATE INDEX IF NOT EXISTS "incoming_messages_content_purged_at_received_at_idx"
  ON "incoming_messages"("content_purged_at", "received_at");

CREATE INDEX IF NOT EXISTS "translations_created_at_idx"
  ON "translations"("created_at");

CREATE INDEX IF NOT EXISTS "outbox_events_created_at_idx"
  ON "outbox_events"("created_at");

CREATE INDEX IF NOT EXISTS "incoming_media_groups_created_at_idx"
  ON "incoming_media_groups"("created_at");

-- 3. Harden IncomingMessage child FKs from ON DELETE CASCADE to ON DELETE NO ACTION
-- Prevents accidental cascade deletion of essential Delivery history, DeliveryMediaItem,
-- MessageSyncMapping, or DeliveryEditSync rows if an IncomingMessage delete is attempted,
-- while still allowing User-level cascading deletes in PostgreSQL statement-end checks.
ALTER TABLE "deliveries"
  DROP CONSTRAINT IF EXISTS "deliveries_incoming_message_id_user_id_fkey";
ALTER TABLE "deliveries"
  ADD CONSTRAINT "deliveries_incoming_message_id_user_id_fkey"
  FOREIGN KEY ("incoming_message_id", "user_id")
  REFERENCES "incoming_messages"("id", "user_id")
  ON DELETE NO ACTION ON UPDATE CASCADE;

ALTER TABLE "delivery_media_items"
  DROP CONSTRAINT IF EXISTS "delivery_media_items_incoming_message_id_user_id_fkey";
ALTER TABLE "delivery_media_items"
  ADD CONSTRAINT "delivery_media_items_incoming_message_id_user_id_fkey"
  FOREIGN KEY ("incoming_message_id", "user_id")
  REFERENCES "incoming_messages"("id", "user_id")
  ON DELETE NO ACTION ON UPDATE CASCADE;

ALTER TABLE "message_sync_mappings"
  DROP CONSTRAINT IF EXISTS "message_sync_mappings_incoming_message_id_user_id_fkey";
ALTER TABLE "message_sync_mappings"
  ADD CONSTRAINT "message_sync_mappings_incoming_message_id_user_id_fkey"
  FOREIGN KEY ("incoming_message_id", "user_id")
  REFERENCES "incoming_messages"("id", "user_id")
  ON DELETE NO ACTION ON UPDATE CASCADE;

ALTER TABLE "delivery_edit_syncs"
  DROP CONSTRAINT IF EXISTS "delivery_edit_syncs_incoming_message_id_user_id_fkey";
ALTER TABLE "delivery_edit_syncs"
  ADD CONSTRAINT "delivery_edit_syncs_incoming_message_id_user_id_fkey"
  FOREIGN KEY ("incoming_message_id", "user_id")
  REFERENCES "incoming_messages"("id", "user_id")
  ON DELETE NO ACTION ON UPDATE CASCADE;
