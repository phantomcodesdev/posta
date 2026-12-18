-- Phase 17: Composite indexes for efficient per-user delivery history pagination,
-- failed-delivery filtering, and distribution statistics aggregation without full-table scans.

-- CreateIndex
CREATE INDEX "incoming_messages_user_id_status_idx" ON "incoming_messages"("user_id", "status");

-- CreateIndex
CREATE INDEX "deliveries_user_id_status_created_at_idx" ON "deliveries"("user_id", "status", "created_at" DESC);

-- CreateIndex
CREATE INDEX "deliveries_user_id_status_delivered_at_idx" ON "deliveries"("user_id", "status", "delivered_at" DESC);
