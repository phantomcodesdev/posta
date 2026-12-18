-- Phase 13: Extended Media Types (VIDEO_NOTE, STICKER) & Durable Album/Media-Group Tracking

ALTER TYPE "IncomingMessageType" ADD VALUE 'VIDEO_NOTE';
ALTER TYPE "IncomingMessageType" ADD VALUE 'STICKER';

CREATE TYPE "MediaGroupStatus" AS ENUM ('COLLECTING', 'PROCESSING', 'PROCESSED', 'SKIPPED', 'FAILED');

CREATE TABLE "incoming_media_groups" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "source_id" TEXT NOT NULL,
    "telegram_channel_id" TEXT NOT NULL,
    "telegram_media_group_id" TEXT NOT NULL,
    "status" "MediaGroupStatus" NOT NULL DEFAULT 'COLLECTING',
    "item_count" INTEGER NOT NULL DEFAULT 0,
    "first_received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_item_received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ready_at" TIMESTAMP(3) NOT NULL,
    "processed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "incoming_media_groups_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "incoming_messages"
    ADD COLUMN "incoming_media_group_id" TEXT;

ALTER TABLE "deliveries"
    ADD COLUMN "incoming_media_group_id" TEXT,
    ADD COLUMN "telegram_destination_message_ids" JSONB,
    ADD COLUMN "destination_media_group_id" TEXT;

CREATE TABLE "delivery_media_items" (
    "id" TEXT NOT NULL,
    "delivery_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "incoming_message_id" TEXT NOT NULL,
    "item_order" INTEGER NOT NULL,
    "media_kind" TEXT NOT NULL,
    "source_telegram_message_id" TEXT NOT NULL,
    "destination_telegram_message_id" TEXT,
    "destination_media_group_id" TEXT,
    "translation_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "delivery_media_items_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "incoming_media_groups_id_user_id_key" ON "incoming_media_groups"("id", "user_id");
CREATE UNIQUE INDEX "incoming_media_groups_source_id_telegram_channel_id_telegram_media_group_id_key" ON "incoming_media_groups"("source_id", "telegram_channel_id", "telegram_media_group_id");
CREATE INDEX "incoming_media_groups_status_ready_at_idx" ON "incoming_media_groups"("status", "ready_at");
CREATE INDEX "incoming_media_groups_user_id_created_at_idx" ON "incoming_media_groups"("user_id", "created_at" DESC);

CREATE INDEX "incoming_messages_incoming_media_group_id_idx" ON "incoming_messages"("incoming_media_group_id");

CREATE INDEX "deliveries_incoming_media_group_id_destination_id_idx" ON "deliveries"("incoming_media_group_id", "destination_id");

CREATE UNIQUE INDEX "delivery_media_items_delivery_id_incoming_message_id_key" ON "delivery_media_items"("delivery_id", "incoming_message_id");
CREATE INDEX "delivery_media_items_delivery_id_item_order_idx" ON "delivery_media_items"("delivery_id", "item_order");
CREATE INDEX "delivery_media_items_incoming_message_id_idx" ON "delivery_media_items"("incoming_message_id");
CREATE INDEX "delivery_media_items_translation_id_idx" ON "delivery_media_items"("translation_id");

ALTER TABLE "incoming_media_groups"
    ADD CONSTRAINT "incoming_media_groups_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "incoming_media_groups"
    ADD CONSTRAINT "incoming_media_groups_source_id_user_id_fkey"
    FOREIGN KEY ("source_id", "user_id") REFERENCES "sources"("id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "incoming_messages"
    ADD CONSTRAINT "incoming_messages_incoming_media_group_id_fkey"
    FOREIGN KEY ("incoming_media_group_id") REFERENCES "incoming_media_groups"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "deliveries"
    ADD CONSTRAINT "deliveries_incoming_media_group_id_fkey"
    FOREIGN KEY ("incoming_media_group_id") REFERENCES "incoming_media_groups"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "delivery_media_items"
    ADD CONSTRAINT "delivery_media_items_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "delivery_media_items"
    ADD CONSTRAINT "delivery_media_items_delivery_id_fkey"
    FOREIGN KEY ("delivery_id") REFERENCES "deliveries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "delivery_media_items"
    ADD CONSTRAINT "delivery_media_items_incoming_message_id_user_id_fkey"
    FOREIGN KEY ("incoming_message_id", "user_id") REFERENCES "incoming_messages"("id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "delivery_media_items"
    ADD CONSTRAINT "delivery_media_items_translation_id_fkey"
    FOREIGN KEY ("translation_id") REFERENCES "translations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
