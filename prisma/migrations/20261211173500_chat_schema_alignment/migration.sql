-- Idempotent, zero-data-loss alignment for customer_conversations, customer_messages, and customer_blocks
ALTER TYPE "MessageSenderType" ADD VALUE IF NOT EXISTS 'staff';

ALTER TABLE "customer_blocks" DROP CONSTRAINT IF EXISTS "customer_blocks_blockedId_fkey";

DROP INDEX IF EXISTS "customer_messages_conversationId_idx";

ALTER TABLE "customer_conversations"
  ADD COLUMN IF NOT EXISTS "activityName" TEXT,
  ADD COLUMN IF NOT EXISTS "companionAvatar" TEXT,
  ADD COLUMN IF NOT EXISTS "companionLastReadAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "companionName" TEXT,
  ADD COLUMN IF NOT EXISTS "companionUnreadCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "customerAvatar" TEXT,
  ADD COLUMN IF NOT EXISTS "customerLastReadAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "customerName" TEXT,
  ADD COLUMN IF NOT EXISTS "customerUnreadCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "status" TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE "customer_messages"
  ADD COLUMN IF NOT EXISTS "attachmentType" TEXT,
  ADD COLUMN IF NOT EXISTS "clientMessageId" TEXT,
  ADD COLUMN IF NOT EXISTS "flagReason" TEXT,
  ADD COLUMN IF NOT EXISTS "flaggedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "isFlagged" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "senderName" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "customer_conversations_bookingId_key" ON "customer_conversations"("bookingId");
CREATE INDEX IF NOT EXISTS "customer_conversations_companionId_idx" ON "customer_conversations"("companionId");
CREATE INDEX IF NOT EXISTS "customer_conversations_bookingId_idx" ON "customer_conversations"("bookingId");
CREATE INDEX IF NOT EXISTS "customer_messages_conversationId_createdAt_idx" ON "customer_messages"("conversationId", "createdAt");
CREATE INDEX IF NOT EXISTS "customer_messages_clientMessageId_idx" ON "customer_messages"("clientMessageId");
CREATE INDEX IF NOT EXISTS "customer_messages_isFlagged_idx" ON "customer_messages"("isFlagged");
