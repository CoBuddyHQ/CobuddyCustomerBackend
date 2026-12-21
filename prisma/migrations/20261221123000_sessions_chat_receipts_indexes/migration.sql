-- Additive, idempotent migration: session revocation, chat receipts/edit/unsend, and hot-query indexes

ALTER TABLE "customers"
  ADD COLUMN IF NOT EXISTS "tokenVersion" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "customer_refresh_tokens"
  ADD COLUMN IF NOT EXISTS "sid" TEXT,
  ADD COLUMN IF NOT EXISTS "revokedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "lastActiveAt" TIMESTAMP(3);

CREATE UNIQUE INDEX IF NOT EXISTS "customer_refresh_tokens_sid_key"
  ON "customer_refresh_tokens"("sid");
CREATE INDEX IF NOT EXISTS "customer_refresh_tokens_customerId_idx"
  ON "customer_refresh_tokens"("customerId");

ALTER TABLE "customer_conversations"
  ADD COLUMN IF NOT EXISTS "customerLastDeliveredAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "companionLastDeliveredAt" TIMESTAMP(3);

ALTER TABLE "customer_messages"
  ADD COLUMN IF NOT EXISTS "deliveredAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "readAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "editedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "isDeleted" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "deletedBy" TEXT;

CREATE INDEX IF NOT EXISTS "customer_bookings_companionId_status_date_idx"
  ON "customer_bookings"("companionId", "status", "date");
CREATE INDEX IF NOT EXISTS "customer_bookings_customerId_status_createdAt_idx"
  ON "customer_bookings"("customerId", "status", "createdAt");
CREATE INDEX IF NOT EXISTS "customer_sessions_customerId_status_idx"
  ON "customer_sessions"("customerId", "status");
CREATE INDEX IF NOT EXISTS "customer_sessions_companionId_status_idx"
  ON "customer_sessions"("companionId", "status");
CREATE INDEX IF NOT EXISTS "customer_transactions_customerId_createdAt_idx"
  ON "customer_transactions"("customerId", "createdAt");
CREATE INDEX IF NOT EXISTS "customer_notifications_customerId_isRead_createdAt_idx"
  ON "customer_notifications"("customerId", "isRead", "createdAt");
CREATE INDEX IF NOT EXISTS "customer_support_tickets_customerId_idx"
  ON "customer_support_tickets"("customerId");
CREATE INDEX IF NOT EXISTS "customer_support_messages_ticketId_createdAt_idx"
  ON "customer_support_messages"("ticketId", "createdAt");
CREATE INDEX IF NOT EXISTS "customer_reviews_companionId_isPublic_createdAt_idx"
  ON "customer_reviews"("companionId", "isPublic", "createdAt");
CREATE INDEX IF NOT EXISTS "customer_reviews_customerId_idx"
  ON "customer_reviews"("customerId");
CREATE INDEX IF NOT EXISTS "customer_reviews_companionSyncedAt_adminSyncedAt_idx"
  ON "customer_reviews"("companionSyncedAt", "adminSyncedAt");
