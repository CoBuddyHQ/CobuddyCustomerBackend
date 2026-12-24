-- Additive migration for authoritative session extension lifecycle
ALTER TABLE "customer_sessions"
  ADD COLUMN IF NOT EXISTS "endsAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS "customer_session_extensions" (
  "id" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "bookingId" TEXT NOT NULL,
  "customerId" TEXT NOT NULL,
  "companionId" TEXT NOT NULL,
  "extraMinutes" INTEGER NOT NULL,
  "hourlyRate" DOUBLE PRECISION NOT NULL,
  "priceAmount" DOUBLE PRECISION NOT NULL,
  "platformFee" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "taxAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "totalPayable" DOUBLE PRECISION NOT NULL,
  "companionEarning" DOUBLE PRECISION NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'INR',
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "currentEndTime" TIMESTAMP(3) NOT NULL,
  "proposedEndTime" TIMESTAMP(3) NOT NULL,
  "idempotencyKey" TEXT,
  "paymentMethod" TEXT,
  "orderId" TEXT,
  "paymentId" TEXT,
  "creditBucket" TEXT,
  "isTestMode" BOOLEAN NOT NULL DEFAULT true,
  "declineReason" TEXT,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "respondedAt" TIMESTAMP(3),
  "settledAt" TIMESTAMP(3),
  "companionSyncedAt" TIMESTAMP(3),
  "adminSyncedAt" TIMESTAMP(3),
  "version" INTEGER NOT NULL DEFAULT 1,
  "auditLog" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "customer_session_extensions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "customer_session_extensions_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "customer_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "customer_session_extensions_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "customer_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "customer_session_extensions_idempotencyKey_key" ON "customer_session_extensions"("idempotencyKey");
CREATE INDEX IF NOT EXISTS "customer_session_extensions_sessionId_status_idx" ON "customer_session_extensions"("sessionId", "status");
CREATE INDEX IF NOT EXISTS "customer_session_extensions_bookingId_status_idx" ON "customer_session_extensions"("bookingId", "status");
CREATE INDEX IF NOT EXISTS "customer_session_extensions_customerId_status_idx" ON "customer_session_extensions"("customerId", "status");
CREATE INDEX IF NOT EXISTS "customer_session_extensions_companionId_status_idx" ON "customer_session_extensions"("companionId", "status");
CREATE INDEX IF NOT EXISTS "customer_session_extensions_orderId_idx" ON "customer_session_extensions"("orderId");
