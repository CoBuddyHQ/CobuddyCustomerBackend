import { Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../../common/redis/redis.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'customer-jwt') {
  constructor(
    private prisma: PrismaService,
    @Optional() private redisService?: RedisService,
  ) {
    const isProd = process.env.NODE_ENV === 'production';
    const secret = process.env.JWT_SECRET;
    if (isProd && (!secret || secret === 'dev-secret-key-only')) {
      throw new Error('FATAL: JWT_SECRET must be configured with a secure key in production');
    }
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: secret || 'dev-secret-key-only',
    });
  }

  async validate(payload: { sub: string; phone: string; sid?: string; tv?: number }) {
    if (payload.sid && this.redisService) {
      const revoked = await this.redisService.isSidRevoked(payload.sid);
      if (revoked) {
        throw new UnauthorizedException('Session has been logged out');
      }
    }

    const customer = await this.prisma.customer.findUnique({
      where: { id: payload.sub },
    });
    if (!customer) {
      throw new UnauthorizedException('Customer not found');
    }
    if (customer.accountStatus === 'deleted') {
      throw new UnauthorizedException('Customer account has been deleted');
    }
    if (customer.accountStatus === 'deactivated' || customer.accountStatus === 'suspended') {
      throw new UnauthorizedException(`Customer account is ${customer.accountStatus}`);
    }

    const currentVersion = Number((customer as any).tokenVersion ?? 0);
    const tokenVersion = Number(payload.tv ?? 0);
    if (tokenVersion < currentVersion) {
      throw new UnauthorizedException('Session has been invalidated. Please sign in again.');
    }

    if (payload.sid && this.prisma.customerRefreshToken?.findUnique) {
      const session = await this.prisma.customerRefreshToken
        .findUnique({
          where: { sid: payload.sid },
          select: { id: true, revokedAt: true, expiresAt: true },
        })
        .catch(() => null);
      if (!session || session.revokedAt || session.expiresAt < new Date()) {
        await this.redisService?.revokeSid(payload.sid, 1800).catch(() => {});
        throw new UnauthorizedException('Session has been logged out');
      }
    }

    return {
      ...customer,
      currentSid: payload.sid || null,
    };
  }
}
