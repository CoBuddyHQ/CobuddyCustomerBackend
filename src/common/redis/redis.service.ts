import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import {
  closeRedisClient,
  createRedisClient,
  isValidRedisUrl,
  ManagedRedisClient,
} from '../../config/redis';

export type RedisHealthStatus = 'connected' | 'disconnected' | 'not_configured';

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly client: ManagedRedisClient | null = null;
  private throttleClient: ManagedRedisClient | null = null;
  private readonly redisUrl: string;

  constructor() {
    this.redisUrl = (process.env.REDIS_URL || '').trim();
    if (isValidRedisUrl(this.redisUrl)) {
      this.client = createRedisClient(this.redisUrl, {
        keyPrefix: 'customer:',
        connectTimeout: 8_000,
        commandTimeout: 5_000,
        maxRetriesPerRequest: 2,
        lazyConnect: true,
        logger: this.logger,
      });
    }
  }

  isConfigured(): boolean {
    return this.client !== null;
  }

  getKeyPrefix(): string {
    return 'customer:';
  }

  getClient(): ManagedRedisClient | null {
    return this.client;
  }

  async ping(): Promise<RedisHealthStatus> {
    if (!this.client) return 'not_configured';
    try {
      const result = await this.client.ping();
      return result === 'PONG' ? 'connected' : 'disconnected';
    } catch (err: any) {
      this.logger.warn(`Redis health ping failed: ${err?.message || 'unknown error'}`);
      return 'disconnected';
    }
  }

  async setWithTtl(key: string, value: string, ttlSeconds: number): Promise<void> {
    if (!this.client) return;
    await this.client.set(key, value, 'EX', Math.max(1, ttlSeconds));
  }

  async get(key: string): Promise<string | null> {
    if (!this.client) return null;
    return this.client.get(key);
  }

  async del(key: string): Promise<void> {
    if (!this.client) return;
    await this.client.del(key);
  }

  createThrottleStorage(): ThrottlerStorageRedisService | undefined {
    if (!isValidRedisUrl(this.redisUrl) || process.env.NODE_ENV === 'test') {
      return undefined;
    }
    this.throttleClient = createRedisClient(this.redisUrl, {
      keyPrefix: 'customer:throttle:',
      connectTimeout: 8_000,
      commandTimeout: 5_000,
      maxRetriesPerRequest: 1,
      lazyConnect: true,
      logger: this.logger,
    });
    const storage = new ThrottlerStorageRedisService(this.throttleClient as any);
    storage.onModuleDestroy = () => {
      void closeRedisClient(this.throttleClient);
      this.throttleClient = null;
    };
    return storage;
  }

  createPubSubClients(): { pubClient: ManagedRedisClient; subClient: ManagedRedisClient } | null {
    if (!isValidRedisUrl(this.redisUrl)) return null;
    const pubClient = createRedisClient(this.redisUrl, {
      connectTimeout: 5_000,
      commandTimeout: 3_000,
      maxRetriesPerRequest: 2,
      lazyConnect: true,
      logger: this.logger,
    });
    const subClient = createRedisClient(this.redisUrl, {
      connectTimeout: 5_000,
      commandTimeout: 3_000,
      maxRetriesPerRequest: 2,
      lazyConnect: true,
      logger: this.logger,
    });
    return { pubClient, subClient };
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([
      closeRedisClient(this.client),
      closeRedisClient(this.throttleClient),
    ]);
    this.throttleClient = null;
  }
}
