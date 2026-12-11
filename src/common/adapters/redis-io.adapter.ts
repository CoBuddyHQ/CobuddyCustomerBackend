import { INestApplication, Logger } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { ServerOptions } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { closeRedisClient, createRedisClient, isValidRedisUrl, ManagedRedisClient } from '../../config/redis';

export class RedisIoAdapter extends IoAdapter {
  private readonly logger = new Logger(RedisIoAdapter.name);
  private adapterConstructor: ReturnType<typeof createAdapter> | null = null;
  private pubClient: ManagedRedisClient | null = null;
  private subClient: ManagedRedisClient | null = null;

  constructor(
    app: INestApplication,
    private readonly channelKey = 'customer:socket.io',
  ) {
    super(app);
  }

  async connectToRedis(redisUrl?: string): Promise<boolean> {
    if (!isValidRedisUrl(redisUrl) || process.env.NODE_ENV === 'test') {
      return false;
    }

    const url = redisUrl!.trim();
    const pubClient = createRedisClient(url, {
      connectTimeout: 5_000,
      commandTimeout: 3_000,
      maxRetriesPerRequest: 2,
      lazyConnect: true,
      logger: this.logger,
    });
    const subClient = createRedisClient(url, {
      connectTimeout: 5_000,
      commandTimeout: 3_000,
      maxRetriesPerRequest: 2,
      lazyConnect: true,
      logger: this.logger,
    });

    try {
      await Promise.all([pubClient.ping(), subClient.ping()]);
      this.pubClient = pubClient;
      this.subClient = subClient;
      this.adapterConstructor = createAdapter(pubClient as any, subClient as any, {
        key: this.channelKey,
      });
      this.logger.log(`Socket.IO Redis adapter enabled (${this.channelKey})`);
      return true;
    } catch (err: any) {
      this.logger.warn(`Socket.IO Redis adapter unavailable; using local adapter: ${err?.message || 'error'}`);
      await Promise.all([closeRedisClient(pubClient), closeRedisClient(subClient)]);
      return false;
    }
  }

  override createIOServer(port: number, options?: ServerOptions): any {
    const server = super.createIOServer(port, options);
    if (this.adapterConstructor) {
      server.adapter(this.adapterConstructor);
    }
    return server;
  }

  override async close(server: any): Promise<void> {
    await super.close(server);
    // Allow RedisAdapter.close() fire-and-forget punsubscribe/unsubscribe commands to flush before closing sockets
    await new Promise((resolve) => setTimeout(resolve, 150));
    await Promise.all([closeRedisClient(this.pubClient), closeRedisClient(this.subClient)]);
    this.pubClient = null;
    this.subClient = null;
    this.adapterConstructor = null;
  }
}
