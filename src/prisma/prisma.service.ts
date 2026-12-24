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
      'ALTER TABLE "customer_bookings" ADD COLUMN IF NOT EXISTS "paymentMode" TEXT;',
      'ALTER TABLE "customer_transactions" ADD COLUMN IF NOT EXISTS "isTestMode" BOOLEAN NOT NULL DEFAULT false;',
      'ALTER TABLE "customer_razorpay_orders" ADD COLUMN IF NOT EXISTS "isTestMode" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN IF NOT EXISTS "paymentMethod" TEXT, ADD COLUMN IF NOT EXISTS "failureReason" TEXT, ADD COLUMN IF NOT EXISTS "refundId" TEXT;',
      'CREATE INDEX IF NOT EXISTS "customer_razorpay_orders_bookingId_status_idx" ON "customer_razorpay_orders"("bookingId", "status");',
      'CREATE INDEX IF NOT EXISTS "customer_transactions_referenceId_type_idx" ON "customer_transactions"("referenceId", "type");',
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
