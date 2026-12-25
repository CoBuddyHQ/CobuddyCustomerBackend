import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ValidationPipe, RequestMethod, Logger } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { ResponseInterceptor } from './common/interceptors/response.interceptor';
import { LoggingInterceptor } from './common/interceptors/logging.interceptor';
import { PrismaService } from './prisma/prisma.service';
import { UploadsService } from './modules/uploads/uploads.service';
import { RedisIoAdapter } from './common/adapters/redis-io.adapter';
import { isValidRedisUrl, parseCorsOrigin } from './config/redis';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const compression = require('compression');
import helmet from 'helmet';

const logger = new Logger('Bootstrap');

async function bootstrap() {
  const isProd = process.env.NODE_ENV === 'production';

  if (isProd) {
    const invalidProductionConfig: string[] = [];
    if (process.env.OTP_TEST_BYPASS_ENABLED === 'true') {
      invalidProductionConfig.push('OTP_TEST_BYPASS_ENABLED must be false');
    }
    if (process.env.QA_FIXTURES_ENABLED === 'true') {
      invalidProductionConfig.push('QA_FIXTURES_ENABLED must be false');
    }
    if (!process.env.DATABASE_URL) {
      invalidProductionConfig.push('DATABASE_URL is required');
    }
    if (!isValidRedisUrl(process.env.REDIS_URL)) {
      invalidProductionConfig.push('REDIS_URL must be a valid redis:// or rediss:// URL');
    }
    if (!process.env.JWT_SECRET) {
      invalidProductionConfig.push('JWT_SECRET is required');
    }
    if (!process.env.INTERNAL_SERVICE_SECRET) {
      invalidProductionConfig.push('INTERNAL_SERVICE_SECRET is required');
    }
    if (!process.env.ADMIN_API_URL) {
      invalidProductionConfig.push('ADMIN_API_URL is required for live customer campaigns');
    }
    if (!process.env.COMPANION_API_URL) {
      invalidProductionConfig.push('COMPANION_API_URL is required for live booking and discovery');
    }
    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
      invalidProductionConfig.push('RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are required for production payment processing');
    }
    if (invalidProductionConfig.length > 0) {
      logger.error(`Startup blocked: Invalid production configuration: ${invalidProductionConfig.join(', ')}`);
      process.exit(1);
    }
  }

  const app = await NestFactory.create(AppModule, {
    // Show logs in terminal so requests, responses and OTP are visible
    logger: ['error', 'warn', 'log', 'debug'],
    rawBody: true,
  });

  // Trust reverse proxy headers (Azure App Service / FrontDoor) so req.protocol & req.ip reflect HTTPS cleanly
  const expressInstance = app.getHttpAdapter().getInstance();
  if (typeof expressInstance?.set === 'function') {
    expressInstance.set('trust proxy', 1);
  }

  const redisIoAdapter = new RedisIoAdapter(app, 'customer:socket.io');
  await redisIoAdapter.connectToRedis(process.env.REDIS_URL);
  app.useWebSocketAdapter(redisIoAdapter);

  // ── SHUTDOWN HOOKS ────────────────────────────────────────────────────────
  // Prisma and NestJS both need this for graceful shutdown (SIGTERM/SIGINT)
  app.enableShutdownHooks();

  // ── SECURITY & COMPRESSION ────────────────────────────────────────────────
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  // Scope relaxed CSP strictly to the hosted Razorpay Checkout HTML route so Checkout.js can execute.
  app.use('/api/v1/payments/checkout', (_req: any, res: any, next: any) => {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self' https://*.razorpay.com; script-src 'self' 'unsafe-inline' https://checkout.razorpay.com; script-src-attr 'unsafe-inline'; frame-src https://*.razorpay.com; connect-src 'self' https://*.razorpay.com; img-src 'self' data: blob: https://*.razorpay.com; font-src 'self' data: https://*.razorpay.com; style-src 'self' 'unsafe-inline';",
    );
    next();
  });
  app.use(compression());

  // Fallback handler when ServeStatic misses an ephemeral container file — serves directly from Postgres CustomerUpload.data
  const uploadsService = app.get(UploadsService);
  app.use('/uploads/public/:filename', async (req: any, res: any, next: any) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    try {
      await uploadsService.streamPublicFile(req.params.filename, res, 'public');
    } catch {
      next();
    }
  });
  app.use('/uploads/profiles/:filename', async (req: any, res: any, next: any) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    try {
      await uploadsService.streamPublicFile(req.params.filename, res, 'profiles');
    } catch {
      next();
    }
  });

  // ── CORS ──────────────────────────────────────────────────────────────────
  // In production CORS_ORIGIN must be explicitly set; fallback to '*' only in dev.
  const corsOrigin = parseCorsOrigin(process.env.CORS_ORIGIN, isProd);

  if (isProd && Array.isArray(corsOrigin) && corsOrigin.length === 0) {
    logger.warn('⚠️  CORS_ORIGIN is not set in production — all cross-origin requests will be blocked.');
  }

  app.enableCors({
    origin: corsOrigin,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    credentials: true,
  });

  // ── GLOBAL PREFIX ─────────────────────────────────────────────────────────
  app.setGlobalPrefix('api/v1', {
    exclude: [
      { path: 'health', method: RequestMethod.GET },
      { path: 'health/ready', method: RequestMethod.GET },
    ],
  });

  // ── VALIDATION PIPE — strict whitelist ────────────────────────────────────
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,           // Strip unknown fields
      forbidNonWhitelisted: true, // Throw 400 on unknown fields (tightened from false)
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  // ── GLOBAL FILTERS & INTERCEPTORS ─────────────────────────────────────────
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new LoggingInterceptor(), new ResponseInterceptor());

  // ── SWAGGER ───────────────────────────────────────────────────────────────
  // Disabled by default in production unless ENABLE_SWAGGER=true is explicitly set
  const enableSwagger = !isProd || process.env.ENABLE_SWAGGER === 'true';
  if (enableSwagger) {
    const config = new DocumentBuilder()
      .setTitle('CoBuddy Customer API')
      .setDescription(
        'Complete backend for CoBuddy Customer Mobile Application. ' +
        'All endpoints match customer screens and store interfaces exactly.',
      )
      .setVersion('1.0')
      .addBearerAuth(
        { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        'customer-jwt',
      )
      .addTag('Auth', 'Phone OTP, JWT, Device sessions')
      .addTag('Profile', 'Customer profile & photo management')
      .addTag('KYC', 'Aadhaar/PAN/Passport verification & liveness')
      .addTag('Discovery', 'Browse & filter companion profiles')
      .addTag('Bookings', 'Booking lifecycle & counter offers')
      .addTag('Sessions', 'Live session check-in & digital pass')
      .addTag('Wallet', 'Balance, top-up & transactions')
      .addTag('Payments', 'Razorpay orders & payment verification')
      .addTag('Safety', 'Emergency SOS, trusted contacts, incidents')
      .addTag('Notifications', 'In-app & push notifications')
      .addTag('Support', 'Help tickets & concierge messaging')
      .addTag('Reviews', 'Session ratings & reviews')
      .addTag('Account', 'Settings, blocks, deactivation, deletion')
      .addTag('Chat', 'Companion & Concierge chat')
      .addTag('Uploads', 'Generic file uploads')
      .build();

    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/docs', app, document, {
      swaggerOptions: { persistAuthorization: true },
    });

    logger.log('📚 Swagger OpenAPI Docs: enabled');
  } else {
    logger.log('🔒 Swagger disabled (set ENABLE_SWAGGER=true to enable)');
  }

  // ── DB HEALTH PROBE ───────────────────────────────────────────────────────
  // Verify DB connection at startup; log error if unreachable (do not hard crash app)
  try {
    const prisma = app.get(PrismaService);
    await prisma.$queryRaw`SELECT 1`;
    logger.log('✅ Database connection verified');
  } catch (err: any) {
    logger.error('⚠️ Database connection failed at startup — continuing app startup', err?.message || err);
  }

  // ── START ──────────────────────────────────────────────────────────────────
  const port = process.env.PORT ?? 4002;
  await app.listen(port);
  logger.log(`🚀 CoBuddy Customer Backend running on: http://localhost:${port}`);
  if (enableSwagger) {
    logger.log(`📚 Swagger OpenAPI Docs: http://localhost:${port}/api/docs`);
  }
}
bootstrap();
