-- Phase 4: Password-Protected Administration Audit Logging (no plaintext passwords ever stored)

CREATE TYPE "AdminAuditAction" AS ENUM (
  'LOGIN_SUCCESS',
  'LOGIN_FAILED',
  'LOGIN_LOCKED_OUT',
  'LOGOUT',
  'SESSION_EXPIRED',
  'EXEMPTION_ADDED',
  'EXEMPTION_REMOVED',
  'CREDITS_GRANTED',
  'CREDITS_REVOKED',
  'CREDIT_CORRECTION',
  'USER_SUSPENDED',
  'USER_RESTORED',
  'LIFETIME_PRICE_CHANGED',
  'CREDIT_PACKAGE_UPDATED',
  'PAYMENT_REVIEWED'
);

CREATE TABLE "admin_audit_logs" (
  "id" TEXT NOT NULL,
  "admin_telegram_user_id" TEXT NOT NULL,
  "action" "AdminAuditAction" NOT NULL,
  "target_user_id" TEXT,
  "target_telegram_user_id" TEXT,
  "previous_value_json" JSONB,
  "new_value_json" JSONB,
  "reason" TEXT,
  "metadata_json" JSONB,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "admin_audit_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "admin_audit_logs_created_at_idx" ON "admin_audit_logs"("created_at" DESC);
CREATE INDEX "admin_audit_logs_admin_telegram_user_id_created_at_idx" ON "admin_audit_logs"("admin_telegram_user_id", "created_at" DESC);
CREATE INDEX "admin_audit_logs_action_created_at_idx" ON "admin_audit_logs"("action", "created_at" DESC);
CREATE INDEX "admin_audit_logs_target_user_id_created_at_idx" ON "admin_audit_logs"("target_user_id", "created_at" DESC);

ALTER TABLE "admin_audit_logs"
  ADD CONSTRAINT "admin_audit_logs_target_user_id_fkey"
  FOREIGN KEY ("target_user_id") REFERENCES "users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
