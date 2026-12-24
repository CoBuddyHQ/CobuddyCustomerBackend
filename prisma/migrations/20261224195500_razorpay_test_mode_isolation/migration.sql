-- Additive, idempotent migration: Razorpay Test Mode isolation & payment metadata

ALTER TABLE "customer_bookings"
  ADD COLUMN IF NOT EXISTS "paymentMode" TEXT;

ALTER TABLE "customer_transactions"
  ADD COLUMN IF NOT EXISTS "isTestMode" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "customer_razorpay_orders"
  ADD COLUMN IF NOT EXISTS "isTestMode" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "paymentMethod" TEXT,
  ADD COLUMN IF NOT EXISTS "failureReason" TEXT,
  ADD COLUMN IF NOT EXISTS "refundId" TEXT;

CREATE INDEX IF NOT EXISTS "customer_razorpay_orders_bookingId_status_idx"
  ON "customer_razorpay_orders"("bookingId", "status");
CREATE INDEX IF NOT EXISTS "customer_transactions_referenceId_type_idx"
  ON "customer_transactions"("referenceId", "type");
