-- AlterTable
ALTER TABLE "translations" ADD COLUMN     "error_code" TEXT,
ADD COLUMN     "same_language_bypass" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "source_incoming_message_id" TEXT;

-- CreateIndex
CREATE INDEX "translations_source_incoming_message_id_idx" ON "translations"("source_incoming_message_id");

-- AddForeignKey
ALTER TABLE "translations" ADD CONSTRAINT "translations_source_incoming_message_id_fkey" FOREIGN KEY ("source_incoming_message_id") REFERENCES "incoming_messages"("id") ON DELETE SET NULL ON UPDATE CASCADE;
