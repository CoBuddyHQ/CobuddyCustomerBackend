import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import {
  closeRedisClient,
  createRedisClient,
  isValidRedisUrl,
  ManagedRedisClient,
} from '../../config/redis';

export type RedisHealthStatus = 'connected' | 'disconnected' | 'not_configured';

export interface SessionRevocationEvent {
  userId: string;
  sid?: string;
  all?: boolean;
  reason?: string;
}

type SessionRevocationListener = (event: SessionRevocationEvent) => void;

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly client: ManagedRedisClient | null = null;
  private throttleClient: ManagedRedisClient | null = null;
  private readonly redisUrl: string;
  private readonly localRevokedSids = new Map<string, number>();
  private readonly localMinTokenVersions = new Map<string, { version: number; expiresAt: number }>();
  private readonly revocationListeners = new Set<SessionRevocationListener>();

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

  async incrWithTtl(key: string, ttlSeconds: number): Promise<number | null> {
    if (!this.client) return null;
    const next = await this.client.incr(key);
    const safeTtl = Math.max(1, Math.floor(ttlSeconds));
    if (next === 1) {
      await this.client.expire(key, safeTtl);
    } else {
      const ttl = await this.client.ttl(key);
      if (ttl < 0) {
        await this.client.expire(key, safeTtl);
      }
    }
    return next;
  }

  onSessionRevoked(listener: SessionRevocationListener): () => void {
    this.revocationListeners.add(listener);
    return () => {
      this.revocationListeners.delete(listener);
    };
  }

  emitSessionRevoked(event: SessionRevocationEvent): void {
    for (const listener of this.revocationListeners) {
      try {
        listener(event);
      } catch (err: any) {
        this.logger.warn(`Session revocation listener failed: ${err?.message || 'unknown'}`);
      }
    }
  }

  async revokeSid(sid: string, ttlSeconds = 1800): Promise<void> {
    if (!sid) return;
    const ttl = Math.max(60, ttlSeconds);
    if (this.localRevokedSids.size > 5000) {
      const now = Date.now();
      for (const [k, exp] of this.localRevokedSids) {
        if (exp <= now) this.localRevokedSids.delete(k);
      }
    }
    this.localRevokedSids.set(sid, Date.now() + ttl * 1000);
    await this.setWithTtl(`revoked:sid:${sid}`, '1', ttl).catch(() => {});
  }

  async isSidRevoked(sid?: string | null): Promise<boolean> {
    if (!sid) return false;
    const localExp = this.localRevokedSids.get(sid);
    if (localExp && localExp > Date.now()) return true;
    if (localExp) this.localRevokedSids.delete(sid);
    const hit = await this.get(`revoked:sid:${sid}`).catch(() => null);
    if (hit === '1') {
      this.localRevokedSids.set(sid, Date.now() + 60_000);
      return true;
    }
    return false;
  }

  async setUserTokenVersion(userId: string, version: number, ttlSeconds = 86400): Promise<void> {
    if (!userId) return;
    this.localMinTokenVersions.set(userId, { version, expiresAt: Date.now() + ttlSeconds * 1000 });
    await this.setWithTtl(`tv:${userId}`, String(version), ttlSeconds).catch(() => {});
  }

  async getUserTokenVersion(userId: string): Promise<number | null> {
    const cached = this.localMinTokenVersions.get(userId);
    if (cached && cached.expiresAt > Date.now()) return cached.version;
    const raw = await this.get(`tv:${userId}`).catch(() => null);
    if (raw === null) return null;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : null;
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
