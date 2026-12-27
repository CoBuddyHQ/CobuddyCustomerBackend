import { HttpException, HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { RedisService } from '../../common/redis/redis.service';
import {
  MAPS_CACHE_TTL_MS,
  MAPS_MAX_CACHE_ENTRIES,
  MAPS_QUOTA_TTL_SECONDS,
  MapsApiBucket,
  resolveGoogleMapsDailyLimit,
  resolveGoogleMapsMode,
} from './maps.config';

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

@Injectable()
export class MapsCacheService {
  private readonly logger = new Logger(MapsCacheService.name);
  private readonly l1Cache = new Map<string, CacheEntry<any>>();
  private readonly localCounters = new Map<string, number>();

  constructor(@Optional() private readonly redisService?: RedisService) {}

  private getUtcDay(): string {
    return new Date().toISOString().slice(0, 10);
  }

  private getQuotaKey(api: MapsApiBucket): string {
    return `maps:quota:${this.getUtcDay()}:${api}`;
  }

  async getQuotaUsed(api: MapsApiBucket): Promise<number> {
    const key = this.getQuotaKey(api);
    const fromRedis = await this.redisService?.get?.(key).catch(() => null);
    if (fromRedis !== null && fromRedis !== undefined) {
      const n = Number(fromRedis);
      if (Number.isFinite(n)) return n;
    }
    return this.localCounters.get(key) ?? 0;
  }

  async consumeQuota(api: MapsApiBucket): Promise<{ used: number; limit: number }> {
    const mode = resolveGoogleMapsMode();
    const limit = resolveGoogleMapsDailyLimit(mode);
    const key = this.getQuotaKey(api);
    const current = await this.getQuotaUsed(api);
    if (current >= limit) {
      throw this.quotaException(api, current, limit);
    }

    const redisNext = await this.redisService?.incrWithTtl?.(key, MAPS_QUOTA_TTL_SECONDS).catch((err) => {
      this.logger.warn(`Redis quota increment failed for ${api}: ${err?.message || 'unknown'}`);
      return null;
    });
    if (typeof redisNext === 'number' && Number.isFinite(redisNext)) {
      if (redisNext > limit) {
        throw this.quotaException(api, redisNext, limit);
      }
      return { used: redisNext, limit };
    }

    const next = current + 1;
    this.localCounters.set(key, next);
    return { used: next, limit };
  }

  private quotaException(api: MapsApiBucket, used: number, limit: number): HttpException {
    return new HttpException(
      {
        message: `Daily Google Maps ${api} quota exhausted (${used}/${limit}). Using fallback mode.`,
        quotaExhausted: true,
        api,
        used,
        limit,
        fallback: 'external_maps_url',
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  async read<T>(key: string): Promise<T | null> {
    const hit = this.l1Cache.get(key);
    if (hit) {
      if (Date.now() <= hit.expiresAt) return hit.value as T;
      this.l1Cache.delete(key);
    }
    const raw = await this.redisService?.get?.(`maps:cache:${key}`).catch(() => null);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as T;
      this.setL1(key, parsed, 60_000);
      return parsed;
    } catch {
      return null;
    }
  }

  async write<T>(key: string, api: MapsApiBucket, value: T): Promise<void> {
    const ttlMs = MAPS_CACHE_TTL_MS[api];
    this.setL1(key, value, ttlMs);
    await this.redisService
      ?.setWithTtl?.(`maps:cache:${key}`, JSON.stringify(value), Math.max(60, Math.floor(ttlMs / 1000)))
      .catch(() => {});
  }

  private setL1<T>(key: string, value: T, ttlMs: number): void {
    if (this.l1Cache.size >= MAPS_MAX_CACHE_ENTRIES) {
      const oldest = this.l1Cache.keys().next().value;
      if (oldest) this.l1Cache.delete(oldest);
    }
    this.l1Cache.set(key, { value, expiresAt: Date.now() + ttlMs });
  }
}
