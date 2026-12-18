-- CreateEnum
CREATE TYPE "UserStatus" AS ENUM ('ACTIVE', 'SUSPENDED', 'DEACTIVATED');

-- CreateEnum
CREATE TYPE "SourceStatus" AS ENUM ('ACTIVE', 'INACTIVE', 'PERMISSION_ERROR', 'REMOVED');

-- CreateEnum
CREATE TYPE "DestinationStatus" AS ENUM ('ACTIVE', 'PAUSED', 'PERMISSION_ERROR', 'REMOVED');

-- CreateEnum
CREATE TYPE "IncomingMessageType" AS ENUM ('TEXT', 'PHOTO', 'VIDEO', 'DOCUMENT', 'AUDIO', 'ANIMATION', 'VOICE', 'OTHER');

-- CreateEnum
CREATE TYPE "IncomingMessageStatus" AS ENUM ('RECEIVED', 'QUEUED', 'PROCESSING', 'PROCESSED', 'SKIPPED', 'FAILED');

-- CreateEnum
CREATE TYPE "TranslationStatus" AS ENUM ('PENDING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "DeliveryStatus" AS ENUM ('PENDING', 'QUEUED', 'DELIVERING', 'DELIVERED', 'RETRYING', 'FAILED', 'SKIPPED');

-- CreateTable
CREATE TABLE "users" (
    "id" TEXT NOT NULL,
    "telegram_user_id" TEXT NOT NULL,
    "username" TEXT,
    "first_name" TEXT,
    "status" "UserStatus" NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_settings" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "default_source_language" TEXT,
    "translation_tone" TEXT NOT NULL DEFAULT 'default',
    "translation_instructions" TEXT,
    "preserve_formatting" BOOLEAN NOT NULL DEFAULT true,
    "notify_on_delivery_failure" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sources" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "active_owner_user_id" TEXT,
    "telegram_channel_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "username" TEXT,
    "status" "SourceStatus" NOT NULL DEFAULT 'ACTIVE',
    "verified_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sources_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "destinations" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "telegram_channel_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "username" TEXT,
    "target_language" TEXT NOT NULL,
    "status" "DestinationStatus" NOT NULL DEFAULT 'ACTIVE',
    "bot_can_post" BOOLEAN NOT NULL DEFAULT false,
    "last_verified_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "destinations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "incoming_messages" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "source_id" TEXT NOT NULL,
    "telegram_channel_id" TEXT NOT NULL,
    "telegram_message_id" TEXT NOT NULL,
    "telegram_update_id" TEXT,
    "media_group_id" TEXT,
    "message_type" "IncomingMessageType" NOT NULL,
    "text_content" TEXT,
    "caption_content" TEXT,
    "content_fingerprint" TEXT,
    "payload_json" JSONB,
    "status" "IncomingMessageStatus" NOT NULL DEFAULT 'RECEIVED',
    "source_published_at" TIMESTAMP(3),
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "incoming_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "translations" (
    "id" TEXT NOT NULL,
    "content_fingerprint" TEXT NOT NULL,
    "config_fingerprint" TEXT NOT NULL DEFAULT 'default',
    "source_language" TEXT,
    "target_language" TEXT NOT NULL,
    "translated_content" TEXT,
    "provider" TEXT NOT NULL,
    "status" "TranslationStatus" NOT NULL DEFAULT 'PENDING',
    "error_message" TEXT,
    "duration_ms" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "translations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "deliveries" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "incoming_message_id" TEXT NOT NULL,
    "destination_id" TEXT NOT NULL,
    "translation_id" TEXT,
    "telegram_destination_message_id" TEXT,
    "status" "DeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "queue_wait_ms" INTEGER,
    "translation_duration_ms" INTEGER,
    "delivery_duration_ms" INTEGER,
    "total_latency_ms" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "delivered_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_telegram_user_id_key" ON "users"("telegram_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "user_settings_user_id_key" ON "user_settings"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "sources_active_owner_user_id_key" ON "sources"("active_owner_user_id");

-- CreateIndex
CREATE INDEX "sources_telegram_channel_id_status_idx" ON "sources"("telegram_channel_id", "status");

-- CreateIndex
CREATE INDEX "sources_user_id_status_idx" ON "sources"("user_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "sources_id_user_id_key" ON "sources"("id", "user_id");

-- CreateIndex
CREATE INDEX "destinations_user_id_status_idx" ON "destinations"("user_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "destinations_user_id_telegram_channel_id_key" ON "destinations"("user_id", "telegram_channel_id");

-- CreateIndex
CREATE UNIQUE INDEX "destinations_id_user_id_key" ON "destinations"("id", "user_id");

-- CreateIndex
CREATE INDEX "incoming_messages_telegram_channel_id_telegram_message_id_idx" ON "incoming_messages"("telegram_channel_id", "telegram_message_id");

-- CreateIndex
CREATE INDEX "incoming_messages_status_received_at_idx" ON "incoming_messages"("status", "received_at");

-- CreateIndex
CREATE INDEX "incoming_messages_user_id_received_at_idx" ON "incoming_messages"("user_id", "received_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "incoming_messages_id_user_id_key" ON "incoming_messages"("id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "incoming_messages_source_id_telegram_channel_id_telegram_me_key" ON "incoming_messages"("source_id", "telegram_channel_id", "telegram_message_id");

-- CreateIndex
CREATE INDEX "translations_status_created_at_idx" ON "translations"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "translations_content_fingerprint_config_fingerprint_target__key" ON "translations"("content_fingerprint", "config_fingerprint", "target_language", "provider");

-- CreateIndex
CREATE INDEX "deliveries_status_created_at_idx" ON "deliveries"("status", "created_at");

-- CreateIndex
CREATE INDEX "deliveries_user_id_created_at_idx" ON "deliveries"("user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "deliveries_incoming_message_id_status_idx" ON "deliveries"("incoming_message_id", "status");

-- CreateIndex
CREATE INDEX "deliveries_destination_id_status_idx" ON "deliveries"("destination_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "deliveries_user_id_incoming_message_id_destination_id_key" ON "deliveries"("user_id", "incoming_message_id", "destination_id");

-- AddForeignKey
ALTER TABLE "user_settings" ADD CONSTRAINT "user_settings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sources" ADD CONSTRAINT "sources_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "destinations" ADD CONSTRAINT "destinations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "incoming_messages" ADD CONSTRAINT "incoming_messages_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "incoming_messages" ADD CONSTRAINT "incoming_messages_source_id_user_id_fkey" FOREIGN KEY ("source_id", "user_id") REFERENCES "sources"("id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_incoming_message_id_user_id_fkey" FOREIGN KEY ("incoming_message_id", "user_id") REFERENCES "incoming_messages"("id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_destination_id_user_id_fkey" FOREIGN KEY ("destination_id", "user_id") REFERENCES "destinations"("id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_translation_id_fkey" FOREIGN KEY ("translation_id") REFERENCES "translations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
