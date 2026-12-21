import { Injectable,
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
  ServiceUnavailableException,
  Logger,
  Optional,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
import { createScopedAppealToken } from '../../common/utils/appeal-token.util';
import { SendOtpDto, VerifyOtpDto } from './dto/auth.dto';
import {
  QA_TEST_OTP,
  isReservedTestOtp,
  normalizePhone,
  isTestPhoneAllowlisted,
  isTestOtpAllowed,
} from '../../common/utils/otp-test.util';
import { verifyMsg91AccessToken } from '../../common/utils/msg91.util';
import { extractCountryCode, normalizeE164Phone } from '../../common/utils/field-validation.util';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    @Optional() private redisService?: RedisService,
  ) {}

  // ── SEND OTP ──────────────────────────────────────────────────────────────
  async sendOtp(dto: SendOtpDto) {
    const phone = normalizeE164Phone(dto.phone);
    if (!phone) {
      throw new BadRequestException('Invalid phone number format');
    }

    const isAllowlisted = isTestPhoneAllowlisted(phone);
    const msg91Configured = Boolean(process.env.MSG91_AUTHKEY?.trim());

    if (isAllowlisted) {
      const otp = QA_TEST_OTP;
      const expiresAt = new Date(
        Date.now() + (parseInt(process.env.OTP_EXPIRES_IN_MINUTES ?? '10') * 60 * 1000),
      );

      // Delete existing OTPs for this phone
      await this.prisma.customerOtp.deleteMany({ where: { phone } });

      // Create new OTP
      await this.prisma.customerOtp.create({
        data: { phone, otp: await bcrypt.hash(otp, 10), expiresAt },
      });

      return {
        message: 'QA test OTP prepared; no SMS was sent.',
        otpChannel: 'bypass' as const,
      };
    }

    if (msg91Configured) {
      return {
        message: 'MSG91 OTP widget enabled for SMS verification.',
        otpChannel: 'msg91_widget' as const,
      };
    }

    throw new ServiceUnavailableException(
      'SMS OTP delivery is unavailable because no SMS sender is integrated. Please contact support.',
    );
  }

  // ── VERIFY OTP ────────────────────────────────────────────────────────────
  async verifyOtp(dto: VerifyOtpDto, deviceInfo?: string, ipAddress?: string) {
    const phone = normalizeE164Phone(dto.phone);
    if (!phone) {
      throw new BadRequestException('Invalid phone number format');
    }
    const { otp, msg91AccessToken } = dto;

    if (msg91AccessToken && msg91AccessToken.trim()) {
      await verifyMsg91AccessToken(msg91AccessToken.trim(), phone);
    } else {
      const otpCode = (otp || '').trim();
      if (!otpCode) {
        throw new BadRequestException('OTP code or verification token is required.');
      }

      const otpRecord = await this.prisma.customerOtp.findFirst({
        where: { phone },
        orderBy: { createdAt: 'desc' },
      });

      if (!otpRecord) {
        throw new BadRequestException('OTP not found. Please request a new one.');
      }

      if (otpRecord.expiresAt < new Date()) {
        await this.prisma.customerOtp.delete({ where: { id: otpRecord.id } });
        throw new BadRequestException('OTP has expired. Please request a new one.');
      }

      const maxAttempts = parseInt(process.env.OTP_MAX_ATTEMPTS ?? '5');
      if (otpRecord.attempts >= maxAttempts) {
        throw new BadRequestException('Too many failed attempts. Please request a new OTP.');
      }

      // Fixed test OTP check: allow QA test OTP if flag enabled and phone is in allowlist
      const isTestOtp = isReservedTestOtp(otpCode);
      const isStoredHash = otpRecord.otp.startsWith('$2');
      const matchesStoredOtp = isTestOtp
        ? false
        : isStoredHash
          ? await bcrypt.compare(otpCode, otpRecord.otp).catch(() => false)
          : otpRecord.otp === otpCode;
      const isValid = isTestOtp
        ? isTestOtpAllowed(phone, otpCode)
        : matchesStoredOtp;
      if (!isValid) {
        await this.prisma.customerOtp.update({
          where: { id: otpRecord.id },
          data: { attempts: { increment: 1 } },
        });
        throw new UnauthorizedException('Invalid OTP');
      }

      // OTP verified — single use deletion
      await this.prisma.customerOtp.delete({ where: { id: otpRecord.id } });
    }


    // Find or create customer
    let customer = await this.prisma.customer.findUnique({ where: { phone } });
    const isNewCustomer = !customer;

    if (customer) {
      if (customer.accountStatus === 'deleted') {
        throw new ForbiddenException('This customer account has been deleted. Please contact support.');
      }
      if (customer.accountStatus === 'suspended' || customer.accountStatus === 'deactivated') {
        const isSuspended = customer.accountStatus === 'suspended';
        const message = isSuspended
          ? 'This customer account is temporarily suspended. Please contact support.'
          : 'This customer account is deactivated. Please contact support to reactivate.';
        const appealToken = createScopedAppealToken(customer.id, customer.accountStatus);
        let moderationState: any = null;
        const adminUrl = process.env.ADMIN_API_URL?.replace(/\/+$/, '');
        const secret = process.env.INTERNAL_SERVICE_SECRET;
        if (adminUrl && secret && typeof fetch === 'function') {
          try {
            const res = await fetch(
              `${adminUrl}/api/internal/moderation/account-state/CUSTOMER/${encodeURIComponent(customer.id)}`,
              {
                headers: { 'x-internal-service-key': secret },
                signal: AbortSignal.timeout(3000),
              },
            );
            if (res.ok) {
              moderationState = await res.json();
            }
          } catch {
            moderationState = null;
          }
        }
        const exc = new ForbiddenException({
          statusCode: 403,
          code: isSuspended ? 'ACCOUNT_SUSPENDED' : 'ACCOUNT_DEACTIVATED',
          message,
          accountStatus: customer.accountStatus,
          reason: moderationState?.activeBan?.reason || null,
          reviewStatus: moderationState?.latestAppeal?.status || null,
          appealEligible: true,
          latestAppeal: moderationState?.latestAppeal || null,
          policyViolation: moderationState?.policyViolation || null,
          appealToken,
        });
        exc.message = message;
        throw exc;
      }
    } else {
      customer = await this.prisma.customer.create({
        data: {
          phone,
          countryCode: extractCountryCode(phone, '+91'),
        },
      });

      // Create wallet for new customer
      await this.prisma.customerWallet.create({
        data: { customerId: customer.id, balance: 0 },
      });

      // Create settings for new customer
      await this.prisma.customerSetting.create({
        data: { customerId: customer.id },
      });
    }

    // Generate tokens bound to a unique session ID (sid) and current tokenVersion (tv)
    const sid = crypto.randomUUID();
    const tokenVersion = Number((customer as any).tokenVersion ?? 0);
    const tokens = await this.generateTokens(customer.id, customer.phone, sid, tokenVersion);

    // Store refresh token
    await this.prisma.customerRefreshToken.create({
      data: {
        customerId: customer.id,
        sid,
        token: tokens.refreshToken,
        deviceInfo: deviceInfo ?? null,
        ipAddress: ipAddress ?? null,
        lastActiveAt: new Date(),
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // 30 days
      },
    });

    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      isNewCustomer,
      customer: this.sanitizeCustomer(customer),
    };
  }

  // ── RESEND OTP ────────────────────────────────────────────────────────────
  async resendOtp(phone: string) {
    return this.sendOtp({ phone });
  }

  // ── REFRESH TOKEN ─────────────────────────────────────────────────────────
  async refreshToken(refreshToken: string) {
    const tokenRecord = await this.prisma.customerRefreshToken.findUnique({
      where: { token: refreshToken },
      include: { customer: true },
    });

    if (!tokenRecord || tokenRecord.revokedAt || tokenRecord.expiresAt < new Date()) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    if (['deleted', 'suspended', 'deactivated'].includes(tokenRecord.customer.accountStatus)) {
      throw new UnauthorizedException('Account is not active');
    }

    // Rotate refresh token atomically while preserving sid & device metadata
    const consumed = await this.prisma.customerRefreshToken.deleteMany({ where: { token: refreshToken } });
    if (consumed.count !== 1) throw new UnauthorizedException('Refresh token already used');

    const sid = tokenRecord.sid || crypto.randomUUID();
    const tokenVersion = Number((tokenRecord.customer as any).tokenVersion ?? 0);
    const tokens = await this.generateTokens(
      tokenRecord.customer.id,
      tokenRecord.customer.phone,
      sid,
      tokenVersion,
    );

    await this.prisma.customerRefreshToken.create({
      data: {
        customerId: tokenRecord.customer.id,
        sid,
        token: tokens.refreshToken,
        deviceInfo: tokenRecord.deviceInfo ?? null,
        ipAddress: tokenRecord.ipAddress ?? null,
        lastActiveAt: new Date(),
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      },
    });

    return tokens;
  }

  // ── LOGOUT ────────────────────────────────────────────────────────────────
  async logout(customerId: string, refreshToken?: string, currentSid?: string | null) {
    let targetSid = currentSid || undefined;
    if (refreshToken) {
      const existing = await this.prisma.customerRefreshToken
        .findFirst({
          where: { customerId, token: refreshToken },
          select: { sid: true },
        })
        .catch(() => null);
      if (existing?.sid) targetSid = existing.sid;
      await this.prisma.customerRefreshToken.deleteMany({
        where: { customerId, token: refreshToken },
      });
    } else if (currentSid) {
      await this.prisma.customerRefreshToken.deleteMany({
        where: { customerId, sid: currentSid },
      });
    }

    if (targetSid) {
      await this.redisService?.revokeSid(targetSid, 1800).catch(() => {});
      this.redisService?.emitSessionRevoked({
        userId: customerId,
        sid: targetSid,
        reason: 'logout',
      });
    }
    return { message: 'Logged out successfully' };
  }

  // ── LOGOUT ALL ────────────────────────────────────────────────────────────
  async logoutAll(customerId: string) {
    const existing = await this.prisma.customerRefreshToken
      .findMany({ where: { customerId }, select: { sid: true } })
      .catch(() => []);
    await this.prisma.customerRefreshToken.deleteMany({ where: { customerId } });
    const updated = await this.prisma.customer
      .update({
        where: { id: customerId },
        data: { tokenVersion: { increment: 1 } },
        select: { tokenVersion: true },
      })
      .catch(() => null);
    if (updated?.tokenVersion !== undefined) {
      await this.redisService?.setUserTokenVersion(customerId, updated.tokenVersion).catch(() => {});
    }
    for (const row of existing) {
      if (row.sid) await this.redisService?.revokeSid(row.sid, 1800).catch(() => {});
    }
    this.redisService?.emitSessionRevoked({
      userId: customerId,
      all: true,
      reason: 'logout_all',
    });
    return { message: 'Logged out from all devices' };
  }

  // ── CURRENT CUSTOMER ──────────────────────────────────────────────────────
  async getMe(customerId: string) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      include: { settings: true },
    });
    if (!customer) throw new UnauthorizedException('Customer not found');
    return this.sanitizeCustomer(customer);
  }

  // ── HELPERS ───────────────────────────────────────────────────────────────
  private async generateTokens(
    customerId: string,
    phone: string,
    sid?: string,
    tokenVersion = 0,
  ) {
    const jti = crypto.randomUUID();
    const resolvedSid = sid || crypto.randomUUID();
    const payload = { sub: customerId, phone, jti, sid: resolvedSid, tv: tokenVersion };

    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync(payload, {
        secret: process.env.JWT_SECRET,
        expiresIn: (process.env.JWT_EXPIRES_IN ?? '15m') as any,
      }),
      this.jwtService.signAsync({ ...payload, type: 'refresh' }, {
        secret: process.env.JWT_REFRESH_SECRET,
        expiresIn: (process.env.JWT_REFRESH_EXPIRES_IN ?? '30d') as any,
      }),
    ]);

    return { accessToken, refreshToken };
  }

  private sanitizeCustomer(customer: any) {
    // Explicitly exclude fields that must never reach the client
    const {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      otp, otpExpiry, otpAttempts, refreshTokens,
      kyc,   // nested KYC object can contain docNumber — expose via dedicated /kyc endpoint
      ...safe
    } = customer;
    return safe;
  }
}
