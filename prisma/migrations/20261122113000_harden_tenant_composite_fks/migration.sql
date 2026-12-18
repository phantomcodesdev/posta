-- Phase 18: Harden multi-tenant database isolation with composite (delivery_id, user_id) foreign keys.
-- Guarantees at the PostgreSQL schema level that DeliveryAttempt, DeliveryMediaItem, and
-- MessageSyncMapping rows can never reference a Delivery belonging to a different user.

CREATE UNIQUE INDEX IF NOT EXISTS "deliveries_id_user_id_key" ON "deliveries"("id", "user_id");

ALTER TABLE "delivery_attempts" DROP CONSTRAINT IF EXISTS "delivery_attempts_delivery_id_fkey";
ALTER TABLE "delivery_attempts"
  ADD CONSTRAINT "delivery_attempts_delivery_id_user_id_fkey"
  FOREIGN KEY ("delivery_id", "user_id") REFERENCES "deliveries"("id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "delivery_media_items" DROP CONSTRAINT IF EXISTS "delivery_media_items_delivery_id_fkey";
ALTER TABLE "delivery_media_items"
  ADD CONSTRAINT "delivery_media_items_delivery_id_user_id_fkey"
  FOREIGN KEY ("delivery_id", "user_id") REFERENCES "deliveries"("id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "message_sync_mappings" DROP CONSTRAINT IF EXISTS "message_sync_mappings_delivery_id_fkey";
ALTER TABLE "message_sync_mappings"
  ADD CONSTRAINT "message_sync_mappings_delivery_id_user_id_fkey"
  FOREIGN KEY ("delivery_id", "user_id") REFERENCES "deliveries"("id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;
