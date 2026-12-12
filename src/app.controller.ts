import { Controller, Get, Optional, ServiceUnavailableException } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { PrismaService } from './prisma/prisma.service';
import { RedisService, RedisHealthStatus } from './common/redis/redis.service';
import { isValidRedisUrl } from './config/redis';

@SkipThrottle()
@Controller('health')
export class AppController {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly redisService?: RedisService,
  ) {}

  @Get()
  async getHealth() {
    return this.buildReadinessReport();
  }

  @Get('ready')
  async getReadiness() {
    return this.buildReadinessReport();
  }

  private async buildReadinessReport() {
    let dbStatus: 'connected' | 'disconnected' = 'disconnected';
    let isDbHealthy = false;

    try {
      await this.prisma.$queryRaw`SELECT 1`;
      dbStatus = 'connected';
      isDbHealthy = true;
    } catch {
      dbStatus = 'disconnected';
    }

    const redisStatus: RedisHealthStatus = this.redisService
      ? await this.redisService.ping()
      : 'not_configured';
    const hasValidRedis = isValidRedisUrl(process.env.REDIS_URL);
    const isRedisRequired =
      hasValidRedis || (process.env.NODE_ENV === 'production' && redisStatus === 'disconnected');
    const isRedisHealthy = isRedisRequired
      ? redisStatus === 'connected'
      : redisStatus !== 'disconnected';

    const isHealthy = isDbHealthy && isRedisHealthy;

    const payload = {
      status: isHealthy ? 'ok' : 'unhealthy',
      database: dbStatus,
      redis: redisStatus,
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      service: 'cobuddy-customer-backend',
    };

    if (!isHealthy) {
      throw new ServiceUnavailableException(payload);
    }

    return payload;
  }
}
