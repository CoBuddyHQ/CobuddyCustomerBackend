import * as crypto from 'crypto';
import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
  Logger,
  Optional,
  Inject,
  forwardRef,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CompanionClientService } from '../companion-client/companion-client.service';
import { BookingService } from '../booking/booking.service';
import { ChatGateway } from '../chat/chat.gateway';
import { FcmService } from '../notifications/fcm.service';
import { PaymentService, TEST_MODE_BANNER } from '../payment/payment.service';

export type SessionExtensionStatus =
  | 'PENDING'
  | 'ACCEPTED'
  | 'DECLINED'
  | 'EXPIRED'
  | 'PAYMENT_PENDING'
  | 'PAID'
  | 'CANCELLED'
  | 'FAILED';

export const ACTIVE_EXTENSION_STATUSES: SessionExtensionStatus[] = [
  'PENDING',
  'ACCEPTED',
  'PAYMENT_PENDING',
];

export const COMPANION_RESPONSE_WINDOW_MS = 2 * 60 * 1000; // 2 minutes
export const PAYMENT_WINDOW_MS = 5 * 60 * 1000; // 5 minutes after companion accepts
const PLATFORM_FEE_FRACTION = 0.15;
const TAX_FRACTION = 0.18;

@Injectable()
export class SessionExtensionService {
  private readonly logger = new Logger(SessionExtensionService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly companionClient?: CompanionClientService,
    @Optional() private readonly bookingService?: BookingService,
    @Optional() private readonly chatGateway?: ChatGateway,
    @Optional() private readonly fcmService?: FcmService,
    @Optional()
    @Inject(forwardRef(() => PaymentService))
    private readonly paymentService?: PaymentService,
  ) {}

  private isLiveSessionStatus(status?: string | null): boolean {
    return ['active', 'extending', 'in_progress', 'started'].includes(
      String(status || '').toLowerCase(),
    );
  }

  private isTestMode(): boolean {
    const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
    const allowLive =
      process.env.ALLOW_LIVE_PAYMENTS === 'true' &&
      process.env.NODE_ENV === 'production';
    return !(keyId.startsWith('rzp_live_') && allowLive);
  }

  private validateExtraMinutes(extraMinutes: unknown): number {
    const mins = Number(extraMinutes);
    if (!Number.isInteger(mins) || mins < 15 || mins > 180 || mins % 15 !== 0) {
      throw new BadRequestException(
        'Extension duration must be a multiple of 15 minutes between 15 and 180 minutes.',
      );
    }
    return mins;
  }

  public computeAuthoritativeEndsAt(session: any): Date | null {
    if (session?.endsAt) {
      const explicit = new Date(session.endsAt);
      if (Number.isFinite(explicit.getTime())) return explicit;
    }
    const startedRaw = session?.checkInTime || session?.createdAt;
    if (!startedRaw) return null;
    const started = new Date(startedRaw);
    if (!Number.isFinite(started.getTime())) return null;
    const totalMinutes = Number(
      session?.totalMinutes ??
        (session?.booking?.durationHours
          ? Math.round(Number(session.booking.durationHours) * 60)
          : 60),
    );
    if (!Number.isFinite(totalMinutes) || totalMinutes <= 0) return null;
    return new Date(started.getTime() + totalMinutes * 60_000);
  }

  private appendAudit(existing: unknown, event: string, actor: string, meta?: Record<string, any>) {
    const list = Array.isArray(existing) ? [...existing] : [];
    list.push({
      event,
      actor,
      at: new Date().toISOString(),
      ...(meta || {}),
    });
    return list.slice(-50);
  }

  private async resolveFeeFractions(): Promise<{ feeFraction: number; taxFraction: number }> {
    const bundle = await this.companionClient?.getMasterDataBundle?.().catch(() => null);
    const feePct = Number(
      bundle?.systemConfig?.commission?.platformFeePercentage ??
        bundle?.defaults?.platformFeePercent,
    );
    const taxPct = Number(
      bundle?.systemConfig?.commission?.taxPercentage ??
        bundle?.defaults?.taxPercent,
    );
    return {
      feeFraction: Number.isFinite(feePct) && feePct >= 0 && feePct <= 50 ? feePct / 100 : PLATFORM_FEE_FRACTION,
      taxFraction: Number.isFinite(taxPct) && taxPct >= 0 && taxPct <= 50 ? taxPct / 100 : TAX_FRACTION,
    };
  }

  public computeExtensionPricing(
    hourlyRate: number,
    extraMinutes: number,
    feeFraction = PLATFORM_FEE_FRACTION,
    taxFraction = TAX_FRACTION,
  ) {
    const rate = Number.isFinite(hourlyRate) && hourlyRate > 0 ? hourlyRate : 500;
    const priceAmount = Math.max(1, Math.round(rate * (extraMinutes / 60)));
    const platformFee = Math.round(priceAmount * feeFraction);
    const taxAmount = Math.round(priceAmount * taxFraction);
    const totalPayable = priceAmount + platformFee + taxAmount;
    const companionEarning = priceAmount;
    return {
      hourlyRate: rate,
      priceAmount,
      platformFee,
      taxAmount,
      totalPayable,
      companionEarning,
      currency: 'INR',
    };
  }

  private formatExtension(ext: any) {
    if (!ext) return null;
    return {
      id: ext.id,
      sessionId: ext.sessionId,
      bookingId: ext.bookingId,
      customerId: ext.customerId,
      companionId: ext.companionId,
      extraMinutes: ext.extraMinutes,
      hourlyRate: Number(ext.hourlyRate),
      priceAmount: Number(ext.priceAmount),
      platformFee: Number(ext.platformFee ?? 0),
      taxAmount: Number(ext.taxAmount ?? 0),
      totalPayable: Number(ext.totalPayable),
      companionEarning: Number(ext.companionEarning),
      currency: ext.currency || 'INR',
      status: ext.status,
      currentEndTime: ext.currentEndTime?.toISOString?.() ?? ext.currentEndTime,
      proposedEndTime: ext.proposedEndTime?.toISOString?.() ?? ext.proposedEndTime,
      paymentMethod: ext.paymentMethod ?? null,
      orderId: ext.orderId ?? null,
      paymentId: ext.paymentId ?? null,
      creditBucket: ext.creditBucket ?? null,
      isTestMode: Boolean(ext.isTestMode),
      testModeLabel: ext.isTestMode ? TEST_MODE_BANNER : null,
      declineReason: ext.declineReason ?? null,
      expiresAt: ext.expiresAt?.toISOString?.() ?? ext.expiresAt,
      respondedAt: ext.respondedAt?.toISOString?.() ?? ext.respondedAt ?? null,
      settledAt: ext.settledAt?.toISOString?.() ?? ext.settledAt ?? null,
      version: Number(ext.version ?? 1),
      createdAt: ext.createdAt?.toISOString?.() ?? ext.createdAt,
      updatedAt: ext.updatedAt?.toISOString?.() ?? ext.updatedAt,
    };
  }

  private formatSessionClockPayload(session: any) {
    const endsAt = this.computeAuthoritativeEndsAt(session);
    const totalMinutes = Number(
      session?.totalMinutes ??
        (session?.booking?.durationHours
          ? Math.round(Number(session.booking.durationHours) * 60)
          : 60),
    );
    const extensionMinutes = Math.max(0, Number(session?.extensionMinutes ?? 0));
    return {
      sessionId: session.id,
      bookingId: session.bookingId,
      status: session.status,
      startedAt: (session.checkInTime || session.createdAt)?.toISOString?.() ?? null,
      endsAt: endsAt?.toISOString() ?? null,
      durationMinutes: totalMinutes,
      baseDurationMinutes: Math.max(0, totalMinutes - extensionMinutes),
      extensionMinutes,
      version: Number(session.version ?? 0),
      serverTime: new Date().toISOString(),
    };
  }

  private async expireOverdueExtensions(sessionId: string): Promise<void> {
    if (!this.prisma.customerSessionExtension?.findMany) return;
    const now = new Date();
    const overdue = await this.prisma.customerSessionExtension.findMany({
      where: {
        sessionId,
        status: { in: ['PENDING', 'ACCEPTED', 'PAYMENT_PENDING'] },
        expiresAt: { lte: now },
      },
    });
    for (const row of overdue) {
      const updated = await this.prisma.customerSessionExtension.updateMany({
        where: { id: row.id, status: row.status, expiresAt: { lte: now } },
        data: {
          status: 'EXPIRED',
          version: { increment: 1 },
          auditLog: this.appendAudit(row.auditLog, 'EXPIRED', 'SYSTEM'),
        },
      });
      if (updated.count > 0) {
        const latest = { ...row, status: 'EXPIRED', version: Number(row.version ?? 1) + 1 };
        const formatted = this.formatExtension(latest);
        this.chatGateway?.emitSessionExtensionUpdated(row.bookingId, row.customerId, {
          extension: formatted,
        });
        void this.companionClient
          ?.notifySessionExtension?.(row.bookingId, {
            extensionId: row.id,
            status: 'EXPIRED',
            extraMinutes: row.extraMinutes,
            priceAmount: row.priceAmount,
            companionEarning: row.companionEarning,
            currentEndTime: formatted!.currentEndTime,
            proposedEndTime: formatted!.proposedEndTime,
            expiresAt: formatted!.expiresAt,
            customerId: row.customerId,
            event: 'expired',
          })
          .catch(() => {});
      }
    }
  }

  async expireOpenExtensionsForBooking(bookingId: string, reason = 'session_ended'): Promise<void> {
    if (!this.prisma.customerSessionExtension?.findMany) return;
    const open = await this.prisma.customerSessionExtension.findMany({
      where: {
        bookingId,
        status: { in: ['PENDING', 'ACCEPTED', 'PAYMENT_PENDING', 'FAILED'] },
      },
    });
    for (const row of open) {
      const claimed = await this.prisma.customerSessionExtension.updateMany({
        where: {
          id: row.id,
          status: { in: ['PENDING', 'ACCEPTED', 'PAYMENT_PENDING', 'FAILED'] },
        },
        data: {
          status: 'EXPIRED',
          declineReason: reason,
          version: { increment: 1 },
          auditLog: this.appendAudit(row.auditLog, 'SESSION_ENDED_EXPIRED', 'SYSTEM', { reason }),
        },
      });
      if (claimed.count > 0) {
        const formatted = this.formatExtension({
          ...row,
          status: 'EXPIRED',
          declineReason: reason,
          version: Number(row.version ?? 1) + 1,
        });
        this.chatGateway?.emitSessionExtensionUpdated(row.bookingId, row.customerId, {
          extension: formatted,
        });
        void this.companionClient
          ?.notifySessionExtension?.(row.bookingId, {
            extensionId: row.id,
            status: 'EXPIRED',
            extraMinutes: row.extraMinutes,
            priceAmount: row.priceAmount,
            companionEarning: row.companionEarning,
            currentEndTime: formatted!.currentEndTime,
            proposedEndTime: formatted!.proposedEndTime,
            expiresAt: formatted!.expiresAt,
            customerId: row.customerId,
            declineReason: reason,
            event: 'expired',
          })
          .catch(() => {});
      }
    }
  }

  private async findOwnedSession(customerId: string, sessionId: string) {
    const session = await this.prisma.customerSession.findFirst({
      where: {
        OR: [{ id: sessionId }, { bookingId: sessionId }],
        customerId,
      },
      include: { booking: true },
    });
    if (!session) throw new NotFoundException('Session not found');
    return session;
  }

  async quoteExtension(customerId: string, sessionId: string, extraMinutesRaw: number) {
    const extraMinutes = this.validateExtraMinutes(extraMinutesRaw);
    const session = await this.findOwnedSession(customerId, sessionId);
    if (!this.isLiveSessionStatus(session.status)) {
      throw new ConflictException('Only an active session can be extended.');
    }
    const currentEnd = this.computeAuthoritativeEndsAt(session);
    if (!currentEnd) {
      throw new ConflictException('Session end time is not confirmed yet.');
    }
    const baseMs = Math.max(currentEnd.getTime(), Date.now());
    const proposedEnd = new Date(baseMs + extraMinutes * 60_000);
    const { feeFraction, taxFraction } = await this.resolveFeeFractions();
    const hourlyRate = Number(session.booking?.baseRate || 500);
    const pricing = this.computeExtensionPricing(hourlyRate, extraMinutes, feeFraction, taxFraction);
    const isTestMode = this.isTestMode();

    return {
      sessionId: session.id,
      bookingId: session.bookingId,
      extraMinutes,
      currentEndTime: currentEnd.toISOString(),
      proposedEndTime: proposedEnd.toISOString(),
      ...pricing,
      isTestMode,
      testModeLabel: isTestMode ? TEST_MODE_BANNER : null,
      serverTime: new Date().toISOString(),
    };
  }

  async createExtensionRequest(
    customerId: string,
    sessionId: string,
    extraMinutesRaw: number,
    idempotencyKey?: string,
  ) {
    const extraMinutes = this.validateExtraMinutes(extraMinutesRaw);
    const session = await this.findOwnedSession(customerId, sessionId);
    if (!this.isLiveSessionStatus(session.status)) {
      throw new ConflictException('Cannot request an extension after a session has ended or before it starts.');
    }
    const bookingStatus = String(session.booking?.status || '').toLowerCase();
    if (['completed', 'cancelled', 'expired', 'declined', 'no_show'].includes(bookingStatus)) {
      throw new ConflictException('Cannot extend a closed booking.');
    }

    await this.expireOverdueExtensions(session.id);

    const cleanKey = idempotencyKey?.trim() || null;
    if (cleanKey && this.prisma.customerSessionExtension?.findUnique) {
      const existingByKey = await this.prisma.customerSessionExtension.findUnique({
        where: { idempotencyKey: cleanKey },
      });
      if (existingByKey) {
        if (existingByKey.customerId !== customerId || existingByKey.sessionId !== session.id) {
          throw new ConflictException('Idempotency key belongs to another request.');
        }
        return {
          extension: this.formatExtension(existingByKey),
          session: this.formatSessionClockPayload(session),
          duplicate: true,
          serverTime: new Date().toISOString(),
        };
      }
    }

    const activeExisting = await this.prisma.customerSessionExtension.findFirst({
      where: {
        sessionId: session.id,
        status: { in: ACTIVE_EXTENSION_STATUSES },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (activeExisting) {
      throw new ConflictException(
        'An extension request is already in progress for this session. Complete or cancel it before creating another.',
      );
    }

    const currentEnd = this.computeAuthoritativeEndsAt(session);
    if (!currentEnd) {
      throw new ConflictException('Authoritative session end time is unavailable.');
    }
    const baseMs = Math.max(currentEnd.getTime(), Date.now());
    const proposedEnd = new Date(baseMs + extraMinutes * 60_000);
    const { feeFraction, taxFraction } = await this.resolveFeeFractions();
    const hourlyRate = Number(session.booking?.baseRate || 500);
    const pricing = this.computeExtensionPricing(hourlyRate, extraMinutes, feeFraction, taxFraction);
    const expiresAt = new Date(Date.now() + COMPANION_RESPONSE_WINDOW_MS);
    const isTestMode = this.isTestMode();

    const customer = await this.prisma.customer
      ?.findUnique?.({ where: { id: customerId }, select: { name: true } })
      ?.catch?.(() => null);
    const rawName = String(customer?.name || 'Customer').trim();
    const initials = rawName
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => `${part[0].toUpperCase()}.`)
      .join('');

    const created = await this.prisma.customerSessionExtension.create({
      data: {
        sessionId: session.id,
        bookingId: session.bookingId,
        customerId,
        companionId: session.companionId,
        extraMinutes,
        hourlyRate: pricing.hourlyRate,
        priceAmount: pricing.priceAmount,
        platformFee: pricing.platformFee,
        taxAmount: pricing.taxAmount,
        totalPayable: pricing.totalPayable,
        companionEarning: pricing.companionEarning,
        currency: 'INR',
        status: 'PENDING',
        currentEndTime: currentEnd,
        proposedEndTime: proposedEnd,
        idempotencyKey: cleanKey,
        isTestMode,
        expiresAt,
        version: 1,
        auditLog: this.appendAudit([], 'REQUESTED', `CUSTOMER:${customerId}`, {
          extraMinutes,
          totalPayable: pricing.totalPayable,
        }),
      },
    });

    const formatted = this.formatExtension(created)!;

    // Emit to Customer room immediately (timer intentionally unchanged!)
    this.chatGateway?.emitSessionExtensionUpdated(session.bookingId, customerId, {
      extension: formatted,
      session: this.formatSessionClockPayload(session),
    });

    // Notify Companion Backend (non-blocking fallback; Companion also recovers on poll/reconnect)
    const relayRes = await this.companionClient
      ?.notifySessionExtension?.(session.bookingId, {
        extensionId: created.id,
        status: 'PENDING',
        extraMinutes,
        priceAmount: pricing.priceAmount,
        companionEarning: pricing.companionEarning,
        currentEndTime: formatted.currentEndTime,
        proposedEndTime: formatted.proposedEndTime,
        expiresAt: formatted.expiresAt,
        customerId,
        customerInitials: initials || 'C.',
        event: 'requested',
      })
      .catch(() => ({ synced: false }));

    return {
      extension: formatted,
      session: this.formatSessionClockPayload(session),
      companionNotified: Boolean(relayRes?.synced),
      serverTime: new Date().toISOString(),
    };
  }

  async listSessionExtensions(customerId: string, sessionId: string) {
    const session = await this.findOwnedSession(customerId, sessionId);
    await this.expireOverdueExtensions(session.id);

    const rows = await this.prisma.customerSessionExtension.findMany({
      where: { sessionId: session.id },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    const formattedList = rows.map((r) => this.formatExtension(r));
    const activeExtension =
      formattedList.find((r) =>
        r && ['PENDING', 'ACCEPTED', 'PAYMENT_PENDING', 'FAILED'].includes(r.status),
      ) ?? null;

    return {
      serverTime: new Date().toISOString(),
      session: this.formatSessionClockPayload(session),
      activeExtension,
      extensions: formattedList,
    };
  }

  async cancelExtensionRequest(customerId: string, sessionId: string, extId: string) {
    const session = await this.findOwnedSession(customerId, sessionId);
    const existing = await this.prisma.customerSessionExtension.findFirst({
      where: { id: extId, sessionId: session.id, customerId },
    });
    if (!existing) throw new NotFoundException('Extension request not found.');
    if (existing.status === 'PAID') {
      throw new ConflictException('Paid extensions cannot be cancelled.');
    }
    if (['CANCELLED', 'DECLINED', 'EXPIRED'].includes(existing.status)) {
      return {
        extension: this.formatExtension(existing),
        session: this.formatSessionClockPayload(session),
        serverTime: new Date().toISOString(),
      };
    }

    const claimed = await this.prisma.customerSessionExtension.updateMany({
      where: {
        id: extId,
        customerId,
        status: { in: ['PENDING', 'ACCEPTED', 'PAYMENT_PENDING', 'FAILED'] },
      },
      data: {
        status: 'CANCELLED',
        version: { increment: 1 },
        auditLog: this.appendAudit(existing.auditLog, 'CANCELLED', `CUSTOMER:${customerId}`),
      },
    });
    if (!claimed.count) {
      throw new ConflictException('Extension request could not be cancelled because its status changed.');
    }
    const updated = {
      ...existing,
      status: 'CANCELLED',
      version: Number(existing.version ?? 1) + 1,
    };
    const formatted = this.formatExtension(updated)!;
    this.chatGateway?.emitSessionExtensionUpdated(session.bookingId, customerId, {
      extension: formatted,
      session: this.formatSessionClockPayload(session),
    });
    void this.companionClient
      ?.notifySessionExtension?.(session.bookingId, {
        extensionId: existing.id,
        status: 'CANCELLED',
        extraMinutes: existing.extraMinutes,
        priceAmount: existing.priceAmount,
        companionEarning: existing.companionEarning,
        currentEndTime: formatted.currentEndTime,
        proposedEndTime: formatted.proposedEndTime,
        expiresAt: formatted.expiresAt,
        customerId,
        event: 'cancelled',
      })
      .catch(() => {});

    return {
      extension: formatted,
      session: this.formatSessionClockPayload(session),
      serverTime: new Date().toISOString(),
    };
  }

  async handleCompanionResponse(
    bookingId: string,
    extId: string,
    payload: { action: 'accept' | 'decline'; companionId: string; reason?: string },
  ) {
    if (!['accept', 'decline'].includes(payload?.action)) {
      throw new BadRequestException('action must be accept or decline');
    }
    const ext = await this.prisma.customerSessionExtension.findFirst({
      where: { id: extId, bookingId },
      include: { session: { include: { booking: true } } },
    });
    if (!ext) throw new NotFoundException('Extension request not found.');
    if (payload.companionId && ext.companionId !== payload.companionId) {
      throw new ConflictException('Unauthorized companion for this extension request.');
    }

    const now = new Date();
    if (ext.status === 'ACCEPTED' && payload.action === 'accept') {
      return {
        extension: this.formatExtension(ext),
        duplicate: true,
        serverTime: now.toISOString(),
      };
    }
    if (ext.status === 'DECLINED' && payload.action === 'decline') {
      return {
        extension: this.formatExtension(ext),
        duplicate: true,
        serverTime: now.toISOString(),
      };
    }
    if (!this.isLiveSessionStatus(ext.session?.status)) {
      await this.expireOpenExtensionsForBooking(bookingId, 'session_not_active');
      throw new ConflictException('This session is no longer active.');
    }
    if (ext.status !== 'PENDING') {
      throw new ConflictException(`Extension request is already ${ext.status}.`);
    }
    if (new Date(ext.expiresAt).getTime() <= now.getTime()) {
      await this.prisma.customerSessionExtension.updateMany({
        where: { id: ext.id, status: 'PENDING' },
        data: {
          status: 'EXPIRED',
          version: { increment: 1 },
          auditLog: this.appendAudit(ext.auditLog, 'EXPIRED_ON_RESPONSE', 'SYSTEM'),
        },
      });
      throw new ConflictException('This extension request has expired.');
    }

    const nextStatus: SessionExtensionStatus = payload.action === 'accept' ? 'ACCEPTED' : 'DECLINED';
    const nextExpiresAt =
      payload.action === 'accept' ? new Date(now.getTime() + PAYMENT_WINDOW_MS) : ext.expiresAt;
    const declineReason = payload.action === 'decline' ? payload.reason?.trim() || 'Companion declined' : null;

    const claimed = await this.prisma.customerSessionExtension.updateMany({
      where: {
        id: ext.id,
        status: 'PENDING',
        expiresAt: { gt: now },
      },
      data: {
        status: nextStatus,
        respondedAt: now,
        expiresAt: nextExpiresAt,
        declineReason,
        version: { increment: 1 },
        auditLog: this.appendAudit(
          ext.auditLog,
          nextStatus,
          `COMPANION:${payload.companionId}`,
          declineReason ? { reason: declineReason } : undefined,
        ),
      },
    });
    if (!claimed.count) {
      throw new ConflictException('Extension request status changed or expired.');
    }

    const updated = {
      ...ext,
      status: nextStatus,
      respondedAt: now,
      expiresAt: nextExpiresAt,
      declineReason,
      version: Number(ext.version ?? 1) + 1,
    };
    const formatted = this.formatExtension(updated)!;

    this.chatGateway?.emitSessionExtensionUpdated(bookingId, ext.customerId, {
      extension: formatted,
      session: this.formatSessionClockPayload(ext.session),
    });

    const notifTitle =
      nextStatus === 'ACCEPTED'
        ? `Extension Approved (+${ext.extraMinutes} min)`
        : 'Extension Request Declined';
    const notifBody =
      nextStatus === 'ACCEPTED'
        ? `Complete payment of ₹${ext.totalPayable} within 5 minutes to extend your session.`
        : declineReason || 'Your companion could not extend the current session.';

    await this.prisma.customerNotification
      ?.create?.({
        data: {
          customerId: ext.customerId,
          title: notifTitle,
          description: notifBody,
          category: 'session',
          icon: nextStatus === 'ACCEPTED' ? 'clock-check-outline' : 'clock-remove-outline',
          iconColor: nextStatus === 'ACCEPTED' ? '#10B981' : '#EF4444',
          route: 'ActiveSessionScreen',
          stack: 'LiveSessionStack',
          routeParams: {
            sessionId: ext.sessionId,
            bookingId,
            companionId: ext.companionId,
          },
        },
      })
      ?.catch?.(() => {});

    void this.fcmService
      ?.sendToCustomer(ext.customerId, {
        title: notifTitle,
        body: notifBody,
        category: 'session',
        route: 'ActiveSessionScreen',
        stack: 'LiveSessionStack',
        routeParams: { sessionId: ext.sessionId, bookingId },
      })
      ?.catch?.(() => undefined);

    return {
      extension: formatted,
      session: this.formatSessionClockPayload(ext.session),
      serverTime: now.toISOString(),
    };
  }

  async initiateOrPayExtension(
    customerId: string,
    sessionId: string,
    extId: string,
    paymentMethod: 'razorpay' | 'credits',
    preferredBucket?: 'paid' | 'promo' | 'test',
  ) {
    if (!['razorpay', 'credits'].includes(paymentMethod)) {
      throw new BadRequestException('paymentMethod must be razorpay or credits');
    }

    const session = await this.findOwnedSession(customerId, sessionId);
    await this.expireOverdueExtensions(session.id);

    const ext = await this.prisma.customerSessionExtension.findFirst({
      where: { id: extId, sessionId: session.id, customerId },
    });
    if (!ext) throw new NotFoundException('Extension request not found.');

    if (ext.status === 'PAID') {
      return {
        paid: true,
        duplicate: true,
        extension: this.formatExtension(ext),
        session: this.formatSessionClockPayload(session),
        serverTime: new Date().toISOString(),
      };
    }
    if (!this.isLiveSessionStatus(session.status)) {
      await this.expireOpenExtensionsForBooking(session.bookingId, 'session_not_active');
      throw new ConflictException('Cannot pay for extension because the session is no longer active.');
    }
    if (!['ACCEPTED', 'PAYMENT_PENDING', 'FAILED'].includes(ext.status)) {
      throw new ConflictException(
        ext.status === 'PENDING'
          ? 'Waiting for Companion to accept this extension request before payment.'
          : `Extension request cannot be paid in status ${ext.status}.`,
      );
    }
    if (new Date(ext.expiresAt).getTime() <= Date.now()) {
      throw new ConflictException('The payment window for this extension has expired. Please request again.');
    }

    if (paymentMethod === 'credits') {
      const result = await this.payExtensionWithCredits(customerId, session, ext, preferredBucket);
      await this.syncPaidExtensionDownstream(ext.id);
      return result;
    }

    // Razorpay Checkout (verified server-side capture only!)
    if (!this.paymentService) {
      throw new ServiceUnavailableException('Payment service is unavailable.');
    }
    const order = await this.paymentService.createExtensionOrder(
      customerId,
      ext.id,
      ext.totalPayable,
      ext.bookingId,
      `EXT:${ext.id} Session extension (+${ext.extraMinutes} min)`,
    );

    // Reuse open order when retrying the same extension; avoid redundant version churn.
    if (order.reused && ext.status === 'PAYMENT_PENDING' && ext.orderId === order.orderId) {
      return {
        paid: false,
        reused: true,
        extension: this.formatExtension(ext),
        session: this.formatSessionClockPayload(session),
        order,
        serverTime: new Date().toISOString(),
      };
    }

    const claimed = await this.prisma.customerSessionExtension.updateMany({
      where: {
        id: ext.id,
        status: { in: ['ACCEPTED', 'PAYMENT_PENDING', 'FAILED'] },
      },
      data: {
        status: 'PAYMENT_PENDING',
        paymentMethod: 'razorpay',
        orderId: order.orderId,
        version: { increment: 1 },
        auditLog: this.appendAudit(ext.auditLog, 'PAYMENT_INITIATED', `CUSTOMER:${customerId}`, {
          orderId: order.orderId,
          method: 'razorpay',
          reused: Boolean(order.reused),
        }),
      },
    });
    if (!claimed.count) {
      const latest = await this.prisma.customerSessionExtension.findFirst({
        where: { id: ext.id, sessionId: session.id, customerId },
      });
      if (latest?.status === 'PAID') {
        return {
          paid: true,
          duplicate: true,
          extension: this.formatExtension(latest),
          session: this.formatSessionClockPayload(session),
          serverTime: new Date().toISOString(),
        };
      }
      throw new ConflictException(
        'Extension request status changed while initiating payment. Please refresh.',
      );
    }

    const updatedExt = {
      ...ext,
      status: 'PAYMENT_PENDING',
      paymentMethod: 'razorpay',
      orderId: order.orderId,
      version: Number(ext.version ?? 1) + 1,
    };
    const formatted = this.formatExtension(updatedExt)!;
    this.chatGateway?.emitSessionExtensionUpdated(session.bookingId, customerId, {
      extension: formatted,
      session: this.formatSessionClockPayload(session),
    });

    return {
      paid: false,
      reused: Boolean(order.reused),
      extension: formatted,
      session: this.formatSessionClockPayload(session),
      order,
      serverTime: new Date().toISOString(),
    };
  }

  private async payExtensionWithCredits(
    customerId: string,
    session: any,
    ext: any,
    preferredBucket?: 'paid' | 'promo' | 'test',
  ) {
    const isTestOrder = Boolean(ext.isTestMode || this.isTestMode());
    const amount = Number(ext.totalPayable);
    const allowedBuckets: Array<'paid' | 'promo' | 'test'> = isTestOrder
      ? ['test']
      : preferredBucket === 'promo'
        ? ['promo']
        : ['paid'];

    const paymentId = `EXTCRED_${crypto.randomUUID().replace(/-/g, '').slice(0, 14).toUpperCase()}`;
    const settledAt = new Date();

    const txResult = await this.prisma.$transaction(async (tx) => {
      const wallet = await tx.customerWallet.findUnique({ where: { customerId } });
      if (!wallet) {
        throw new BadRequestException('CoBuddy Credits wallet not found.');
      }
      const bucket = allowedBuckets[0];
      const bucketKey = bucket === 'test' ? 'testCredits' : bucket === 'promo' ? 'promoCredits' : 'paidCredits';
      const available = Number((wallet as any)[bucketKey] ?? 0);
      if (available < amount) {
        throw new BadRequestException(
          isTestOrder
            ? `Insufficient TEST CoBuddy Credits (₹${available.toFixed(0)} available, ₹${amount.toFixed(0)} required).`
            : `Insufficient ${bucket} CoBuddy Credits (₹${available.toFixed(0)} available, ₹${amount.toFixed(0)} required).`,
        );
      }

      const debited = await tx.customerWallet.updateMany({
        where: {
          customerId,
          balance: { gte: amount },
          [bucketKey]: { gte: amount },
        } as any,
        data: {
          balance: { decrement: amount },
          [bucketKey]: { decrement: amount },
        } as any,
      });
      if (!debited.count) {
        throw new ConflictException('Insufficient credit balance. Please retry.');
      }

      const claimed = await tx.customerSessionExtension.updateMany({
        where: {
          id: ext.id,
          status: { in: ['ACCEPTED', 'PAYMENT_PENDING', 'FAILED'] },
          expiresAt: { gt: settledAt },
        },
        data: {
          status: 'PAID',
          paymentMethod: 'credits',
          paymentId,
          creditBucket: bucket,
          settledAt,
          version: { increment: 1 },
          auditLog: this.appendAudit(ext.auditLog, 'PAID_WITH_CREDITS', `CUSTOMER:${customerId}`, {
            paymentId,
            bucket,
            amount,
          }),
        },
      });
      if (!claimed.count) {
        throw new ConflictException('Extension is no longer payable or expired.');
      }

      const updatedSession = await this.applyExtensionToSessionAndBookingInTx(tx, session, ext, settledAt);

      await tx.customerTransaction.create({
        data: {
          customerId,
          bookingId: session.bookingId,
          type: 'session_payment',
          amount,
          description: isTestOrder
            ? `[TEST MODE] Session extension (+${ext.extraMinutes} min) via CoBuddy Credits`
            : `Session extension (+${ext.extraMinutes} min) via CoBuddy Credits`,
          paymentSource: 'CoBuddy Credits',
          referenceId: paymentId,
          creditBucket: bucket,
          isTestMode: isTestOrder,
          status: 'completed',
        } as any,
      });

      return { updatedSession, bucket };
    });

    const updatedExt = {
      ...ext,
      status: 'PAID',
      paymentMethod: 'credits',
      paymentId,
      creditBucket: txResult.bucket,
      settledAt,
      version: Number(ext.version ?? 1) + 1,
    };

    return {
      paid: true,
      extension: this.formatExtension(updatedExt),
      session: this.formatSessionClockPayload(txResult.updatedSession),
      paymentId,
      isTestMode: isTestOrder,
      serverTime: new Date().toISOString(),
    };
  }

  /** Called inside PaymentService.$transaction when a verified Razorpay EXT:<extId> payment captures. */
  public async settlePaidExtensionInTx(
    tx: Prisma.TransactionClient,
    extId: string,
    customerId: string,
    orderId: string,
    paymentId: string,
    paymentMethod?: string,
  ): Promise<{ applied: boolean; extensionId: string; bookingId?: string }> {
    const ext = await tx.customerSessionExtension.findUnique({
      where: { id: extId },
      include: { session: { include: { booking: true } } },
    });
    if (!ext || ext.customerId !== customerId) {
      throw new BadRequestException('Extension request not found for this payment order.');
    }
    if (ext.status === 'PAID') {
      return { applied: false, extensionId: ext.id, bookingId: ext.bookingId };
    }
    const settledAt = new Date();
    const claimed = await tx.customerSessionExtension.updateMany({
      where: {
        id: ext.id,
        status: { in: ['ACCEPTED', 'PAYMENT_PENDING', 'FAILED'] },
      },
      data: {
        status: 'PAID',
        paymentMethod: paymentMethod || 'razorpay',
        orderId,
        paymentId,
        settledAt,
        version: { increment: 1 },
        auditLog: this.appendAudit(ext.auditLog, 'PAID_WITH_RAZORPAY', `PAYMENT:${paymentId}`, {
          orderId,
        }),
      },
    });
    if (!claimed.count) {
      return { applied: false, extensionId: ext.id, bookingId: ext.bookingId };
    }

    await this.applyExtensionToSessionAndBookingInTx(tx, ext.session, ext, settledAt);
    return { applied: true, extensionId: ext.id, bookingId: ext.bookingId };
  }

  private async applyExtensionToSessionAndBookingInTx(
    tx: Prisma.TransactionClient,
    session: any,
    ext: any,
    settledAt: Date,
  ) {
    const currentEnd = this.computeAuthoritativeEndsAt(session) || new Date(ext.currentEndTime);
    const nextEnd = new Date(Math.max(currentEnd.getTime(), settledAt.getTime()) + ext.extraMinutes * 60_000);
    const currentTotalMinutes = Number(
      session?.totalMinutes ??
        (session?.booking?.durationHours
          ? Math.round(Number(session.booking.durationHours) * 60)
          : 60),
    );
    const nextTotalMinutes = currentTotalMinutes + ext.extraMinutes;
    const nextExtensionMinutes = Math.max(0, Number(session?.extensionMinutes ?? 0)) + ext.extraMinutes;

    const updatedSession = await tx.customerSession.update({
      where: { id: session.id },
      data: {
        extensionMinutes: nextExtensionMinutes,
        totalMinutes: nextTotalMinutes,
        endsAt: nextEnd,
        version: { increment: 1 },
      } as any,
      include: { booking: true },
    });

    await tx.customerBooking.update({
      where: { id: session.bookingId },
      data: {
        durationHours: Number((nextTotalMinutes / 60).toFixed(2)),
        totalAmount: { increment: Number(ext.totalPayable) },
        platformFee: { increment: Number(ext.platformFee ?? 0) },
        taxAmount: { increment: Number(ext.taxAmount ?? 0) },
      },
    });

    return updatedSession;
  }

  public async markExtensionPaymentFailed(extId: string, reason = 'Payment failed or cancelled'): Promise<void> {
    if (!this.prisma.customerSessionExtension?.findUnique) return;
    const ext = await this.prisma.customerSessionExtension.findUnique({
      where: { id: extId },
      include: { session: true },
    });
    if (!ext || ext.status !== 'PAYMENT_PENDING') return;
    const claimed = await this.prisma.customerSessionExtension.updateMany({
      where: { id: ext.id, status: 'PAYMENT_PENDING' },
      data: {
        status: 'FAILED',
        declineReason: reason,
        version: { increment: 1 },
        auditLog: this.appendAudit(ext.auditLog, 'PAYMENT_FAILED', 'SYSTEM', { reason }),
      },
    });
    if (!claimed.count) return;
    const formatted = this.formatExtension({
      ...ext,
      status: 'FAILED',
      declineReason: reason,
      version: Number(ext.version ?? 1) + 1,
    })!;
    this.chatGateway?.emitSessionExtensionUpdated(ext.bookingId, ext.customerId, {
      extension: formatted,
      session: this.formatSessionClockPayload(ext.session),
    });
    void this.companionClient
      ?.notifySessionExtension?.(ext.bookingId, {
        extensionId: ext.id,
        status: 'FAILED',
        extraMinutes: ext.extraMinutes,
        priceAmount: ext.priceAmount,
        companionEarning: ext.companionEarning,
        currentEndTime: formatted.currentEndTime,
        proposedEndTime: formatted.proposedEndTime,
        expiresAt: formatted.expiresAt,
        customerId: ext.customerId,
        declineReason: reason,
        event: 'payment_failed',
      })
      .catch(() => {});
  }

  /** Broadcasts settled authoritative endsAt to Customer sockets, Companion Backend, and Admin Backend. */
  public async syncPaidExtensionDownstream(extId: string): Promise<void> {
    const ext = await this.prisma.customerSessionExtension.findUnique({
      where: { id: extId },
      include: { session: { include: { booking: true } } },
    });
    if (!ext || ext.status !== 'PAID' || !ext.session) return;

    const sessionPayload = this.formatSessionClockPayload(ext.session);
    const extPayload = this.formatExtension(ext)!;

    // 1. Real-time push to Customer booking room & user room
    this.chatGateway?.emitSessionUpdated(ext.bookingId, ext.customerId, sessionPayload);
    this.chatGateway?.emitSessionExtensionUpdated(ext.bookingId, ext.customerId, {
      extension: extPayload,
      session: sessionPayload,
    });

    // 2. S2S push to Companion Backend (idempotent by extensionId)
    if (this.companionClient?.applyPaidSessionExtension && sessionPayload.endsAt) {
      const compRes = await this.companionClient
        .applyPaidSessionExtension(ext.bookingId, {
          extensionId: ext.id,
          extraMinutes: ext.extraMinutes,
          companionEarning: Number(ext.companionEarning),
          endsAt: sessionPayload.endsAt,
          totalMinutes: sessionPayload.durationMinutes,
          extensionMinutes: sessionPayload.extensionMinutes,
          paymentId: ext.paymentId || ext.id,
          paidAt: (ext.settledAt || new Date()).toISOString(),
          version: sessionPayload.version,
        })
        .catch(() => ({ synced: false }));
      if (compRes?.synced) {
        await this.prisma.customerSessionExtension
          .updateMany({
            where: { id: ext.id, companionSyncedAt: null },
            data: { companionSyncedAt: new Date() },
          })
          .catch(() => {});
      }
    }

    // 3. S2S sync to Admin Backend with updated endTime, durationMins, amounts & eventId
    if (this.companionClient?.syncBookingToAdmin && ext.session.booking && sessionPayload.endsAt) {
      const b = ext.session.booking;
      const baseStart = ext.session.checkInTime || b.date || new Date();
      const endDate = new Date(sessionPayload.endsAt);
      const totalAmount = Number(b.totalAmount ?? 0);
      const platformFee = Number(b.platformFee ?? 0);
      const taxAmount = Number(b.taxAmount ?? 0);
      const companionNet = Math.max(0, totalAmount - platformFee - taxAmount);
      const eventIso = (ext.settledAt || new Date()).toISOString();

      let payload: Record<string, any> = {
        bookingId: b.id,
        bookingRef: b.bookingRef,
        sessionId: ext.session.id,
        customerSessionId: ext.session.id,
        customerId: b.customerId,
        companionId: b.companionId,
        status: 'extended',
        startTime: new Date(baseStart).toISOString(),
        endTime: endDate.toISOString(),
        durationMins: sessionPayload.durationMinutes,
        bookingAmount: totalAmount,
        platformFeeAmount: platformFee,
        companionNetAmount: companionNet,
        paymentStatus: 'completed',
        eventId: `ext_paid_${ext.id}`,
        eventTimestamp: eventIso,
        actorType: 'CUSTOMER',
        actorId: ext.customerId,
      };
      if (this.bookingService?.buildAdminBookingSyncPayload) {
        payload = await this.bookingService
          .buildAdminBookingSyncPayload(b, 'extended', {
            startDate: new Date(baseStart),
            endDate,
            sessionId: ext.session.id,
            customerSessionId: ext.session.id,
            eventId: `ext_paid_${ext.id}`,
            eventTimestamp: eventIso,
            actorType: 'CUSTOMER',
            actorId: ext.customerId,
          })
          .then((built) => ({
            ...built,
            endTime: endDate.toISOString(),
            durationMins: sessionPayload.durationMinutes,
            bookingAmount: totalAmount,
            platformFeeAmount: platformFee,
            companionNetAmount: companionNet,
            paymentStatus: 'completed',
          }))
          .catch(() => payload);
      }
      const adminOk = await this.companionClient
        .syncBookingToAdmin(payload as any)
        .then(() => true)
        .catch(() => false);
      if (adminOk) {
        await this.prisma.customerSessionExtension
          .updateMany({
            where: { id: ext.id, adminSyncedAt: null },
            data: { adminSyncedAt: new Date() },
          })
          .catch(() => {});
      }
    }

    // 4. Customer notification + push
    const endLabel = new Date(sessionPayload.endsAt || Date.now()).toLocaleTimeString('en-IN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
    await this.prisma.customerNotification
      ?.create?.({
        data: {
          customerId: ext.customerId,
          title: `Session Extended (+${ext.extraMinutes} min)`,
          description: `Confirmed! Your session now ends at ${endLabel}.`,
          category: 'session',
          icon: 'clock-check-outline',
          iconColor: '#10B981',
          route: 'ActiveSessionScreen',
          stack: 'LiveSessionStack',
          routeParams: { sessionId: ext.sessionId, bookingId: ext.bookingId },
        },
      })
      ?.catch?.(() => {});
    void this.fcmService
      ?.sendToCustomer(ext.customerId, {
        title: `Session Extended (+${ext.extraMinutes} min)`,
        body: `Confirmed! Your session now ends at ${endLabel}.`,
        category: 'session',
        route: 'ActiveSessionScreen',
        stack: 'LiveSessionStack',
        routeParams: { sessionId: ext.sessionId, bookingId: ext.bookingId },
      })
      ?.catch?.(() => undefined);

    this.logger.log(`Extension ${ext.id} settled & synced downstream (endsAt=${sessionPayload.endsAt}).`);
  }
}
