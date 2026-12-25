import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { ScheduleModule } from '@nestjs/schedule';
import { ServeStaticModule } from '@nestjs/serve-static';
import { join } from 'path';

import { PrismaModule } from './prisma/prisma.module';
import { RedisModule } from './common/redis/redis.module';
import { RedisService } from './common/redis/redis.service';
import { AuthModule } from './modules/auth/auth.module';
import { ProfileModule } from './modules/profile/profile.module';
import { KycModule } from './modules/kyc/kyc.module';
import { BookingModule } from './modules/booking/booking.module';
import { SessionModule } from './modules/session/session.module';
import { WalletModule } from './modules/wallet/wallet.module';
import { PaymentModule } from './modules/payment/payment.module';
import { SafetyModule } from './modules/safety/safety.module';
import { DiscoveryModule } from './modules/discovery/discovery.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { SupportModule } from './modules/support/support.module';
import { ReviewsModule } from './modules/reviews/reviews.module';
import { AccountModule } from './modules/account/account.module';
import { ChatModule } from './modules/chat/chat.module';
import { UploadsModule } from './modules/uploads/uploads.module';
import { SystemModule } from './modules/system/system.module';
import { MapsModule } from './modules/maps/maps.module';
import { CompanionClientModule } from './modules/companion-client/companion-client.module';
import { QaFixturesModule } from './modules/qa/qa-fixtures.module';
import { AppController } from './app.controller';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: '.env' }),
    RedisModule,
    ThrottlerModule.forRootAsync({
      inject: [RedisService],
      useFactory: (redisService: RedisService) => {
        const storage = redisService.createThrottleStorage();
        return {
          throttlers: [{ ttl: 60000, limit: 100 }],
          ...(storage ? { storage } : {}),
        };
      },
    }),
    ScheduleModule.forRoot(),
    ServeStaticModule.forRoot({
      rootPath: join(process.cwd(), 'uploads', 'public'),
      serveRoot: '/uploads/public',
      serveStaticOptions: { maxAge: '365d', immutable: true },
    }, {
      rootPath: join(process.cwd(), 'uploads', 'profiles'),
      serveRoot: '/uploads/profiles',
      serveStaticOptions: { maxAge: '365d', immutable: true },
    }),
    PrismaModule,
    AuthModule,
    ProfileModule,
    KycModule,
    BookingModule,
    SessionModule,
    WalletModule,
    PaymentModule,
    SafetyModule,
    DiscoveryModule,
    NotificationsModule,
    SupportModule,
    ReviewsModule,
    AccountModule,
    ChatModule,
    UploadsModule,
    SystemModule,
    MapsModule,
    CompanionClientModule,
    QaFixturesModule,
  ],
  controllers: [AppController],
  providers: [
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {}
