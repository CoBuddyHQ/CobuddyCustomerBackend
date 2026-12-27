import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  constructor() {
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL ?? 'postgresql://cobuddy:cobuddy_secret@localhost:5432/cobuddy_customer',
      max: Number(process.env.DB_POOL_MAX) || 25,
      idleTimeoutMillis: Number(process.env.DB_IDLE_TIMEOUT_MS) || 30_000,
      connectionTimeoutMillis: Number(process.env.DB_CONNECT_TIMEOUT_MS) || 10_000,
    });
    const adapter = new PrismaPg(pool);
    super({ adapter } as any);
  }

  private async ensureAdditiveColumns(): Promise<void> {
    if (typeof (this as any).$executeRawUnsafe !== 'function') return;
    const statements = [
      'ALTER TABLE "customer_uploads" ADD COLUMN IF NOT EXISTS "size" INTEGER, ADD COLUMN IF NOT EXISTS "data" BYTEA;',
      'ALTER TABLE "customer_kyc" ADD COLUMN IF NOT EXISTS "digilockerMeta" JSONB;',
      'ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "tokenVersion" INTEGER NOT NULL DEFAULT 0;',
      'ALTER TABLE "customer_refresh_tokens" ADD COLUMN IF NOT EXISTS "sid" TEXT, ADD COLUMN IF NOT EXISTS "revokedAt" TIMESTAMP(3), ADD COLUMN IF NOT EXISTS "lastActiveAt" TIMESTAMP(3);',
      'CREATE UNIQUE INDEX IF NOT EXISTS "customer_refresh_tokens_sid_key" ON "customer_refresh_tokens"("sid");',
      'CREATE INDEX IF NOT EXISTS "customer_refresh_tokens_customerId_idx" ON "customer_refresh_tokens"("customerId");',
      'ALTER TABLE "customer_conversations" ADD COLUMN IF NOT EXISTS "customerLastDeliveredAt" TIMESTAMP(3), ADD COLUMN IF NOT EXISTS "companionLastDeliveredAt" TIMESTAMP(3);',
      'ALTER TABLE "customer_messages" ADD COLUMN IF NOT EXISTS "deliveredAt" TIMESTAMP(3), ADD COLUMN IF NOT EXISTS "readAt" TIMESTAMP(3), ADD COLUMN IF NOT EXISTS "editedAt" TIMESTAMP(3), ADD COLUMN IF NOT EXISTS "isDeleted" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3), ADD COLUMN IF NOT EXISTS "deletedBy" TEXT;',
      'CREATE INDEX IF NOT EXISTS "customer_bookings_companionId_status_date_idx" ON "customer_bookings"("companionId", "status", "date");',
      'CREATE INDEX IF NOT EXISTS "customer_bookings_customerId_status_createdAt_idx" ON "customer_bookings"("customerId", "status", "createdAt");',
      'CREATE INDEX IF NOT EXISTS "customer_sessions_customerId_status_idx" ON "customer_sessions"("customerId", "status");',
      'CREATE INDEX IF NOT EXISTS "customer_sessions_companionId_status_idx" ON "customer_sessions"("companionId", "status");',
      'CREATE INDEX IF NOT EXISTS "customer_transactions_customerId_createdAt_idx" ON "customer_transactions"("customerId", "createdAt");',
      'CREATE INDEX IF NOT EXISTS "customer_notifications_customerId_isRead_createdAt_idx" ON "customer_notifications"("customerId", "isRead", "createdAt");',
      'CREATE INDEX IF NOT EXISTS "customer_support_tickets_customerId_idx" ON "customer_support_tickets"("customerId");',
      'CREATE INDEX IF NOT EXISTS "customer_support_messages_ticketId_createdAt_idx" ON "customer_support_messages"("ticketId", "createdAt");',
      'CREATE INDEX IF NOT EXISTS "customer_reviews_companionId_isPublic_createdAt_idx" ON "customer_reviews"("companionId", "isPublic", "createdAt");',
      'CREATE INDEX IF NOT EXISTS "customer_reviews_customerId_idx" ON "customer_reviews"("customerId");',
      'CREATE INDEX IF NOT EXISTS "customer_reviews_companionSyncedAt_adminSyncedAt_idx" ON "customer_reviews"("companionSyncedAt", "adminSyncedAt");',
      'ALTER TABLE "customer_bookings" ADD COLUMN IF NOT EXISTS "bookingMode" TEXT, ADD COLUMN IF NOT EXISTS "paymentDueAt" TIMESTAMP(3);',
      'ALTER TABLE "customer_bookings" ADD COLUMN IF NOT EXISTS "paymentMode" TEXT;',
      'ALTER TABLE "customer_transactions" ADD COLUMN IF NOT EXISTS "isTestMode" BOOLEAN NOT NULL DEFAULT false;',
      'ALTER TABLE "customer_razorpay_orders" ADD COLUMN IF NOT EXISTS "isTestMode" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN IF NOT EXISTS "paymentMethod" TEXT, ADD COLUMN IF NOT EXISTS "failureReason" TEXT, ADD COLUMN IF NOT EXISTS "refundId" TEXT;',
      'CREATE INDEX IF NOT EXISTS "customer_razorpay_orders_bookingId_status_idx" ON "customer_razorpay_orders"("bookingId", "status");',
      'CREATE INDEX IF NOT EXISTS "customer_transactions_referenceId_type_idx" ON "customer_transactions"("referenceId", "type");',
      'ALTER TABLE "customer_wallets" ADD COLUMN IF NOT EXISTS "paidCredits" DOUBLE PRECISION NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS "promoCredits" DOUBLE PRECISION NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS "testCredits" DOUBLE PRECISION NOT NULL DEFAULT 0;',
      'ALTER TABLE "customer_transactions" ADD COLUMN IF NOT EXISTS "creditBucket" TEXT;',
      'ALTER TABLE "customer_bookings" ADD COLUMN IF NOT EXISTS "creditPaidAmount" DOUBLE PRECISION NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS "creditPaidBucket" TEXT, ADD COLUMN IF NOT EXISTS "refundMethod" TEXT, ADD COLUMN IF NOT EXISTS "refundStatus" TEXT, ADD COLUMN IF NOT EXISTS "refundAmount" DOUBLE PRECISION NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS "refundId" TEXT, ADD COLUMN IF NOT EXISTS "refundConsentAt" TIMESTAMP(3);',
      'CREATE INDEX IF NOT EXISTS "customer_transactions_customerId_creditBucket_idx" ON "customer_transactions"("customerId", "creditBucket");',
      'ALTER TABLE "customer_sessions" ADD COLUMN IF NOT EXISTS "endsAt" TIMESTAMP(3), ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 0;',
      'CREATE TABLE IF NOT EXISTS "customer_session_extensions" ("id" TEXT NOT NULL, "sessionId" TEXT NOT NULL, "bookingId" TEXT NOT NULL, "customerId" TEXT NOT NULL, "companionId" TEXT NOT NULL, "extraMinutes" INTEGER NOT NULL, "hourlyRate" DOUBLE PRECISION NOT NULL, "priceAmount" DOUBLE PRECISION NOT NULL, "platformFee" DOUBLE PRECISION NOT NULL DEFAULT 0, "taxAmount" DOUBLE PRECISION NOT NULL DEFAULT 0, "totalPayable" DOUBLE PRECISION NOT NULL, "companionEarning" DOUBLE PRECISION NOT NULL, "currency" TEXT NOT NULL DEFAULT \'INR\', "status" TEXT NOT NULL DEFAULT \'PENDING\', "currentEndTime" TIMESTAMP(3) NOT NULL, "proposedEndTime" TIMESTAMP(3) NOT NULL, "idempotencyKey" TEXT, "paymentMethod" TEXT, "orderId" TEXT, "paymentId" TEXT, "creditBucket" TEXT, "isTestMode" BOOLEAN NOT NULL DEFAULT true, "declineReason" TEXT, "expiresAt" TIMESTAMP(3) NOT NULL, "respondedAt" TIMESTAMP(3), "settledAt" TIMESTAMP(3), "companionSyncedAt" TIMESTAMP(3), "adminSyncedAt" TIMESTAMP(3), "version" INTEGER NOT NULL DEFAULT 1, "auditLog" JSONB NOT NULL DEFAULT \'[]\'::jsonb, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "customer_session_extensions_pkey" PRIMARY KEY ("id"), CONSTRAINT "customer_session_extensions_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "customer_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT "customer_session_extensions_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "customer_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE);',
      'CREATE UNIQUE INDEX IF NOT EXISTS "customer_session_extensions_idempotencyKey_key" ON "customer_session_extensions"("idempotencyKey");',
      'CREATE INDEX IF NOT EXISTS "customer_session_extensions_sessionId_status_idx" ON "customer_session_extensions"("sessionId", "status");',
      'CREATE INDEX IF NOT EXISTS "customer_session_extensions_bookingId_status_idx" ON "customer_session_extensions"("bookingId", "status");',
      'CREATE INDEX IF NOT EXISTS "customer_session_extensions_customerId_status_idx" ON "customer_session_extensions"("customerId", "status");',
      'CREATE INDEX IF NOT EXISTS "customer_session_extensions_companionId_status_idx" ON "customer_session_extensions"("companionId", "status");',
      'CREATE INDEX IF NOT EXISTS "customer_session_extensions_orderId_idx" ON "customer_session_extensions"("orderId");',
      'CREATE TABLE IF NOT EXISTS "profile_change_requests" ("id" TEXT NOT NULL, "applicantType" TEXT NOT NULL DEFAULT \'CUSTOMER\', "applicantId" TEXT NOT NULL, "requestedFields" JSONB NOT NULL, "previousSnapshot" JSONB NOT NULL, "reason" TEXT, "status" TEXT NOT NULL DEFAULT \'PENDING_REVIEW\', "reviewNotes" TEXT, "reviewedByStaffId" TEXT, "reviewedByName" TEXT, "faceMatchStatus" TEXT, "auditLog" JSONB NOT NULL DEFAULT \'[]\'::jsonb, "decidedAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "profile_change_requests_pkey" PRIMARY KEY ("id"));',
      'CREATE INDEX IF NOT EXISTS "profile_change_requests_applicantId_status_idx" ON "profile_change_requests"("applicantId", "status");',
      'CREATE INDEX IF NOT EXISTS "profile_change_requests_status_createdAt_idx" ON "profile_change_requests"("status", "createdAt");',
    ];
    for (const sql of statements) {
      try {
        await (this as any).$executeRawUnsafe(sql);
      } catch (err: any) {
        this.logger.warn(`Additive schema ensure skipped: ${err?.message || 'unknown error'}`);
      }
    }
  }

  async onModuleInit() {
    await this.$connect();
    await this.ensureAdditiveColumns();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
