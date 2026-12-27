import * as crypto from 'crypto';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CompanionClientService } from '../companion-client/companion-client.service';
import { BookingService } from '../booking/booking.service';
import { UpdateCustomerSessionLocationDto } from './dto/session-location.dto';
import { resolvePublicBookingRef } from '../../common/utils/booking-ref.util';
import { FcmService } from '../notifications/fcm.service';
import { SessionExtensionService } from './session-extension.service';

@Injectable()
export class SessionService {
  private readonly lastLocationTimestampBySession = new Map<string, number>();

  constructor(
    private prisma: PrismaService,
    @Optional() private companionClient?: CompanionClientService,
    @Optional() private bookingService?: BookingService,
    @Optional() private fcmService?: FcmService,
    @Optional() private sessionExtensionService?: SessionExtensionService,
  ) {}

  private isTerminalBookingStatus(status?: string | null): boolean {
    return ['completed', 'cancelled', 'expired', 'declined', 'no_show'].includes(
      String(status || '').toLowerCase(),
    );
  }

  private normalizeSessionStatus(session: any): string {
    const raw = String(session?.status || '').toLowerCase();
    const bookingStatus = String(session?.booking?.status || '').toLowerCase();
    if (bookingStatus === 'completed' || session?.checkOutTime) {
      return 'completed';
    }
    if (['cancelled', 'expired', 'declined', 'no_show'].includes(bookingStatus)) {
      return bookingStatus === 'no_show' ? 'no_show' : 'cancelled';
    }
    if (raw === 'in_progress' || raw === 'started') {
      return 'active';
    }
    return raw || 'pending';
  }

  private resolveVenueCoords(
    venueId?: string | null,
    venueName?: string | null,
  ): { lat: number; lng: number; latitude: number; longitude: number } | null {
    const bundle = this.companionClient?.getCachedMasterBundle?.();
    const venues: any[] = Array.isArray(bundle?.venues) ? bundle.venues : [];
    const normName = String(venueName || '').trim().toLowerCase();
    const match = venues.find(
      (v) =>
        (venueId && v?.id === venueId) ||
        (normName && String(v?.name || '').trim().toLowerCase() === normName),
    );
    const lat = Number(match?.lat ?? match?.latitude);
    const lng = Number(match?.lng ?? match?.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      return { lat, lng, latitude: lat, longitude: lng };
    }
    return null;
  }

  // Maps raw session to the frontend Session interface
  private toSessionResponse(session: any) {
    const publicBookingRef = resolvePublicBookingRef(session.booking?.bookingRef);
    const effectiveStatus = this.normalizeSessionStatus(session);
    const venueCoords = this.resolveVenueCoords(
      session.booking?.venueId,
      session.booking?.venueName,
    );
    const venuePayload = session.booking
      ? {
          venueId: session.booking.venueId ?? null,
          name: session.booking.venueName ?? null,
          area: session.booking.venueArea ?? '',
          city: session.booking.venueCity ?? '',
          venueType: session.booking.venueType ?? null,
          meetingPoint: session.booking.meetingPoint ?? null,
          landmark: session.booking.landmark ?? '',
          ...(venueCoords ?? {}),
        }
      : null;
    const sanitizedBooking = session.booking
      ? {
          ...session.booking,
          bookingRef: publicBookingRef,
          ...(venuePayload ? { venue: venuePayload } : {}),
        }
      : null;
    const rawDuration =
      session.totalMinutes ??
      (session.booking?.durationHours ? Math.round(Number(session.booking.durationHours) * 60) : 60);
    const durationMinutes = Number.isFinite(Number(rawDuration)) && Number(rawDuration) > 0
      ? Number(rawDuration)
      : 60;
    const extensionMinutes = Math.max(0, Number(session.extensionMinutes ?? 0));
    const startedDate = session.checkInTime || session.createdAt;
    const startedAtIso = startedDate?.toISOString?.() ?? new Date().toISOString();
    const explicitEnds = session.endsAt ? new Date(session.endsAt) : null;
    const computedEnds =
      explicitEnds && Number.isFinite(explicitEnds.getTime())
        ? explicitEnds
        : startedDate && Number.isFinite(new Date(startedDate).getTime())
          ? new Date(new Date(startedDate).getTime() + durationMinutes * 60_000)
          : null;
    return {
      id: session.id,
      bookingId: session.bookingId,
      bookingRef: publicBookingRef,
      companionId: session.companionId,
      customerId: session.customerId,
      status: effectiveStatus,
      startedAt: startedAtIso,
      endedAt: session.checkOutTime?.toISOString() ?? null,
      endsAt: computedEnds?.toISOString() ?? null,
      serverTime: new Date().toISOString(),
      durationMinutes,
      baseDurationMinutes: Math.max(0, durationMinutes - extensionMinutes),
      extensionMinutes,
      version: Number(session.version ?? 0),
      passCode: session.passCode ?? null,
      checkedIn: ['checked_in', 'active', 'extending', 'completed'].includes(effectiveStatus),
      tipAmount: session.tipAmount ?? 0,
      companionName: session.booking?.companionName || 'Companion',
      createdAt: session.createdAt?.toISOString(),
      ...(venuePayload ? { venue: venuePayload } : {}),
      booking: sanitizedBooking,
    };
  }

  private async reconcileStaleSession(session: any, targetStatus: 'completed' | 'cancelled', closeBooking: boolean): Promise<void> {
    const endedAt = session?.booking?.completedAt || session?.booking?.cancelledAt || new Date();
    try {
      await this.prisma.customerSession.updateMany?.({
        where: { id: session.id },
        data: {
          status: targetStatus,
          ...(targetStatus === 'completed' ? { checkOutTime: endedAt } : {}),
        },
      });
    } catch {
      // Ignore reconciliation write errors on mocked/transient DB calls
    }
    if (closeBooking && session?.bookingId) {
      try {
        await this.prisma.customerBooking?.updateMany?.({
          where: {
            id: session.bookingId,
            status: { notIn: ['completed', 'cancelled', 'expired', 'declined'] },
          },
          data: {
            status: targetStatus,
            ...(targetStatus === 'completed' ? { completedAt: endedAt } : { cancelledAt: endedAt }),
          },
        });
      } catch {
        // Ignore booking reconciliation errors
      }
    }
  }

  private async reconcileIfStale(candidate: any, nowMs: number): Promise<'completed' | 'cancelled' | null> {
    const STALE_ABANDONED_MS = 2 * 60 * 60 * 1000;
    const rawStatus = String(candidate?.status || '').toLowerCase();
    if (!['checked_in', 'active', 'extending', 'in_progress', 'started'].includes(rawStatus)) {
      return null;
    }

    const bookingStatus = String(candidate?.booking?.status || '').toLowerCase();
    if (this.isTerminalBookingStatus(bookingStatus)) {
      const reconciledStatus = bookingStatus === 'completed' ? 'completed' : 'cancelled';
      await this.reconcileStaleSession(candidate, reconciledStatus, false);
      return reconciledStatus;
    }

    const startedMs = new Date(candidate?.checkInTime || candidate?.createdAt || 0).getTime();
    const durationMins = Number(
      candidate?.totalMinutes ??
        (candidate?.booking?.durationHours ? Math.round(Number(candidate.booking.durationHours) * 60) : 60),
    );
    const extMins = Number(candidate?.extensionMinutes ?? 0);

    if (rawStatus === 'checked_in' && Number.isFinite(startedMs) && startedMs > 0) {
      if (nowMs - startedMs > STALE_ABANDONED_MS) {
        await this.reconcileStaleSession(candidate, 'cancelled', false);
        return 'cancelled';
      }
    }

    if (
      ['active', 'extending', 'in_progress', 'started'].includes(rawStatus) &&
      Number.isFinite(startedMs) &&
      startedMs > 0 &&
      Number.isFinite(durationMins) &&
      durationMins > 0
    ) {
      const scheduledEndMs = startedMs + (durationMins + Math.max(0, extMins)) * 60_000;
      if (nowMs - scheduledEndMs > STALE_ABANDONED_MS) {
        await this.reconcileStaleSession(candidate, 'completed', true);
        return 'completed';
      }
    }

    return null;
  }

  async getCurrentSession(customerId: string) {
    if (!this.companionClient?.getCachedMasterBundle?.()) {
      await this.companionClient?.getMasterDataBundle?.()?.catch?.(() => null);
    }
    const candidates = this.prisma.customerSession.findMany
      ? await this.prisma.customerSession.findMany({
          where: {
            customerId,
            status: { in: ['checked_in', 'active', 'extending'] },
            checkOutTime: null,
          },
          include: { booking: true },
          orderBy: { createdAt: 'desc' },
          take: 10,
        })
      : await this.prisma.customerSession
          .findFirst({
            where: {
              customerId,
              status: { in: ['checked_in', 'active', 'extending'] },
            },
            include: { booking: true },
            orderBy: { createdAt: 'desc' },
          })
          .then((row: any) => (row ? [row] : []));

    const nowMs = Date.now();
    let firstValid: any = null;

    for (const candidate of candidates) {
      const reconciled = await this.reconcileIfStale(candidate, nowMs);
      if (reconciled) continue;

      if (!firstValid) {
        firstValid = this.toSessionResponse(candidate);
      }
    }

    return firstValid;
  }

  async getSessionForBooking(customerId: string, bookingId: string) {
    const session = await this.prisma.customerSession.findFirst({
      where: { customerId, bookingId },
      include: { booking: true },
      orderBy: { createdAt: 'desc' },
    });
    if (!session) return null;
    const reconciled = await this.reconcileIfStale(session, Date.now());
    return this.toSessionResponse(
      reconciled
        ? {
            ...session,
            status: reconciled,
            ...(reconciled === 'completed'
              ? { checkOutTime: session?.booking?.completedAt || new Date() }
              : {}),
          }
        : session,
    );
  }

  async getSessionById(customerId: string, sessionId: string) {
    if (!this.companionClient?.getCachedMasterBundle?.()) {
      await this.companionClient?.getMasterDataBundle?.()?.catch?.(() => null);
    }
    const session = await this.prisma.customerSession.findFirst({
      where: {
        OR: [{ id: sessionId }, { bookingId: sessionId }],
        customerId,
      },
      include: { booking: true },
      orderBy: { createdAt: 'desc' },
    });
    if (!session) throw new NotFoundException('Session not found');
    const reconciled = await this.reconcileIfStale(session, Date.now());
    return this.toSessionResponse(
      reconciled
        ? {
            ...session,
            status: reconciled,
            ...(reconciled === 'completed'
              ? { checkOutTime: session?.booking?.completedAt || new Date() }
              : {}),
          }
        : session,
    );
  }

  private async syncSessionTransitionToAdmin(
    bookingRecord: any,
    sessionRecord: any,
    status: 'in_progress' | 'completed',
    options: {
      companionSessionId?: string;
      actualStartTime?: string;
      actualEndTime?: string;
      eventTimestamp: string;
      actorType: 'CUSTOMER' | 'COMPANION' | 'ADMIN' | 'SYSTEM';
      actorId: string;
      endedByActorType?: 'CUSTOMER' | 'COMPANION' | 'ADMIN' | 'SYSTEM';
      endedByActorId?: string;
    },
  ) {
    if (!this.companionClient?.syncBookingToAdmin || !bookingRecord?.id) return;
    if (this.bookingService?.buildAdminBookingSyncPayload) {
      const fullPayload = await this.bookingService.buildAdminBookingSyncPayload(
        { ...bookingRecord, sessions: sessionRecord ? [sessionRecord] : undefined },
        status,
        {
          sessionId: options.companionSessionId || sessionRecord?.id,
          customerSessionId: sessionRecord?.id,
          companionSessionId: options.companionSessionId,
          actualStartTime: options.actualStartTime,
          actualEndTime: options.actualEndTime,
          eventTimestamp: options.eventTimestamp,
          actorType: options.actorType,
          actorId: options.actorId,
          endedByActorType: options.endedByActorType,
          endedByActorId: options.endedByActorId,
        },
      );
      await this.companionClient.syncBookingToAdmin(fullPayload);
      return;
    }

    await this.companionClient.syncBookingToAdmin({
      bookingId: bookingRecord.id,
      ...(bookingRecord.bookingRef ? { bookingRef: bookingRecord.bookingRef } : {}),
      sessionId: options.companionSessionId || sessionRecord?.id,
      ...(sessionRecord?.id ? { customerSessionId: sessionRecord.id } : {}),
      ...(options.companionSessionId ? { companionSessionId: options.companionSessionId } : {}),
      customerId: bookingRecord.customerId,
      ...(bookingRecord.companionId ? { companionId: bookingRecord.companionId } : {}),
      ...(bookingRecord.companionName ? { companionName: bookingRecord.companionName } : {}),
      status,
      ...(options.actualStartTime ? { actualStartTime: options.actualStartTime } : {}),
      ...(options.actualEndTime ? { actualEndTime: options.actualEndTime } : {}),
      eventTimestamp: options.eventTimestamp,
      actorType: options.actorType,
      actorId: options.actorId,
      ...(options.endedByActorType ? { endedByActorType: options.endedByActorType } : {}),
      ...(options.endedByActorId ? { endedByActorId: options.endedByActorId } : {}),
    });
  }

  async checkIn(customerId: string, bookingId: string) {
    const booking = await this.prisma.customerBooking.findFirst({
      where: { id: bookingId, customerId, status: { in: ['accepted', 'confirmed', 'in_progress'] } },
    });
    if (!booking) throw new NotFoundException('No confirmed booking found for check-in');
    if (booking.paymentStatus !== 'completed' || booking.status === 'accepted') {
      throw new BadRequestException('Complete booking payment before venue check-in');
    }

    const nowMs = Date.now();
    const scheduledStartMs = new Date(booking.date || 0).getTime();
    if (
      Number.isFinite(scheduledStartMs) &&
      scheduledStartMs > 0 &&
      nowMs < scheduledStartMs - 30 * 60 * 1000
    ) {
      throw new BadRequestException(
        'Check-in opens 30 minutes before the scheduled start time.',
      );
    }

    const durationMins = Math.round(Number(booking.durationHours || 1) * 60);
    const session = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.customerSession.findUnique({
        where: { bookingId_customerId: { bookingId, customerId } as any },
        include: { booking: true },
      });
      if (!existing?.passCode) {
        throw new ServiceUnavailableException(
          'The Companion Backend session pass has not synced yet. Check-in was not recorded.',
        );
      }

      if (['checked_in', 'active', 'extending'].includes(existing.status)) {
        return existing;
      }
      if (!['upcoming', 'pre_arrival'].includes(existing.status)) {
        throw new BadRequestException('This session is not available for check-in.');
      }

      const updated = await tx.customerSession.update({
        where: { id: existing.id },
        data: {
          status: 'checked_in',
          checkInTime: new Date(),
          totalMinutes: durationMins,
        },
        include: { booking: true },
      });
      return updated;
    });

    // Do not promote booking status to 'in_progress' or Admin status to 'active' on check-in alone;
    // Companion Backend pass-code verification authorizes session activation and emits the live sync.
    return this.toSessionResponse(session);
  }

  private isSimulatedPaymentsEnabled(): boolean {
    return (
      process.env.ALLOW_SIMULATED_PAYMENTS === 'true' &&
      process.env.NODE_ENV !== 'production'
    );
  }

  async extendSession(_customerId: string, _sessionId: string, extraMinutes: number) {
    if (!Number.isInteger(extraMinutes) || extraMinutes < 15 || extraMinutes > 180) {
      throw new BadRequestException('Extension duration must be between 15 and 180 minutes.');
    }
    throw new ServiceUnavailableException(
      'Direct session extensions are disabled. Use POST /api/v1/sessions/:id/extensions so Companion approves and payment is verified before extending.',
    );
  }

  async endSession(customerId: string, sessionId: string, tip?: number) {
    if (tip !== undefined && tip !== 0) {
      throw new ServiceUnavailableException(
        'Tip payment is not configured. No tip or session status was changed.',
      );
    }

    const session = await this.prisma.customerSession.findFirst({
      where: { id: sessionId, customerId },
      include: { booking: true },
    });
    if (!session) throw new NotFoundException('Session not found');
    if (session.status === 'completed') return this.toSessionResponse(session);
    if (!['active', 'extending'].includes(session.status)) {
      throw new BadRequestException('Only an active session can be ended.');
    }
    if (!session.bookingId || !this.companionClient) {
      throw new ServiceUnavailableException(
        'Companion completion service is unavailable. No session status was changed.',
      );
    }

    // Companion Backend owns the session and must confirm completion first.
    const confirmation = await this.companionClient.completeSession(session.bookingId, {
      notes: 'Ended by customer',
    });
    if (confirmation?.success !== true || confirmation.session?.status !== 'completed') {
      throw new ServiceUnavailableException(
        'Companion Backend did not confirm completion. No customer session status was changed.',
      );
    }

    const completedAt = confirmation.session.checkOutTime
      ? new Date(confirmation.session.checkOutTime)
      : new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      const updatedSession = await tx.customerSession.update({
        where: { id: session.id },
        data: { status: 'completed', checkOutTime: completedAt, tipAmount: 0 },
        include: { booking: true },
      });
      await tx.customerBooking.update({
        where: { id: session.bookingId! },
        data: { status: 'completed', completedAt },
      });
      await tx.customerNotification.create({
        data: {
          customerId,
          title: 'Session Completed',
          description: `Your session with ${session.booking?.companionName || 'your companion'} has ended.`,
          category: 'session',
          icon: 'star',
          iconColor: '#F39C12',
          route: 'CompanionReviewScreen',
          stack: 'LiveSessionStack',
          routeParams: {
            bookingId: session.bookingId,
            companionId: session.companionId,
            companionName: session.booking?.companionName,
          },
        },
      }).catch(() => {});
      return updatedSession;
    });

    if (session.bookingId) {
      await this.sessionExtensionService?.expireOpenExtensionsForBooking?.(
        session.bookingId,
        'session_completed',
      ).catch(() => {});
      void this.fcmService?.sendToCustomer(customerId, {
        title: 'Session Completed',
        body: `Your session with ${session.booking?.companionName || 'your companion'} has ended.`,
        category: 'session',
        route: 'CompanionReviewScreen',
        stack: 'LiveSessionStack',
        routeParams: {
          bookingId: session.bookingId,
          companionId: session.companionId,
          companionName: session.booking?.companionName,
        },
      }).catch(() => undefined);
      const endedIso = completedAt.toISOString();
      const startedIso = updated.checkInTime?.toISOString?.();
      this.syncSessionTransitionToAdmin(updated.booking || session.booking, updated, 'completed', {
        companionSessionId: confirmation.session?.id,
        actualStartTime: startedIso,
        actualEndTime: endedIso,
        eventTimestamp: endedIso,
        actorType: 'CUSTOMER',
        actorId: customerId,
        endedByActorType: 'CUSTOMER',
        endedByActorId: customerId,
      }).catch(() => {});
    }
    this.notifyAdminLocationStop(session.bookingId || session.id, customerId, 'session_completed').catch(() => {});

    return this.toSessionResponse(updated);
  }

  private async notifyAdminLocationStop(bookingId: string, customerId: string, reason: string) {
    const adminUrl = process.env.ADMIN_API_URL?.replace(/\/+$/, '');
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!adminUrl || !secret) return false;
    try {
      const res = await fetch(`${adminUrl}/api/internal/sessions/location/stop`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-service-key': secret,
        },
        body: JSON.stringify({
          bookingId,
          userId: customerId,
          userType: 'CUSTOMER',
          reason,
        }),
        signal: AbortSignal.timeout(8000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async updateSessionLocation(
    customerId: string,
    sessionId: string,
    dto: UpdateCustomerSessionLocationDto,
  ) {
    const session = await this.prisma.customerSession.findFirst({
      where: {
        OR: [{ id: sessionId }, { bookingId: sessionId }],
        customerId,
      },
      include: { booking: true },
    });
    if (!session) throw new NotFoundException('Session not found');
    if (!['checked_in', 'active', 'extending'].includes(session.status)) {
      throw new ConflictException('Live location sharing is only allowed during an active session.');
    }

    if (dto.consentGranted !== true) {
      return this.stopSessionLocation(customerId, sessionId, 'consent_revoked');
    }

    const settings = await this.prisma.customerSetting?.findUnique?.({
      where: { customerId },
      select: { locationSharingEnabled: true },
    });
    if (settings && settings.locationSharingEnabled === false) {
      return this.stopSessionLocation(customerId, sessionId, 'consent_revoked');
    }

    if (
      !Number.isFinite(dto.latitude) ||
      Math.abs(dto.latitude) > 90 ||
      !Number.isFinite(dto.longitude) ||
      Math.abs(dto.longitude) > 180
    ) {
      throw new BadRequestException('Valid GPS latitude and longitude are required.');
    }

    const pingDate = dto.timestamp ? new Date(dto.timestamp) : new Date();
    if (!Number.isFinite(pingDate.getTime())) {
      throw new BadRequestException('Invalid location timestamp.');
    }
    const pingMs = pingDate.getTime();
    const prevMs = this.lastLocationTimestampBySession.get(session.id) ?? 0;
    if (pingMs <= prevMs) {
      return {
        success: true,
        accepted: false,
        reason: 'stale_or_out_of_order_ping',
        timestamp: pingDate.toISOString(),
      };
    }

    const adminUrl = process.env.ADMIN_API_URL?.replace(/\/+$/, '');
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!adminUrl || !secret) {
      throw new ServiceUnavailableException('Live safety telemetry service is not configured.');
    }

    const res = await fetch(`${adminUrl}/api/internal/sessions/location/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-service-key': secret,
      },
      body: JSON.stringify({
        bookingId: session.bookingId || session.id,
        userId: customerId,
        userType: 'CUSTOMER',
        latitude: dto.latitude,
        longitude: dto.longitude,
        accuracy: dto.accuracy,
        timestamp: pingDate.toISOString(),
        consentGranted: true,
        provider: dto.provider || 'gps',
      }),
      signal: AbortSignal.timeout(10000),
    });

    if (res.status === 409) {
      throw new ConflictException('Location sharing closed because this session is no longer active.');
    }
    if (!res.ok) {
      throw new ServiceUnavailableException('Admin safety map did not accept location update.');
    }

    if (this.lastLocationTimestampBySession.size > 5000) {
      const oldestKey = this.lastLocationTimestampBySession.keys().next().value;
      if (oldestKey) this.lastLocationTimestampBySession.delete(oldestKey);
    }
    this.lastLocationTimestampBySession.set(session.id, pingMs);
    return {
      success: true,
      accepted: true,
      latitude: dto.latitude,
      longitude: dto.longitude,
      accuracy: dto.accuracy ?? null,
      timestamp: pingDate.toISOString(),
    };
  }

  async stopSessionLocation(customerId: string, sessionId: string, reason = 'stopped_by_user') {
    const session = await this.prisma.customerSession.findFirst({
      where: {
        OR: [{ id: sessionId }, { bookingId: sessionId }],
        customerId,
      },
    });
    if (!session) throw new NotFoundException('Session not found');
    const stopped = await this.notifyAdminLocationStop(
      session.bookingId || session.id,
      customerId,
      reason,
    );
    return {
      success: true,
      stopped: true,
      adminSynced: stopped,
      stoppedAt: new Date().toISOString(),
    };
  }

  async listSessionHistory(customerId: string) {
    const sessions = await this.prisma.customerSession.findMany({
      where: { customerId },
      include: { booking: true },
      orderBy: { createdAt: 'desc' },
    });
    return sessions.map(s => this.toSessionResponse(s));
  }

  async getSessionPass(customerId: string, sessionId: string) {
    const session = await this.prisma.customerSession.findFirst({
      where: { id: sessionId, customerId },
      include: { booking: true },
    });
    if (!session) throw new NotFoundException('Session not found');
    return {
      passCode: session.passCode,
      status: session.status,
      bookingRef: resolvePublicBookingRef(session.booking?.bookingRef),
      companionName: session.booking?.companionName,
      venueName: session.booking?.venueName,
      scheduledTime: session.booking?.time,
    };
  }

  async submitTip(customerId: string, sessionId: string, amount: number, paymentMethod?: string) {
    const tipAmount = Number(amount);
    if (!Number.isFinite(tipAmount) || tipAmount <= 0 || tipAmount > 10000) {
      throw new BadRequestException('Tip amount must be between ₹1 and ₹10,000.');
    }
    if (!this.isSimulatedPaymentsEnabled()) {
      throw new ServiceUnavailableException(
        'Tip payment is not configured. No tip or transaction was recorded.',
      );
    }

    const session = await this.prisma.customerSession.findFirst({
      where: {
        OR: [{ id: sessionId }, { bookingId: sessionId }],
        customerId,
        status: { in: ['checked_in', 'active', 'extending', 'completed'] },
      },
      include: { booking: true },
    });
    if (!session) throw new NotFoundException('Session not found for tipping');

    const referenceId = `TIP_${crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
    const updated = await this.prisma.$transaction(async (tx) => {
      const nextSession = await tx.customerSession.update({
        where: { id: session.id },
        data: { tipAmount: { increment: tipAmount } },
        include: { booking: true },
      });

      await tx.customerTransaction.create({
        data: {
          customerId,
          bookingId: session.bookingId,
          type: 'tip',
          amount: tipAmount,
          description: `Gratuity tip for ${session.booking?.companionName || 'Companion'}`,
          paymentSource: paymentMethod || 'CoBuddy Pay',
          referenceId,
          status: 'completed',
        },
      });

      return nextSession;
    });

    if (session.bookingId && (this.companionClient as any)?.creditTip) {
      await (this.companionClient as any).creditTip(session.bookingId, tipAmount).catch(() => {});
    }

    return {
      success: true,
      sessionId: updated.id,
      amount: tipAmount,
      tipAmount: updated.tipAmount ?? tipAmount,
      referenceId,
    };
  }

  async submitFeedback(customerId: string, sessionId: string, sentiment: 'up' | 'down', tags: string[]) {
    const session = await this.prisma.customerSession.findFirst({
      where: { OR: [{ id: sessionId }, { bookingId: sessionId }], customerId, status: 'completed' },
    });
    if (!session) throw new NotFoundException('Completed session not found');

    await this.prisma.customerSessionFeedback.upsert({
      where: { sessionId: session.id },
      update: { sentiment, tags },
      create: {
        sessionId: session.id,
        customerId,
        sentiment,
        tags,
      },
    });

    return { message: 'Feedback submitted successfully' };
  }
}
