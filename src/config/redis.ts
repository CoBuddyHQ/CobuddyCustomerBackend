import { Logger } from '@nestjs/common';
import Redis, { Cluster, RedisOptions } from 'ioredis';

export type ManagedRedisClient = Redis | Cluster;

export interface CreateRedisClientOptions {
  keyPrefix?: string;
  connectTimeout?: number;
  commandTimeout?: number;
  maxRetriesPerRequest?: number;
  lazyConnect?: boolean;
  isCluster?: boolean;
  logger?: Logger;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 8_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 5_000;
const MAX_RETRY_DELAY_MS = 5_000;

export function boundedRedisRetryStrategy(times: number): number {
  return Math.min(Math.max(times, 1) * 250, MAX_RETRY_DELAY_MS);
}

export function isValidRedisUrl(redisUrl?: string | null): boolean {
  if (!redisUrl) return false;
  const trimmed = redisUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    const password = decodeURIComponent(parsed.password || '').toLowerCase();
    if (
      !host ||
      host === 'azure-redis-host.redis.cache.windows.net' ||
      host.startsWith('replace_with') ||
      host.startsWith('your_') ||
      host.startsWith('your-') ||
      host.includes('<') ||
      host.includes('>') ||
      password === 'password' ||
      password.startsWith('replace_with') ||
      password.includes('<')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function isRedisClusterUrl(redisUrl: string, forceCluster?: boolean): boolean {
  if (forceCluster || process.env.REDIS_CLUSTER === 'true') {
    return true;
  }
  try {
    const parsed = new URL(redisUrl);
    const port = parsed.port ? Number(parsed.port) : undefined;
    return parsed.hostname.endsWith('.redis.azure.net') || port === 10000;
  } catch {
    return false;
  }
}

export function buildRedisConnectionOptions(
  redisUrl: string,
  options: CreateRedisClientOptions = {},
): RedisOptions {
  const parsed = new URL(redisUrl);
  const useTls = parsed.protocol === 'rediss:';
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  const username = parsed.username
    ? decodeURIComponent(parsed.username)
    : password
      ? 'default'
      : undefined;

  return {
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    ...(useTls ? { tls: { rejectUnauthorized: true, servername: parsed.hostname } } : {}),
    ...(options.keyPrefix ? { keyPrefix: options.keyPrefix } : {}),
    connectTimeout: options.connectTimeout ?? DEFAULT_CONNECT_TIMEOUT_MS,
    commandTimeout: options.commandTimeout ?? DEFAULT_COMMAND_TIMEOUT_MS,
    maxRetriesPerRequest: options.maxRetriesPerRequest ?? 2,
    retryStrategy: boundedRedisRetryStrategy,
    ...(options.lazyConnect !== undefined ? { lazyConnect: options.lazyConnect } : {}),
  };
}

export function createRedisClient(
  redisUrl: string,
  options: CreateRedisClientOptions = {},
): ManagedRedisClient {
  const logger = options.logger ?? new Logger('RedisClient');
  const parsed = new URL(redisUrl);
  const redisOptions = buildRedisConnectionOptions(redisUrl, options);
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'rediss:' ? 6380 : 6379;

  if (isRedisClusterUrl(redisUrl, options.isCluster)) {
    const cluster = new Redis.Cluster([{ host: parsed.hostname, port }], {
      dnsLookup: (address, callback) => callback(null, address),
      slotsRefreshTimeout: options.connectTimeout ?? DEFAULT_CONNECT_TIMEOUT_MS,
      clusterRetryStrategy: boundedRedisRetryStrategy,
      lazyConnect: options.lazyConnect ?? false,
      redisOptions,
    });
    cluster.on('error', (err) => {
      logger.warn(`Redis cluster error: ${err.message}`);
    });
    cluster.on('node error', (err) => {
      logger.warn(`Redis cluster node error: ${err.message}`);
    });
    return cluster;
  }

  const client = new Redis(redisUrl, redisOptions);
  client.on('error', (err) => {
    logger.warn(`Redis connection error: ${err.message}`);
  });
  return client;
}

export async function closeRedisClient(client?: ManagedRedisClient | null): Promise<void> {
  if (!client) return;
  try {
    await client.quit();
  } catch {
    try {
      client.disconnect(false);
    } catch {
      // Ignore already-closed socket errors during shutdown
    }
  }
}

export function parseCorsOrigin(rawOrigin: string | undefined, isProd: boolean): string | string[] {
  const origins = (rawOrigin || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (origins.length === 0) {
    return isProd ? [] : '*';
  }
  if (origins.length === 1 && origins[0] === '*') {
    return '*';
  }
  return origins;
}
