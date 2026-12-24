-- Additive migration: booking-only CoBuddy Credits buckets & refund method tracking.
-- Safe on existing databases; preserves all historical balances and transactions.
ALTER TABLE "customer_wallets"
  ADD COLUMN IF NOT EXISTS "paidCredits" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "promoCredits" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "testCredits" DOUBLE PRECISION NOT NULL DEFAULT 0;

ALTER TABLE "customer_transactions"
  ADD COLUMN IF NOT EXISTS "creditBucket" TEXT;

ALTER TABLE "customer_bookings"
  ADD COLUMN IF NOT EXISTS "creditPaidAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "creditPaidBucket" TEXT,
  ADD COLUMN IF NOT EXISTS "refundMethod" TEXT,
  ADD COLUMN IF NOT EXISTS "refundStatus" TEXT,
  ADD COLUMN IF NOT EXISTS "refundAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "refundId" TEXT,
  ADD COLUMN IF NOT EXISTS "refundConsentAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "customer_transactions_customerId_creditBucket_idx"
  ON "customer_transactions" ("customerId", "creditBucket");
