import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  UnauthorizedException,
  ServiceUnavailableException,
  Optional,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
import { CompanionClientService } from '../companion-client/companion-client.service';
import { QA_TEST_OTP, isReservedTestOtp, isTestPhoneAllowlisted, isTestOtpAllowed } from '../../common/utils/otp-test.util';

@Injectable()
export class AccountService {
  constructor(
    private prisma: PrismaService,
    private companionClient: CompanionClientService,
    @Optional() private redisService?: RedisService,
  ) {}

  async getSettings(customerId: string) {
    let setting = await this.prisma.customerSetting.findUnique({
      where: { customerId },
    });
    if (!setting) {
      setting = await this.prisma.customerSetting.create({ data: { customerId } });
    }
    return {
      ...setting,
      appLanguage: setting.language ?? 'en',
    };
  }

  async updateSettings(customerId: string, data: any) {
    const cleanData: Record<string, unknown> = {};
    if (typeof data.language === 'string') cleanData.language = data.language;
    if (typeof data.bookingNotifications === 'boolean') cleanData.bookingNotifications = data.bookingNotifications;
    if (typeof data.chatNotifications === 'boolean') cleanData.chatNotifications = data.chatNotifications;
    if (typeof data.marketingNotifications === 'boolean') cleanData.marketingNotifications = data.marketingNotifications;
    if (typeof data.safetyNotifications === 'boolean') cleanData.safetyNotifications = data.safetyNotifications;
    if (typeof data.walletNotifications === 'boolean') cleanData.walletNotifications = data.walletNotifications;
    if (typeof data.appLockEnabled === 'boolean') cleanData.appLockEnabled = data.appLockEnabled;
    if (typeof data.isIncognito === 'boolean') cleanData.isIncognito = data.isIncognito;
    if (typeof data.locationSharingEnabled === 'boolean') cleanData.locationSharingEnabled = data.locationSharingEnabled;
    if (typeof data.locationEnabled === 'boolean' && cleanData.locationSharingEnabled === undefined) {
      cleanData.locationSharingEnabled = data.locationEnabled;
    }

    const updated = await this.prisma.customerSetting.upsert({
      where: { customerId },
      create: { customerId, ...cleanData },
      update: cleanData,
    });
    return {
      ...updated,
      appLanguage: updated.language ?? 'en',
    };
  }

  async getActiveSessions(customerId: string, currentSid?: string | null) {
    const tokens = await this.prisma.customerRefreshToken.findMany({
      where: { customerId, revokedAt: null },
      select: {
        id: true,
        sid: true,
        deviceInfo: true,
        ipAddress: true,
        createdAt: true,
        lastActiveAt: true,
        expiresAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });
    return tokens.map((token, idx) => ({
      ...token,
      isCurrent: currentSid ? token.sid === currentSid : idx === 0,
    }));
  }

  async revokeSession(customerId: string, sessionId: string, currentSid?: string | null) {
    if (sessionId === 'others') {
      const keepSession = currentSid
        ? await this.prisma.customerRefreshToken.findFirst({
            where: { customerId, sid: currentSid },
            select: { id: true, sid: true },
          })
        : await this.prisma.customerRefreshToken.findFirst({
            where: { customerId },
            orderBy: { createdAt: 'desc' },
            select: { id: true, sid: true },
          });
      const toRevoke = await this.prisma.customerRefreshToken.findMany({
        where: keepSession ? { customerId, id: { not: keepSession.id } } : { customerId },
        select: { id: true, sid: true },
      });
      await this.prisma.customerRefreshToken.deleteMany({
        where: keepSession ? { customerId, id: { not: keepSession.id } } : { customerId },
      });
      for (const row of toRevoke) {
        if (row.sid) {
          await this.redisService?.revokeSid(row.sid, 1800).catch(() => {});
          this.redisService?.emitSessionRevoked({
            userId: customerId,
            sid: row.sid,
            reason: 'revoked_by_other_device',
          });
        }
      }
      return { message: 'All other device sessions revoked', revokedCount: toRevoke.length };
    }

    const target = await this.prisma.customerRefreshToken.findFirst({
      where: {
        customerId,
        OR: [{ id: sessionId }, { sid: sessionId }],
      },
      select: { id: true, sid: true },
    });
    if (target) {
      await this.prisma.customerRefreshToken.deleteMany({
        where: { id: target.id, customerId },
      });
      if (target.sid) {
        await this.redisService?.revokeSid(target.sid, 1800).catch(() => {});
        this.redisService?.emitSessionRevoked({
          userId: customerId,
          sid: target.sid,
          reason: 'revoked_by_user',
        });
      }
    }
    return { message: 'Session revoked' };
  }

  async blockUser(customerId: string, blockedId: string) {
    await this.prisma.customerBlock.upsert({
      where: { blockerId_blockedId: { blockerId: customerId, blockedId } },
      create: { blockerId: customerId, blockedId },
      update: {},
    });
    return { message: 'User blocked' };
  }

  async unblockUser(customerId: string, blockedId: string) {
    await this.prisma.customerBlock.deleteMany({
      where: { blockerId: customerId, blockedId },
    });
    return { message: 'User unblocked' };
  }

  async getBlockedUsers(customerId: string) {
    const blocks = await this.prisma.customerBlock.findMany({
      where: { blockerId: customerId },
      orderBy: { createdAt: 'desc' },
    });
    return Promise.all(
      blocks.map(async (b) => {
        let name = 'CoBuddy Companion';
        try {
          const comp = await this.companionClient.getCompanionById(b.blockedId).catch(() => null);
          if (comp?.name) name = comp.name;
        } catch {
          // ignore
        }
        return {
          id: b.blockedId,
          name,
          blockedAt: b.createdAt,
        };
      }),
    );
  }

  async deactivateAccount(customerId: string) {
    const existing = await this.prisma.customerRefreshToken
      .findMany({ where: { customerId }, select: { sid: true } })
      .catch(() => []);
    const updated = await this.prisma.customer.update({
      where: { id: customerId },
      data: { accountStatus: 'deactivated', tokenVersion: { increment: 1 } },
      select: { tokenVersion: true },
    });
    await this.prisma.customerRefreshToken.deleteMany({ where: { customerId } });
    await this.redisService?.setUserTokenVersion(customerId, updated.tokenVersion).catch(() => {});
    for (const row of existing) {
      if (row.sid) await this.redisService?.revokeSid(row.sid, 1800).catch(() => {});
    }
    this.redisService?.emitSessionRevoked({
      userId: customerId,
      all: true,
      reason: 'account_deactivated',
    });
    return { message: 'Account deactivated successfully' };
  }

  async deleteAccount(customerId: string) {
    const customer = await this.prisma.customer.findUnique({ where: { id: customerId } });
    if (!customer) throw new NotFoundException('Customer not found');

    // Permanently purge customer and cascade all related records (bookings, sessions, kyc, etc.)
    await this.prisma.customer.delete({
      where: { id: customerId },
    });
    this.redisService?.emitSessionRevoked({
      userId: customerId,
      all: true,
      reason: 'account_deleted',
    });
    return { success: true, message: 'Account and all associated personal data have been permanently deleted.' };
  }

  async getNotificationPreferences(customerId: string) {
    const setting = await this.getSettings(customerId);
    return {
      bookings: setting.bookingNotifications ?? true,
      messages: setting.chatNotifications ?? true,
      promotions: setting.marketingNotifications ?? false,
      safety: setting.safetyNotifications ?? true,
      system: true,
      // Detailed toggles
      bookingPush: setting.bookingNotifications ?? true,
      bookingReminders: setting.bookingNotifications ?? true,
      bookingEmail: setting.bookingNotifications ?? true,
      chatPush: setting.chatNotifications ?? true,
      walletAlerts: setting.walletNotifications ?? true,
      reviewPush: setting.bookingNotifications ?? true,
      promoPush: setting.marketingNotifications ?? false,
      sosAlerts: true,
    };
  }

  async updateNotificationPreferences(customerId: string, prefs: any) {
    const existing = await this.getSettings(customerId);
    const nextBooking =
      prefs.bookings ?? prefs.bookingPush ?? prefs.bookingReminders ?? existing.bookingNotifications ?? true;
    const nextChat = prefs.messages ?? prefs.chatPush ?? existing.chatNotifications ?? true;
    const nextPromo = prefs.promotions ?? prefs.promoPush ?? existing.marketingNotifications ?? false;
    const nextWallet = prefs.walletAlerts ?? existing.walletNotifications ?? true;

    await this.prisma.customerSetting.update({
      where: { customerId },
      data: {
        bookingNotifications: nextBooking,
        chatNotifications: nextChat,
        marketingNotifications: nextPromo,
        walletNotifications: nextWallet,
        safetyNotifications: existing.safetyNotifications ?? true,
      },
    });
    return this.getNotificationPreferences(customerId);
  }

  async requestDataExport(customerId: string) {
    const [customer, setting, bookingsCount, transactionsCount] = await Promise.all([
      this.prisma.customer.findUnique({
        where: { id: customerId },
        select: { id: true, name: true, phone: true, city: true, gender: true, age: true, kycStatus: true, createdAt: true },
      }),
      this.getSettings(customerId),
      this.prisma.customerBooking.count({ where: { customerId } }),
      this.prisma.customerTransaction.count({ where: { customerId } }),
    ]);
    if (!customer) throw new NotFoundException('Customer not found');
    return {
      success: true,
      exportedAt: new Date().toISOString(),
      message: 'Account data summary prepared.',
      archive: {
        profile: customer,
        settings: setting,
        stats: { bookingsCount, transactionsCount },
      },
    };
  }

  async getLanguages(customerId: string) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      select: { spokenLanguages: true },
    });
    const setting = await this.getSettings(customerId);
    return {
      appLanguage: setting.language ?? 'en',
      spokenLanguages: customer?.spokenLanguages ?? ['English', 'Hindi'],
    };
  }

  async updateLanguages(customerId: string, data: { appLanguage?: string; spokenLanguages?: string[] }) {
    if (data.appLanguage) {
      await this.prisma.customerSetting.update({
        where: { customerId },
        data: { language: data.appLanguage },
      });
    }
    if (data.spokenLanguages) {
      await this.prisma.customer.update({
        where: { id: customerId },
        data: { spokenLanguages: data.spokenLanguages },
      });
    }
    return { success: true, message: 'Language preferences updated' };
  }

  async getAccountStatus(customerId: string) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      select: {
        id: true,
        phone: true,
        accountStatus: true,
        kycStatus: true,
        isOnboardingComplete: true,
      },
    });
    if (!customer) throw new NotFoundException('Customer not found');

    const adminUrl = process.env.ADMIN_API_URL?.replace(/\/+$/, '');
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    let moderationState: any = null;
    if (adminUrl && secret && typeof fetch === 'function') {
      try {
        const res = await fetch(
          `${adminUrl}/api/internal/moderation/account-state/CUSTOMER/${encodeURIComponent(customerId)}`,
          {
            headers: { 'x-internal-service-key': secret },
            signal: AbortSignal.timeout(5000),
          },
        );
        if (res.ok) moderationState = await res.json();
      } catch {
        moderationState = null;
      }
    }

    const latestPolicyNotif = this.prisma.customerNotification?.findFirst
      ? await this.prisma.customerNotification
          .findFirst({
            where: {
              customerId,
              OR: [
                { category: 'policy' },
                { route: 'PolicyViolationNoticeScreen' },
                { route: 'AccountSuspendedScreen' },
              ],
            },
            orderBy: { createdAt: 'desc' },
          })
          .catch(() => null)
      : null;

    const effectiveStatus = customer.accountStatus;

    const policyViolation = moderationState?.policyViolation
      ? moderationState.policyViolation
      : latestPolicyNotif &&
          (latestPolicyNotif.category === 'policy' ||
            latestPolicyNotif.route === 'PolicyViolationNoticeScreen')
        ? {
            id: latestPolicyNotif.id,
            referenceCode: `POL-${latestPolicyNotif.id.slice(0, 8).toUpperCase()}`,
            category: latestPolicyNotif.title || 'Policy Notice',
            description: latestPolicyNotif.description,
            issuedAt: latestPolicyNotif.createdAt?.toISOString?.() || new Date().toISOString(),
            acknowledged: Boolean(latestPolicyNotif.isRead),
          }
        : null;

    return {
      accountStatus: effectiveStatus,
      kycStatus: customer.kycStatus,
      reason:
        moderationState?.activeBan?.reason ||
        (effectiveStatus === 'suspended' ? latestPolicyNotif?.description : null) ||
        null,
      reviewStatus: moderationState?.latestAppeal?.status || null,
      appealEligible: effectiveStatus === 'suspended' || effectiveStatus === 'deactivated',
      latestAppeal: moderationState?.latestAppeal || null,
      policyViolation,
    };
  }

  async acknowledgePolicyViolation(customerId: string, violationId: string) {
    if (!violationId?.trim()) {
      throw new BadRequestException('Violation notice ID is required.');
    }
    const adminUrl = process.env.ADMIN_API_URL?.replace(/\/+$/, '');
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    let adminResult: any = null;
    if (adminUrl && secret && typeof fetch === 'function') {
      try {
        const res = await fetch(`${adminUrl}/api/internal/moderation/violations/acknowledge`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-service-key': secret,
          },
          body: JSON.stringify({
            userId: customerId,
            userType: 'CUSTOMER',
            violationId,
          }),
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) adminResult = await res.json();
      } catch {
        adminResult = null;
      }
    }

    if (this.prisma.customerNotification?.updateMany) {
      await this.prisma.customerNotification
        .updateMany({
          where: { id: violationId, customerId },
          data: { isRead: true },
        })
        .catch(() => {});
    }

    return {
      success: true,
      violationId,
      acknowledgedAt: adminResult?.acknowledgedAt || new Date().toISOString(),
    };
  }

  async submitReactivationRequest(data: {
    customerId?: string;
    phone?: string;
    email?: string;
    reason?: string;
    details?: string;
  }) {
    const adminUrl = process.env.ADMIN_API_URL?.replace(/\/+$/, '');
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!adminUrl || !secret || !data.customerId || typeof fetch !== 'function') {
      throw new ServiceUnavailableException(
        'Reactivation review is not connected. No request was recorded.',
      );
    }

    const reason = String(data.reason || '').trim();
    if (reason.length < 5) {
      throw new BadRequestException('Please provide a clear reason (at least 5 characters) for your request.');
    }

    const customer = await this.prisma.customer.findUnique({
      where: { id: data.customerId },
      select: { id: true, phone: true, accountStatus: true },
    });
    if (!customer) throw new NotFoundException('Customer not found');
    if (customer.accountStatus === 'active') {
      throw new BadRequestException('Your account is already active and does not require reactivation.');
    }

    let response: Response;
    try {
      response = await fetch(`${adminUrl}/api/internal/moderation/appeals`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-service-key': secret,
        },
        body: JSON.stringify({
          userId: customer.id,
          userType: 'CUSTOMER',
          reason,
          details: data.details,
          phone: customer.phone || data.phone,
        }),
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw new ServiceUnavailableException(
        'Reactivation review is temporarily unavailable. No request was recorded.',
      );
    }

    const payload = await response.json().catch(() => ({}));
    if (response.status === 409) {
      throw new ConflictException({
        statusCode: 409,
        code: 'APPEAL_ALREADY_PENDING',
        message: payload?.message || 'An appeal or reactivation request is already pending review.',
        appealId: payload?.appealId,
        referenceCode: payload?.referenceCode,
        status: payload?.status || 'OPEN',
      });
    }
    if (!response.ok) {
      if (response.status >= 400 && response.status < 500) {
        throw new BadRequestException(payload?.message || 'Reactivation request was rejected.');
      }
      throw new ServiceUnavailableException(
        'Reactivation review is temporarily unavailable. No request was recorded.',
      );
    }

    return {
      success: true,
      appealId: payload?.appealId,
      referenceCode: payload?.referenceCode,
      status: payload?.status || 'OPEN',
      createdAt: payload?.createdAt || new Date().toISOString(),
      message: payload?.message || 'Your reactivation request has been submitted for Trust & Safety review.',
    };
  }

  // ── CHANGE MOBILE NUMBER (2-STEP OTP VERIFICATION) ────────────────────────
  async requestChangeMobileOtp(customerId: string, oldPhone: string, newPhone: string) {
    const customer = await this.prisma.customer.findUnique({ where: { id: customerId } });
    if (!customer) throw new NotFoundException('Customer not found');
    if (customer.phone !== oldPhone) {
      throw new NotFoundException('Old phone number does not match current registered account number');
    }
    if (oldPhone === newPhone) throw new BadRequestException('The new number must differ from the current number');

    const existingNew = await this.prisma.customer.findUnique({ where: { phone: newPhone } });
    if (existingNew && existingNew.id !== customerId) {
      throw new BadRequestException('New phone number is already registered to another account');
    }

    const qaNumbersAllowed = isTestPhoneAllowlisted(oldPhone) && isTestPhoneAllowlisted(newPhone);
    if (!qaNumbersAllowed) {
      throw new ServiceUnavailableException(
        'SMS delivery is not integrated. No OTP was generated or sent for this number change.',
      );
    }

    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    const qaOtpHash = await bcrypt.hash(QA_TEST_OTP, 10);
    await this.prisma.customerOtp.deleteMany({ where: { phone: { in: [oldPhone, newPhone] } } });
    await this.prisma.customerOtp.createMany({
      data: [
        { phone: oldPhone, otp: qaOtpHash, expiresAt },
        { phone: newPhone, otp: qaOtpHash, expiresAt },
      ],
    });

    return {
      success: true,
      message: 'QA OTP records prepared for allowlisted numbers; no SMS was sent.',
    };
  }

  async verifyChangeMobile(customerId: string, oldPhone: string, newPhone: string, oldOtp: string, newOtp: string) {
    const customer = await this.prisma.customer.findUnique({ where: { id: customerId } });
    if (!customer || customer.phone !== oldPhone) {
      throw new NotFoundException('Current account number mismatch');
    }
    if (oldPhone === newPhone) throw new BadRequestException('The new number must differ from the current number');

    const existingNew = await this.prisma.customer.findUnique({ where: { phone: newPhone } });
    if (existingNew && existingNew.id !== customerId) {
      throw new BadRequestException('New phone number is already registered to another account');
    }

    if (isReservedTestOtp(oldOtp) && !isTestOtpAllowed(oldPhone, oldOtp)) {
      throw new UnauthorizedException('Invalid OTP for old phone number');
    }
    if (isReservedTestOtp(newOtp) && !isTestOtpAllowed(newPhone, newOtp)) {
      throw new UnauthorizedException('Invalid OTP for new phone number');
    }

    const [oldRecord, newRecord] = await Promise.all([
      this.prisma.customerOtp.findFirst({ where: { phone: oldPhone }, orderBy: { createdAt: 'desc' } }),
      this.prisma.customerOtp.findFirst({ where: { phone: newPhone }, orderBy: { createdAt: 'desc' } }),
    ]);
    const maxAttempts = Number.parseInt(process.env.OTP_MAX_ATTEMPTS ?? '5', 10);
    if (!oldRecord || oldRecord.expiresAt < new Date() || oldRecord.attempts >= maxAttempts) {
      throw new BadRequestException('Invalid, expired, or locked OTP for old phone number');
    }
    if (!newRecord || newRecord.expiresAt < new Date() || newRecord.attempts >= maxAttempts) {
      throw new BadRequestException('Invalid, expired, or locked OTP for new phone number');
    }

    const matches = async (stored: string, submitted: string) =>
      /^\$2[aby]\$/.test(stored) ? bcrypt.compare(submitted, stored) : stored === submitted;
    const [oldMatches, newMatches] = await Promise.all([
      matches(oldRecord.otp, oldOtp),
      matches(newRecord.otp, newOtp),
    ]);
    if (!oldMatches || !newMatches) {
      await Promise.all([
        ...(!oldMatches ? [this.prisma.customerOtp.update({ where: { id: oldRecord.id }, data: { attempts: { increment: 1 } } })] : []),
        ...(!newMatches ? [this.prisma.customerOtp.update({ where: { id: newRecord.id }, data: { attempts: { increment: 1 } } })] : []),
      ]);
      throw new UnauthorizedException('Invalid OTP for mobile number change');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.customer.update({ where: { id: customerId }, data: { phone: newPhone } });
      await tx.customerOtp.deleteMany({ where: { phone: { in: [oldPhone, newPhone] } } });
    });

    return {
      success: true,
      message: 'Mobile number updated successfully',
      newPhone,
    };
  }
}
