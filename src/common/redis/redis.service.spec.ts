import Redis from 'ioredis';
import { RedisService } from './redis.service';
import { parseCorsOrigin } from '../../config/redis';

describe('Customer RedisService & CORS config', () => {
  const originalRedisUrl = process.env.REDIS_URL;

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = originalRedisUrl;
  });

  it('reports not_configured cleanly when REDIS_URL is absent', async () => {
    delete process.env.REDIS_URL;
    const service = new RedisService();
    expect(service.isConfigured()).toBe(false);
    expect(service.getKeyPrefix()).toBe('customer:');
    await expect(service.ping()).resolves.toBe('not_configured');
    await service.onModuleDestroy();
  });

  it('treats template placeholder REDIS_URL values as not_configured', async () => {
    process.env.REDIS_URL =
      'rediss://:password@azure-redis-host.redis.cache.windows.net:6380';
    const service = new RedisService();
    expect(service.isConfigured()).toBe(false);
    expect(service.createThrottleStorage()).toBeUndefined();
    await expect(service.ping()).resolves.toBe('not_configured');
    await service.onModuleDestroy();
  });

  it('connects to Azure Managed Redis Cluster over TLS with isolated customer prefix', async () => {
    const ping = jest.fn().mockResolvedValue('PONG');
    const quit = jest.fn().mockResolvedValue('OK');
    const clusterSpy = jest.spyOn(Redis, 'Cluster').mockImplementation(
      () =>
        ({
          on: jest.fn(),
          ping,
          quit,
          disconnect: jest.fn(),
        }) as any,
    );

    process.env.REDIS_URL =
      'rediss://default:secret@cobuddy-redis-dev-avinash.indiasouthcentral.redis.azure.net:10000';
    const service = new RedisService();

    expect(service.isConfigured()).toBe(true);
    await expect(service.ping()).resolves.toBe('connected');
    expect(clusterSpy).toHaveBeenCalledWith(
      [{ host: 'cobuddy-redis-dev-avinash.indiasouthcentral.redis.azure.net', port: 10000 }],
      expect.objectContaining({
        redisOptions: expect.objectContaining({
          username: 'default',
          password: 'secret',
          keyPrefix: 'customer:',
          tls: {
            rejectUnauthorized: true,
            servername: 'cobuddy-redis-dev-avinash.indiasouthcentral.redis.azure.net',
          },
        }),
      }),
    );

    await service.onModuleDestroy();
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it('parses wildcard vs explicit CORS origins cleanly', () => {
    expect(parseCorsOrigin('*', false)).toBe('*');
    expect(parseCorsOrigin('*', true)).toBe('*');
    expect(parseCorsOrigin(undefined, true)).toEqual([]);
    expect(parseCorsOrigin('https://app.cobuddy.in, https://admin.cobuddy.in', true)).toEqual([
      'https://app.cobuddy.in',
      'https://admin.cobuddy.in',
    ]);
  });
});
