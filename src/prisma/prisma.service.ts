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
