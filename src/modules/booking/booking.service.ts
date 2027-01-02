import * as crypto from 'crypto';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
  ServiceUnavailableException,
  Optional,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CompanionClientService } from '../companion-client/companion-client.service';
import { ChatService } from '../chat/chat.service';
import { FcmService } from '../notifications/fcm.service';
import {
  generateShortBookingRef,
  isUniqueBookingRefError,
  resolvePublicBookingRef,
} from '../../common/utils/booking-ref.util';
import {
  CreateBookingDto,
  CancelBookingDto,
  DisputeBookingDto,
  ModifyBookingDto,
  CounterOfferResponseDto,
  BookingPriceQuoteDto,
} from './dto/booking.dto';
import { InternalStatusUpdateDto } from './dto/internal-status-update.dto';
import { ACTIVITY_MULTIPLIERS } from '../../common/constants/activity-catalog';
import {
  bookingPaymentWindow,
  evaluateBookingTiming,
  hasSessionGapConflict,
  isAllowedDurationHours,
  resolveBookingPolicy,
  type ComputedBookingTiming,
} from './booking-policy.util';
import {
  computeCapturedAmountBreakdownPaise,
  computeTierPercent,
  getRefundPolicyTiers,
  lookupAndSafelyIssueRazorpayRefund,
  makeRefundReceiptKey,
  paiseToRupees,
  REFUND_QUOTE_TTL_MS,
  resolveRefundPolicyVersion,
  toPaise,
  type PaidOrderLike,
  type RefundActor,
} from '../payment/refund-policy.util';

const PLATFORM_FEE_PERCENT = 0.15; // 15% matching adminValues.commission.platformFeePercentage
const TAX_PERCENT = 0.18; // 18% GST matching adminValues.commission.taxPercentage

const CATEGORY_MULTIPLIERS: Record<string, number> = {
  cafe_conversation: 1.0,
  'cafe & conversation': 1.0,
  'coffee meetups': 1.0,
  city_walk: 1.2,
  'city walk & sightseeing': 1.2,
  'city walk': 1.2,
  art_culture: 1.2,
  'art & culture': 1.2,
  food_experience: 1.0,
  'food & dining': 1.0,
  shopping_assistance: 1.0,
  'shopping & style': 1.0,
  events: 1.5,
  'concerts & events': 1.5,
  business_networking: 1.2,
  'business networking': 1.2,
  bookstore: 1.0,
  'bookstores & co-study': 1.0,
  'study buddy': 1.0,
  wellness_walk: 1.0,
  'parks & wellness walk': 1.0,
  movies: 1.0,
  'movies & cinema': 1.0,
  'movie buffs': 1.0,
};

@Injectable()
export class BookingService {
  private readonly logger = new Logger(BookingService.name);

  constructor(
    private prisma: PrismaService,
    @Optional() private companionClient?: CompanionClientService,
    @Optional() private chatService?: ChatService,
    @Optional() private fcmService?: FcmService,
  ) {}

  async getBookingQuote(dto: BookingPriceQuoteDto) {
    const { _bundle: _ignored, ...quote } =
      await this.calculateAuthoritativePricing(
        dto.companionId,
        dto.activityId,
        Number(dto.durationHours),
      );
    return quote;
  }

  private async calculateAuthoritativePricing(
    companionId: string,
    activityId: string,
    durationHours: number,
  ) {
    if (
      !Number.isFinite(durationHours) ||
      durationHours < 1 ||
      durationHours > 8
    ) {
      throw new BadRequestException('Duration must be between 1 and 8 hours.');
    }
    const normalizedAct = (activityId || '').trim();
    const normalizedLower = normalizedAct.toLowerCase();
    const normalizedUnderscore = normalizedLower.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    const staticMultiplier =
      ACTIVITY_MULTIPLIERS[normalizedAct] ??
      CATEGORY_MULTIPLIERS[normalizedLower] ??
      CATEGORY_MULTIPLIERS[normalizedUnderscore];
    let bundle: any = null;
    let multiplier = staticMultiplier;

    if (multiplier === undefined || this.companionClient?.getMasterDataBundle) {
      bundle = await this.companionClient?.getMasterDataBundle?.().catch(() => null) ?? null;
    }

    if (Array.isArray(bundle?.interests)) {
      const matched = bundle.interests.find(
        (i: any) =>
          i?.id === normalizedAct ||
          String(i?.slug || '').trim().toLowerCase() === normalizedLower ||
          this.extractCityLabel(i?.name).toLowerCase() === normalizedLower,
      );
      if (matched) {
        const liveMult = Number(matched.multiplier ?? matched.basePriceMultiplier ?? 1);
        if (Number.isFinite(liveMult) && liveMult > 0) {
          multiplier = liveMult;
        }
      }
    }

    if (multiplier === undefined) {
      throw new BadRequestException(
        'A supported activity is required to calculate booking pricing.',
      );
    }
    if (!this.companionClient) {
      throw new ServiceUnavailableException(
        'Companion pricing is unavailable. No price was quoted.',
      );
    }

    let companion: any;
    let hourlyRate: number;
    try {
      companion =
        await this.companionClient.getCompanionById(companionId);
      hourlyRate = Number(companion?.hourlyRate);
    } catch {
      this.logger.warn(
        'Companion pricing service unavailable; no price was quoted.',
      );
      throw new ServiceUnavailableException(
        'Companion pricing is unavailable. No price was quoted.',
      );
    }

    const matchedService = Array.isArray(companion?.services)
      ? companion.services.find((s: any) => {
          const ids = [s?.id, s?.activityId, s?.category, s?.activity]
            .map((v) => String(v || '').trim().toLowerCase())
            .filter(Boolean);
          return ids.includes(normalizedLower) || ids.includes(normalizedUnderscore);
        })
      : undefined;

    if (
      matchedService &&
      Number.isFinite(Number(matchedService.hourlyRate)) &&
      Number(matchedService.hourlyRate) > 0
    ) {
      hourlyRate = Number(matchedService.hourlyRate);
      multiplier = 1.0;
    }

    if (!Number.isFinite(hourlyRate) || hourlyRate <= 0) {
      throw new ServiceUnavailableException(
        'Companion has no published price. No price was quoted.',
      );
    }

    const liveFeePct = Number(
      bundle?.systemConfig?.commission?.platformFeePercentage ??
        bundle?.defaults?.platformFeePercent,
    );
    const liveTaxPct = Number(bundle?.systemConfig?.commission?.taxPercentage);
    const feeFraction =
      Number.isFinite(liveFeePct) && liveFeePct >= 0
        ? liveFeePct / 100
        : PLATFORM_FEE_PERCENT;
    const taxFraction =
      Number.isFinite(liveTaxPct) && liveTaxPct >= 0
        ? liveTaxPct / 100
        : TAX_PERCENT;

    const baseRate = hourlyRate * multiplier;
    const baseTotal = Math.round(baseRate * durationHours);
    const platformFee = Math.round(baseTotal * feeFraction);
    const taxAmount = Math.round(baseTotal * taxFraction);
    const discountAmount = 0;
    return {
      currency: 'INR',
      durationHours,
      multiplier,
      baseRate,
      baseTotal,
      platformFee,
      platformFeePercent: Math.round(feeFraction * 10000) / 100,
      taxAmount,
      taxPercent: Math.round(taxFraction * 10000) / 100,
      discountAmount,
      taxBasisPendingCaConfirmation: true,
      totalAmount: Math.max(0, baseTotal + platformFee + taxAmount - discountAmount),
      _bundle: bundle,
    };
  }

  private extractCityLabel(value: unknown): string {
    if (typeof value === 'string') return value.trim();
    if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
    const record = value as Record<string, unknown>;
    const preferred = record.en ?? Object.values(record).find((item) => typeof item === 'string');
    return typeof preferred === 'string' ? preferred.trim() : '';
  }

  private async resolveVenueAndCity(
    venue: CreateBookingDto['venue'],
    venueName: string,
    customerId: string,
    companionId?: string,
  ) {
    const [customer, bundle] = await Promise.all([
      this.prisma?.customer
        ?.findUnique?.({
          where: { id: customerId },
          select: { name: true, phone: true, city: true },
        })
        ?.catch?.(() => null) ?? Promise.resolve(null),
      this.companionClient?.getMasterDataBundle?.()?.catch?.(() => null) ??
        Promise.resolve(null),
    ]);

    const normalizedVenueName = (venue?.name || venueName || '').trim().toLowerCase();
    const matchedVenue = Array.isArray(bundle?.venues)
      ? bundle.venues.find(
          (v: any) =>
            (venue?.venueId && v?.id === venue.venueId) ||
            (normalizedVenueName && String(v?.name || '').trim().toLowerCase() === normalizedVenueName),
        )
      : undefined;

    const resolvedCityId = venue?.cityId || matchedVenue?.cityId || undefined;
    const matchedCity = Array.isArray(bundle?.cities)
      ? bundle.cities.find(
          (c: any) =>
            (resolvedCityId && c?.id === resolvedCityId) ||
            (venue?.city &&
              (String(c?.cityCode || '').trim().toLowerCase() === venue.city.trim().toLowerCase() ||
                this.extractCityLabel(c?.name).toLowerCase() === venue.city.trim().toLowerCase())),
        )
      : undefined;

    const matchedArea = Array.isArray(bundle?.areas) && matchedVenue?.areaId
      ? bundle.areas.find((a: any) => a?.id === matchedVenue.areaId)
      : undefined;

    let cityName =
      this.extractCityLabel(matchedCity?.name) ||
      venue?.city?.trim() ||
      customer?.city?.trim() ||
      '';

    if (!cityName && companionId && this.companionClient?.getCompanionById) {
      const comp = await this.companionClient.getCompanionById(companionId).catch(() => null);
      cityName = String(comp?.city || comp?.serviceAreas?.[0]?.city || '').trim();
    }

    const trustedLat = Number(matchedVenue?.lat ?? matchedVenue?.latitude);
    const trustedLng = Number(matchedVenue?.lng ?? matchedVenue?.longitude);
    const hasTrustedCoords = Number.isFinite(trustedLat) && Number.isFinite(trustedLng);

    return {
      venueId: venue?.venueId || matchedVenue?.id || undefined,
      area: venue?.area?.trim() || this.extractCityLabel(matchedArea?.name) || '',
      city: cityName,
      cityId: resolvedCityId || matchedCity?.id || undefined,
      isApproved: Boolean(matchedVenue),
      ...(hasTrustedCoords ? { lat: trustedLat, lng: trustedLng } : {}),
      customer,
    };
  }

  async buildAdminBookingSyncPayload(
    booking: any,
    status: string,
    options?: {
      cancelReason?: string;
      startDate?: Date;
      endDate?: Date;
      cityId?: string;
      cityName?: string;
      customer?: { name?: string | null; phone?: string | null; city?: string | null } | null;
      sessionId?: string;
      customerSessionId?: string;
      companionSessionId?: string;
      actualStartTime?: string;
      actualEndTime?: string;
      eventTimestamp?: string;
      eventId?: string;
      actorType?: string;
      actorId?: string;
      endedByActorType?: string;
      endedByActorId?: string;
      acceptExpiresAt?: string;
      policyVersion?: string;
      deliveryStatus?: string;
    },
  ) {
    const [customer, bundle] = await Promise.all([
      options?.customer !== undefined
        ? Promise.resolve(options.customer)
        : (this.prisma?.customer
            ?.findUnique?.({
              where: { id: booking.customerId },
              select: { name: true, phone: true, city: true },
            })
            ?.catch?.(() => null) ?? Promise.resolve(null)),
      this.companionClient?.getMasterDataBundle?.()?.catch?.(() => null) ??
        Promise.resolve(null),
    ]);

    const normalizedVenueName = String(booking.venueName || '').trim().toLowerCase();
    const matchedVenue = Array.isArray(bundle?.venues)
      ? bundle.venues.find(
          (v: any) =>
            (booking.venueId && v?.id === booking.venueId) ||
            (normalizedVenueName && String(v?.name || '').trim().toLowerCase() === normalizedVenueName),
        )
      : undefined;

    const citiesList: any[] = Array.isArray(bundle?.cities) ? bundle.cities : [];
    const findMatchedCity = (cId?: string, hint?: string) => {
      const normalizedHint = String(hint || '').trim().toLowerCase();
      return citiesList.find(
        (c: any) =>
          (cId && c?.id === cId) ||
          (normalizedHint &&
            (String(c?.cityCode || '').trim().toLowerCase() === normalizedHint ||
              this.extractCityLabel(c?.name).toLowerCase() === normalizedHint)),
      );
    };

    let cityId = options?.cityId || matchedVenue?.cityId || undefined;
    const explicitCityHint = String(options?.cityName || booking.venueCity || '').trim();
    const customerCityHint = String(customer?.city || '').trim();

    let matchedCity = findMatchedCity(cityId, explicitCityHint);
    if (!matchedCity && customerCityHint) {
      matchedCity = findMatchedCity(undefined, customerCityHint);
    }

    if (!matchedCity && !cityId && Array.isArray(bundle?.areas)) {
      const areaHints = [booking.venueArea, booking.venueAddress, booking.venueName]
        .map((v) => String(v || '').trim().toLowerCase())
        .filter(Boolean);
      const matchedArea = bundle.areas.find((a: any) => {
        const areaName = this.extractCityLabel(a?.name).toLowerCase();
        return areaName && areaHints.some((h) => h === areaName || h.includes(areaName));
      });
      if (matchedArea?.cityId) {
        cityId = matchedArea.cityId;
        matchedCity = findMatchedCity(cityId);
      }
    }

    let companionCityHint = '';
    if (!matchedCity && !cityId && booking.companionId && this.companionClient?.getCompanionById) {
      const comp = await this.companionClient.getCompanionById(booking.companionId).catch(() => null);
      companionCityHint = String(comp?.city || comp?.serviceAreas?.[0]?.city || '').trim();
      if (companionCityHint) {
        matchedCity = findMatchedCity(undefined, companionCityHint);
      }
    }

    const rawCityHint = explicitCityHint || companionCityHint || customerCityHint;
    const resolvedCityName =
      this.extractCityLabel(matchedCity?.name) || rawCityHint || undefined;
    const durationMins = Math.max(1, Math.round((Number(booking.durationHours) || 1) * 60));
    const startDate =
      options?.startDate ||
      (booking.date ? new Date(booking.date) : new Date());
    const endDate =
      options?.endDate ||
      new Date(startDate.getTime() + durationMins * 60 * 1000);

    const resolvedCustomerSessionId =
      options?.customerSessionId ||
      (Array.isArray(booking.sessions) && booking.sessions[0]?.id ? booking.sessions[0].id : undefined);
    const resolvedSessionId =
      options?.companionSessionId || options?.sessionId || resolvedCustomerSessionId;

    return {
      bookingId: booking.id,
      ...(booking.bookingRef ? { bookingRef: booking.bookingRef } : {}),
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      ...(resolvedCustomerSessionId ? { customerSessionId: resolvedCustomerSessionId } : {}),
      ...(options?.companionSessionId ? { companionSessionId: options.companionSessionId } : {}),
      ...(booking.customerId ? { customerId: booking.customerId } : {}),
      ...(customer?.name ? { customerName: customer.name } : {}),
      ...(customer?.phone ? { customerPhone: customer.phone } : {}),
      ...(booking.companionId ? { companionId: booking.companionId } : {}),
      ...(booking.companionName ? { companionName: booking.companionName } : {}),
      ...(cityId || matchedCity?.id ? { cityId: cityId || matchedCity?.id } : {}),
      ...(resolvedCityName ? { cityName: resolvedCityName } : {}),
      ...(booking.activityName ? { activityName: booking.activityName } : {}),
      ...(booking.venueName ? { venueName: booking.venueName } : {}),
      ...(booking.venueAddress ? { venueAddress: booking.venueAddress } : {}),
      ...(booking.venueArea ? { venueArea: booking.venueArea } : {}),
      ...(resolvedCityName || booking.venueCity
        ? { venueCity: resolvedCityName || booking.venueCity }
        : {}),
      startTime: startDate.toISOString(),
      endTime: endDate.toISOString(),
      durationMins,
      status,
      ...(options?.actualStartTime ? { actualStartTime: options.actualStartTime } : {}),
      ...(options?.actualEndTime ? { actualEndTime: options.actualEndTime } : {}),
      ...(options?.eventTimestamp ? { eventTimestamp: options.eventTimestamp } : {}),
      ...(options?.eventId ? { eventId: options.eventId } : {}),
      ...(options?.actorType ? { actorType: options.actorType } : {}),
      ...(options?.actorId ? { actorId: options.actorId } : {}),
      ...(options?.endedByActorType ? { endedByActorType: options.endedByActorType } : {}),
      ...(options?.endedByActorId ? { endedByActorId: options.endedByActorId } : {}),
      ...(booking.totalAmount !== undefined ? { bookingAmount: booking.totalAmount } : {}),
      ...(booking.platformFee !== undefined ? { platformFeeAmount: booking.platformFee } : {}),
      ...(booking.baseTotal !== undefined ? { companionNetAmount: booking.baseTotal } : {}),
      ...(booking.paymentStatus ? { paymentStatus: booking.paymentStatus } : { paymentStatus: 'unpaid' }),
      ...(booking.bookingMode ? { bookingMode: booking.bookingMode } : {}),
      ...(options?.acceptExpiresAt ? { acceptExpiresAt: options.acceptExpiresAt } : {}),
      ...(booking.paymentDueAt ? { paymentDueAt: new Date(booking.paymentDueAt).toISOString() } : {}),
      ...(options?.policyVersion ? { policyVersion: options.policyVersion } : {}),
      ...(options?.deliveryStatus ? { deliveryStatus: options.deliveryStatus } : {}),
      ...(options?.cancelReason ? { cancelReason: options.cancelReason } : {}),
    };
  }

  // ── CREATE BOOKING REQUEST ────────────────────────────────────────────────
  async createBooking(customerId: string, dto: CreateBookingDto) {
    if (dto.safetyAcknowledged !== true) {
      throw new BadRequestException(
        'Safety agreement must be acknowledged before booking.',
      );
    }
    const customerRecord = await this.prisma.customer.findUnique({
      where: { id: customerId },
      select: { kycStatus: true },
    });
    if (
      !customerRecord ||
      String(customerRecord.kycStatus || '').toLowerCase() !== 'verified'
    ) {
      try {
        const recentKycNotif = await this.prisma.customerNotification?.findFirst?.({
          where: {
            customerId,
            category: 'kyc',
            isRead: false,
            createdAt: { gte: new Date(Date.now() - 10 * 60 * 1000) },
          },
          select: { id: true },
        });
        if (!recentKycNotif && this.prisma.customerNotification?.create) {
          await this.prisma.customerNotification.create({
            data: {
              customerId,
              title: 'KYC Verification Required',
              description:
                'Complete your identity verification via DigiLocker or ID photo upload to send booking requests.',
              category: 'kyc',
              icon: 'shield-check-outline',
              stack: 'KYCStack',
              route: 'KYCIntroScreen',
            },
          });
          await this.fcmService?.sendToCustomer?.(customerId, {
            title: 'KYC Verification Required',
            body: 'Complete your identity verification to book a companion.',
            category: 'kyc',
            stack: 'KYCStack',
            route: 'KYCIntroScreen',
          } as any).catch?.(() => {});
        }
      } catch (err: any) {
        this.logger.warn(`KYC-required notification skipped: ${err?.message || 'unknown error'}`);
      }
      throw new ForbiddenException({
        message: 'Complete KYC verification before booking a companion.',
        code: 'KYC_REQUIRED',
      });
    }
    const isBlocked = await this.prisma.customerBlock.findFirst({
      where: { blockerId: customerId, blockedId: dto.companionId },
    });
    if (isBlocked) {
      throw new BadRequestException('You cannot book a companion you have blocked.');
    }
    const actId = dto.activityId;
    const durationHours = Number(dto.durationHours);
    this.companionClient?.invalidateCompanionDetailCache?.(dto.companionId);
    const pricing = await this.calculateAuthoritativePricing(
      dto.companionId,
      actId,
      durationHours,
    );
    if (
      (dto.quotedTotalAmount !== undefined &&
        Math.round(pricing.totalAmount) !== Math.round(Number(dto.quotedTotalAmount))) ||
      (dto.quotedHourlyRate !== undefined &&
        Math.round(pricing.baseRate) !== Math.round(Number(dto.quotedHourlyRate)))
    ) {
      throw new ConflictException({
        message: `Companion price updated to ₹${Math.round(pricing.baseRate).toLocaleString('en-IN')}/hr (total ₹${Math.round(pricing.totalAmount).toLocaleString('en-IN')}). Please review the updated quote before confirming.`,
        code: 'PRICE_CHANGED',
        latestQuote: pricing,
      });
    }
    const {
      multiplier,
      baseRate,
      baseTotal,
      platformFee,
      taxAmount,
      totalAmount,
    } = pricing;

    const vName = dto.venue?.name || dto.venueName;
    const venueMeta = await this.resolveVenueAndCity(
      dto.venue,
      vName,
      customerId,
      dto.companionId,
    );
    const vArea = venueMeta.area;
    const vCity = venueMeta.city;
    const vType = dto.venue?.venueType || 'UNVERIFIED';
    const vMeeting = dto.venue?.meetingPoint || '';
    const vLandmark = dto.venue?.landmark || '';
    const vApproved = venueMeta.isApproved;
    const vId = venueMeta.venueId;
    const startDate = new Date(dto.scheduledStart);
    if (!Number.isFinite(startDate.getTime())) {
      throw new BadRequestException(
        'A valid scheduled start time is required.',
      );
    }
    const timeStr = dto.time;
    const activityTitle = dto.activityName;
    const liveBundle = pricing._bundle;
    const bookingPolicy = resolveBookingPolicy(liveBundle?.systemConfig);
    // P0-07: Validate booking date/time against the authoritative venue timezone
    // (default Asia/Kolkata), never failing because the customer device is abroad/UTC.
    const authoritativeTimeZone = bookingPolicy.timezone || 'Asia/Kolkata';
    this.assertLocalScheduleMatches(
      startDate,
      dto.date,
      dto.time,
      authoritativeTimeZone,
    );
    if (startDate.getTime() <= Date.now()) {
      throw new BadRequestException(
        'Selected booking time is in the past. Please choose a future time slot.',
      );
    }
    if (
      dto.policyVersion &&
      bookingPolicy.policyVersion &&
      dto.policyVersion !== bookingPolicy.policyVersion
    ) {
      throw new ConflictException({
        message: 'Booking policy was updated. Please refresh available slots before confirming.',
        code: 'POLICY_CHANGED',
      });
    }
    if (!isAllowedDurationHours(durationHours, bookingPolicy)) {
      throw new BadRequestException({
        message: `Booking duration must be one of: ${bookingPolicy.durationOptionsHours.join(', ')} hour(s).`,
        code: 'INVALID_DURATION',
      });
    }
    const timingEval = evaluateBookingTiming(
      startDate,
      new Date(),
      bookingPolicy,
      (dto as any).bookingMode,
      durationHours,
    );
    if (!timingEval.ok) {
      throw new BadRequestException({ message: timingEval.message, code: timingEval.code });
    }
    const bookingTiming = timingEval.timing;

    // P1 #05: Re-validate requested bookingMode eligibility against live Companion status server-side.
    // Never trust client bookingMode to bypass online/opt-in/vacation rules.
    if (this.companionClient?.getCompanionById) {
      const compEligibility = await this.companionClient
        .getCompanionById(dto.companionId)
        .catch(() => null);
      if (compEligibility) {
        if (bookingTiming.bookingMode === 'book_now') {
          const bookNowFlag =
            compEligibility.isBookNowAvailable ??
            compEligibility.acceptsBookNow ??
            compEligibility.isOnline;
          if (bookNowFlag === false) {
            throw new BadRequestException(
              'This companion is offline right now. Please switch to Schedule Later to pick an upcoming slot.',
            );
          }
        } else if (bookingTiming.bookingMode === 'scheduled') {
          if (compEligibility.acceptsScheduled === false) {
            throw new BadRequestException(
              compEligibility.unavailableReason === 'vacation_mode'
                ? 'This companion is currently on vacation and not accepting scheduled bookings.'
                : 'This companion is not accepting scheduled bookings right now.',
            );
          }
        }
      }
    }

    const maxDaily = Number(liveBundle?.appConfig?.maxDailyBookingsPerUser);
    if (Number.isFinite(maxDaily) && maxDaily > 0 && this.prisma.customerBooking?.count) {
      const dayStart = new Date();
      dayStart.setUTCHours(0, 0, 0, 0);
      const todayCount = await this.prisma.customerBooking.count({
        where: {
          customerId,
          createdAt: { gte: dayStart },
          status: { notIn: ['cancelled', 'declined', 'expired'] },
        },
      });
      if (todayCount >= maxDaily) {
        throw new BadRequestException(
          `Daily booking limit reached (${maxDaily} bookings per day).`,
        );
      }
    }

    // Double-booking conflict check with EXACT total gap between sessions (default 30 min TOTAL, not 60).
    const proposedEnd = new Date(startDate.getTime() + durationHours * 60 * 60 * 1000);
    const gapMinutes = bookingPolicy.betweenSessionGapMinutes;
    const gapMs = gapMinutes * 60 * 1000;
    const enforceConflictCheck =
      liveBundle?.systemConfig?.booking?.overlappingSessionConflictDetection !== false;
    const exactConflict = enforceConflictCheck
      ? await this.prisma.customerBooking.findFirst({
          where: {
            companionId: dto.companionId,
            date: startDate,
            time: timeStr,
            status: { in: ['accepted', 'confirmed', 'in_progress'] },
          },
          select: { id: true },
        })
      : null;

    let hasOverlapConflict = Boolean(exactConflict);
    if (!hasOverlapConflict && enforceConflictCheck && this.prisma.customerBooking.findMany) {
      const candidateActive = await this.prisma.customerBooking.findMany({
        where: {
          companionId: dto.companionId,
          status: { in: ['accepted', 'confirmed', 'in_progress'] },
          date: {
            gte: new Date(startDate.getTime() - (10 * 60 * 60 * 1000 + gapMs)),
            lt: new Date(proposedEnd.getTime() + gapMs),
          },
        },
        select: { id: true, date: true, durationHours: true },
      });
      hasOverlapConflict = candidateActive.some((b: any) => {
        const bStart = new Date(b.date).getTime();
        const bEnd = bStart + Math.max(1, Number(b.durationHours) || 1) * 60 * 60 * 1000;
        return hasSessionGapConflict(
          startDate.getTime(),
          proposedEnd.getTime(),
          bStart,
          bEnd,
          gapMinutes,
        );
      });
    }

    if (hasOverlapConflict) {
      throw new ConflictException(
        `Companion already has a confirmed session within the required ${gapMinutes}-minute gap window (409 Conflict)`,
      );
    }

    // Customer-side double-booking guard: prevent the same customer from booking
    // two different companions within the same session + 30-min total gap window.
    if (enforceConflictCheck && this.prisma.customerBooking.findMany) {
      const customerActive = await this.prisma.customerBooking.findMany({
        where: {
          customerId,
          status: { in: ['accepted', 'confirmed', 'in_progress'] },
          date: {
            gte: new Date(startDate.getTime() - (10 * 60 * 60 * 1000 + gapMs)),
            lt: new Date(proposedEnd.getTime() + gapMs),
          },
        },
        select: { id: true, date: true, durationHours: true },
      });
      const hasCustomerOverlap = (customerActive || []).some((b: any) => {
        const bStart = new Date(b.date).getTime();
        const bEnd = bStart + Math.max(1, Number(b.durationHours) || 1) * 60 * 60 * 1000;
        return hasSessionGapConflict(
          startDate.getTime(),
          proposedEnd.getTime(),
          bStart,
          bEnd,
          gapMinutes,
        );
      });
      if (hasCustomerOverlap) {
        throw new ConflictException(
          `You already have another confirmed booking within the required ${gapMinutes}-minute gap window.`,
        );
      }
    }

    // P0-06: Fail-closed live availability check matching slotId/isoStart (not display time alone).
    if (this.companionClient?.getCompanionAvailability) {
      let availFailed = false;
      const availRes = await this.companionClient
        .getCompanionAvailability(dto.companionId, {
          startDate: dto.date,
          bookingMode: bookingTiming.bookingMode,
          days: 1,
          durationHours,
        })
        .catch(() => {
          availFailed = true;
          return null;
        });
      if (availFailed || !availRes) {
        throw new ServiceUnavailableException(
          'Unable to verify companion availability right now. Please try again shortly.',
        );
      }
      const dayEntry = Array.isArray(availRes?.days) ? availRes.days[0] : null;
      if (!dayEntry) {
        throw new ConflictException({
          message: 'No live availability returned for the selected date.',
          code: 'SLOT_EXPIRED',
        });
      }
      const blockedStatuses = ['vacation', 'blocked_date', 'day_off', 'offline', 'no_slots'];
      if (blockedStatuses.includes(dayEntry.status)) {
        throw new ConflictException({
          message: dayEntry.reason || 'Selected time slot is no longer available.',
          code: dayEntry.reasonCode || 'NO_NEAR_SLOT',
        });
      }
      const daySlots = Array.isArray(dayEntry.slots) ? dayEntry.slots : [];
      if (daySlots.length === 0) {
        throw new ConflictException({
          message: dayEntry.reason || 'No open slots remain for the selected date and duration.',
          code: dayEntry.reasonCode || 'NO_NEAR_SLOT',
        });
      }
      const targetStartMs = startDate.getTime();
      const matchedSlot = daySlots.find((s: any) => {
        if (dto.slotId && s.slotId && s.slotId === dto.slotId) {
          return true;
        }
        if (s.isoStart) {
          const sMs = Date.parse(s.isoStart);
          if (Number.isFinite(sMs) && Math.abs(sMs - targetStartMs) <= 60_000) {
            return true;
          }
        }
        return false;
      });
      if (!matchedSlot || !matchedSlot.available) {
        throw new ConflictException({
          message: matchedSlot?.reason || 'Selected time slot is no longer available.',
          code: matchedSlot?.reasonCode || 'SLOT_EXPIRED',
        });
      }
    }

    // Idempotency / Double-tap check — if duplicate pending/confirmed booking exists, return it
    const existingDuplicate = await this.prisma.customerBooking.findFirst({
      where: {
        customerId,
        companionId: dto.companionId,
        date: startDate,
        time: timeStr,
        status: {
          in: ['pending', 'counter_proposed', 'accepted', 'confirmed'],
        },
      },
    });

    if (existingDuplicate) {
      const companionRequestStatus =
        await this.notifyCompanionBackendOfNewBooking(
          existingDuplicate,
          customerId,
          bookingTiming,
          { venueLat: venueMeta.lat, venueLng: venueMeta.lng, slotId: dto.slotId, policyVersion: bookingPolicy.policyVersion },
        );
      return {
        ...this.buildBookingResponse(existingDuplicate),
        bookingMode: existingDuplicate.bookingMode ?? bookingTiming.bookingMode,
        acceptExpiresAt: bookingTiming.acceptExpiresAt.toISOString(),
        paymentHoldMinutes: bookingTiming.paymentHoldMinutes,
        betweenSessionGapMinutes: gapMinutes,
        companionRequestStatus: companionRequestStatus ? 'sent' : 'unavailable',
        deliveryStatus: companionRequestStatus ? 'delivered' : 'delivery_failed',
        retryAvailable: !companionRequestStatus,
      };
    }

    let booking: any = null;
    for (let refAttempt = 0; refAttempt < 5; refAttempt++) {
      const generatedRef = generateShortBookingRef();
      try {
        booking = await this.prisma.$transaction(async (tx) => {
          return tx.customerBooking.create({
            data: {
              bookingRef: generatedRef,
              bookingMode: bookingTiming.bookingMode,
              customerId,
              companionId: dto.companionId,
              companionName: dto.companionName,
              activityId: actId,
              activityName: activityTitle,
              activityIcon: dto.activityIcon,
              venueId: vId,
              venueName: vName,
              venueAddress:
                dto.venueAddress || `${vName}, ${vArea} ${vCity}`.trim(),
              venueArea: vArea,
              venueCity: vCity,
              venueType: vType,
              safetyAcknowledged: dto.safetyAcknowledged,
              meetingPoint: vMeeting,
              landmark: vLandmark,
              isApproved: vApproved,
              date: startDate,
              time: timeStr,
              durationHours,
              specialInstructions: dto.specialInstructions,
              baseRate,
              durationMultiplier: multiplier,
              baseTotal,
              platformFee,
              taxAmount,
              totalAmount,
              status: 'pending',
            },
          });
        });
        break;
      } catch (err) {
        if (isUniqueBookingRefError(err) && refAttempt < 4) {
          continue;
        }
        throw err;
      }
    }

    this.logger.log('Booking request and server-calculated price were stored.');

    // P0-08: Wait for Companion Backend delivery acknowledgement BEFORE creating
    // or sending any "Booking Request Sent" notification to the customer.
    const companionRequestStatus =
      await this.notifyCompanionBackendOfNewBooking(booking, customerId, bookingTiming, {
        venueLat: venueMeta.lat,
        venueLng: venueMeta.lng,
        slotId: dto.slotId,
        policyVersion: bookingPolicy.policyVersion,
      });

    const deliveryStatus = companionRequestStatus ? 'delivered' : 'delivery_failed';
    await this.prisma.customerNotification?.create?.({
      data: {
        customerId,
        title: companionRequestStatus ? 'Booking Request Sent' : 'Request Delivery Pending',
        description: companionRequestStatus
          ? `Your request (${booking.bookingRef}) was delivered to ${dto.companionName || 'companion'}.`
          : `Your booking (${booking.bookingRef}) is saved, but delivery to ${dto.companionName || 'companion'} is delayed. Retry is available.`,
        category: 'request',
        icon: companionRequestStatus ? 'calendar-clock' : 'alert-circle-outline',
        iconColor: companionRequestStatus ? '#D4AF37' : '#F59E0B',
        route: 'BookingDetailScreen',
        stack: 'BookingsTab',
        routeParams: { bookingId: booking.id },
      },
    }).catch?.(() => undefined);

    if (companionRequestStatus) {
      void this.fcmService?.sendToCustomer(customerId, {
        title: 'Booking Request Sent',
        body: `Your request (${booking.bookingRef || booking.id}) was delivered to ${dto.companionName || 'your companion'}.`,
        category: 'booking',
        route: 'BookingDetailScreen',
        stack: 'BookingsTab',
        routeParams: { bookingId: booking.id },
      }).catch(() => undefined);
    }

    // S2S Sync to Admin Backend (including bookingMode, deadlines, policyVersion, deliveryStatus)
    if (this.companionClient) {
      const client = this.companionClient;
      const calcDurationMs = (booking.durationHours || 1) * 60 * 60 * 1000;
      const calcEndDate = new Date(startDate.getTime() + calcDurationMs);
      this.buildAdminBookingSyncPayload(booking, 'pending', {
        startDate,
        endDate: calcEndDate,
        cityId: venueMeta.cityId,
        cityName: vCity || undefined,
        customer: venueMeta.customer,
        acceptExpiresAt: bookingTiming.acceptExpiresAt.toISOString(),
        policyVersion: bookingPolicy.policyVersion,
        deliveryStatus,
      })
        .then((syncPayload) => client.syncBookingToAdmin(syncPayload))
        .catch(() => {});
    }

    return {
      ...this.buildBookingResponse(booking),
      bookingMode: bookingTiming.bookingMode,
      acceptExpiresAt: bookingTiming.acceptExpiresAt.toISOString(),
      paymentHoldMinutes: bookingTiming.paymentHoldMinutes,
      betweenSessionGapMinutes: gapMinutes,
      companionRequestStatus: companionRequestStatus ? 'sent' : 'unavailable',
      deliveryStatus,
      retryAvailable: !companionRequestStatus,
    };
  }

  // ── LIST BOOKINGS ─────────────────────────────────────────────────────────
  async listBookings(customerId: string, filter?: string) {
    const where: any = { customerId };

    if (filter === 'pending') {
      where.status = { in: ['pending', 'counter_proposed'] };
    } else if (filter === 'accepted') {
      where.status = { in: ['accepted', 'payment_pending', 'confirmed', 'in_progress'] };
    } else if (filter === 'history') {
      where.status = {
        in: ['completed', 'declined', 'cancelled', 'expired', 'refunded', 'disputed'],
      };
    }

    const bookings = await this.prisma.customerBooking.findMany({
      where,
      include: { sessions: { orderBy: { createdAt: 'desc' } } },
      orderBy: { createdAt: 'desc' },
    });

    try {
      const counts = await this.prisma.customerBooking.groupBy({
        by: ['status'],
        where: { customerId },
        _count: { status: true },
      });
      const statusMap: Record<string, number> = {};
      let totalAll = 0;
      for (const c of counts) {
        statusMap[c.status] = c._count.status;
        totalAll += c._count.status;
      }
      const pendingCount =
        (statusMap['pending'] || 0) + (statusMap['counter_proposed'] || 0);
      const acceptedCount =
        (statusMap['accepted'] || 0) +
        (statusMap['confirmed'] || 0) +
        (statusMap['in_progress'] || 0);
      const completedCount = statusMap['completed'] || 0;
      const cancelledCount = statusMap['cancelled'] || 0;

      this.logger.log(
        `[Customer Bookings] customerId: ${customerId} | Database: customer_bookings | Total: ${totalAll} | Pending: ${pendingCount} | Accepted: ${acceptedCount} | Completed: ${completedCount} | Cancelled: ${cancelledCount} | Filter: ${filter || 'all'} | Returned: ${bookings.length}`,
      );
    } catch {
      // Safe fallback if groupBy fails
    }

    return bookings.map((b) => this.buildBookingResponse(b));
  }

  // ── GET BOOKING DETAIL ────────────────────────────────────────────────────
  async getBooking(customerId: string, bookingId: string) {
    if (!this.companionClient?.getCachedMasterBundle?.()) {
      await this.companionClient?.getMasterDataBundle?.()?.catch?.(() => null);
    }
    const cleanId = (bookingId || '').trim();
    const booking = await this.prisma.customerBooking.findFirst({
      where: {
        customerId,
        OR: [
          { id: cleanId },
          { bookingRef: cleanId },
          { sessions: { some: { id: cleanId } } },
        ],
      },
      include: { sessions: { orderBy: { createdAt: 'desc' } } },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    return this.buildBookingResponse(booking);
  }

  private async loadPaidOrdersForBooking(
    customerId: string,
    bookingId: string,
  ): Promise<PaidOrderLike[]> {
    if (this.prisma.customerRazorpayOrder?.findMany) {
      const list = await this.prisma.customerRazorpayOrder.findMany({
        where: { bookingId, customerId, status: 'paid' },
        orderBy: { createdAt: 'asc' },
      });
      return Array.isArray(list) ? (list as PaidOrderLike[]) : [];
    }
    if (this.prisma.customerRazorpayOrder?.findFirst) {
      const single = await this.prisma.customerRazorpayOrder.findFirst({
        where: { bookingId, customerId, status: 'paid' },
        orderBy: { updatedAt: 'desc' },
      });
      return single ? [single as PaidOrderLike] : [];
    }
    return [];
  }

  private computeRefundQuoteData(
    booking: any,
    paidOrders: PaidOrderLike[] = [],
    actor: RefundActor = 'customer',
  ) {
    const now = new Date();
    const bookingTime = new Date(booking.date);
    const diffHours =
      (bookingTime.getTime() - now.getTime()) / (1000 * 60 * 60);

    const { version: policyVersion, isSandboxPolicy } =
      resolveRefundPolicyVersion(booking);
    const { refundPercent, policyApplied } = computeTierPercent(
      diffHours,
      policyVersion,
      actor,
    );

    const breakdown = computeCapturedAmountBreakdownPaise(paidOrders, booking);
    const isPaid =
      booking.paymentStatus === 'completed' || breakdown.totalCapturedPaise > 0;

    // Authoritative integer-paise calculation on captured amount (never mutable booking.totalAmount).
    const primaryRefundPaise = isPaid
      ? Math.round((breakdown.primaryCapturedPaise * refundPercent) / 100)
      : 0;
    const refundableAmountPaise = isPaid
      ? Math.min(
          breakdown.totalCapturedPaise,
          primaryRefundPaise + breakdown.duplicateExtraPaise,
        )
      : 0;
    const cancellationFeePaise = isPaid
      ? Math.max(0, breakdown.totalCapturedPaise - refundableAmountPaise)
      : 0;

    const totalAmount = paiseToRupees(breakdown.totalCapturedPaise);
    const refundableAmount = paiseToRupees(refundableAmountPaise);
    const cancellationFee = paiseToRupees(cancellationFeePaise);
    const duplicateCaptureAmount = paiseToRupees(breakdown.duplicateExtraPaise);

    const isProd = process.env.NODE_ENV === 'production';
    const hasLiveCreditsApproved =
      process.env.ALLOW_LIVE_CREDIT_REFUNDS === 'true';
    const creditRefundMode: 'live' | 'demo' | 'disabled' =
      isProd && hasLiveCreditsApproved
        ? 'live'
        : !isProd
          ? 'demo'
          : 'disabled';
    const alreadyRefunded =
      booking.paymentStatus === 'refunded' ||
      booking.refundStatus === 'processing' ||
      booking.refundStatus === 'completed';

    return {
      diffHours,
      policyVersion,
      isSandboxPolicy,
      policyTiers: getRefundPolicyTiers(policyVersion),
      refundPercent: isPaid ? refundPercent : 0,
      policyApplied,
      totalAmount,
      paidAmountPaise: breakdown.totalCapturedPaise,
      primaryCapturedPaise: breakdown.primaryCapturedPaise,
      duplicateCaptureAmountPaise: breakdown.duplicateExtraPaise,
      duplicateCaptureAmount,
      paidOrderCount: breakdown.paidOrderCount,
      capturedPaymentIds: breakdown.capturedPaymentIds,
      primaryOrder: breakdown.primaryOrder,
      isPaid,
      refundableAmountPaise,
      cancellationFeePaise,
      refundableAmount,
      cancellationFee,
      paidWithCredits: breakdown.paidWithCredits,
      creditPaidAmount: paiseToRupees(breakdown.creditPaidPaise),
      creditPaidBucket: breakdown.creditPaidBucket,
      creditRefundMode,
      alreadyRefunded,
    };
  }

  // ── GET REFUND QUOTE (Preview Before Cancellation) ────────────────────────
  async getRefundQuote(customerId: string, bookingId: string) {
    const cleanId = (bookingId || '').trim();
    const booking = await this.prisma.customerBooking.findFirst({
      where: {
        customerId,
        OR: [{ id: cleanId }, { bookingRef: cleanId }],
      },
    });
    if (!booking) throw new NotFoundException('Booking not found');

    const paidOrders = await this.loadPaidOrdersForBooking(
      customerId,
      booking.id,
    );
    const q = this.computeRefundQuoteData(booking, paidOrders, 'customer');
    const isTestBooking = booking.paymentMode === 'test' || q.isSandboxPolicy;
    const creditMethodEnabled = q.paidWithCredits || q.creditRefundMode !== 'disabled';
    const creditIsTest = q.paidWithCredits
      ? q.creditPaidBucket === 'test'
      : q.creditRefundMode === 'demo' || isTestBooking;
    const quoteExpiresAt = new Date(Date.now() + REFUND_QUOTE_TTL_MS).toISOString();
    const quoteId = `rq_${booking.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12)}_${Date.now()}`;

    const availableMethods = q.paidWithCredits
      ? [
          {
            id: 'cobuddy_credits' as const,
            label: `Return to CoBuddy Credits (${q.creditPaidBucket})`,
            description:
              'Original payment used CoBuddy Credits. Refunds return to the same eligible credit bucket and cannot be withdrawn.',
            processingTime: 'Instant',
            requiresConsent: false,
            isTestMode: q.creditPaidBucket === 'test',
            enabled: true,
            disabledReason: null,
          },
        ]
      : [
          {
            id: 'original_payment' as const,
            label: 'Original Payment Method',
            description:
              'Refund back to the original UPI, card, or bank account via Razorpay.',
            processingTime: '5–7 business days (bank dependent)',
            requiresConsent: false,
            isTestMode: booking.paymentMode === 'test',
            enabled: true,
            disabledReason: null,
          },
          {
            id: 'cobuddy_credits' as const,
            label: creditIsTest
              ? 'Instant CoBuddy Credits (DEMO ONLY)'
              : 'Instant CoBuddy Credits',
            description: creditIsTest
              ? 'Optional demo-only booking credit (Test Credits bucket — no real money, non-withdrawable).'
              : 'Optional booking-only credits for future CoBuddy bookings. Cannot be withdrawn to cash, UPI, or bank.',
            processingTime: 'Instant',
            requiresConsent: true,
            isTestMode: creditIsTest,
            enabled: creditMethodEnabled,
            disabledReason: creditMethodEnabled
              ? null
              : 'Live CoBuddy Credits refunds are pending compliance approval. Use Original Payment Method.',
          },
        ];

    return {
      quoteId,
      quoteExpiresAt,
      policyVersion: q.policyVersion,
      isSandboxPolicy: q.isSandboxPolicy,
      policyTiers: q.policyTiers,
      bookingId: booking.id,
      status: booking.status,
      paymentStatus: booking.paymentStatus,
      paymentMode: booking.paymentMode ?? (booking.paymentMode === 'test' ? 'test' : null),
      isPaid: q.isPaid,
      currency: 'INR',
      totalAmount: q.totalAmount,
      paidAmountPaise: q.paidAmountPaise,
      refundableAmountPaise: q.refundableAmountPaise,
      cancellationFeePaise: q.cancellationFeePaise,
      duplicateCaptureAmount: q.duplicateCaptureAmount,
      duplicateCaptureAmountPaise: q.duplicateCaptureAmountPaise,
      capturedPaymentsCount: q.paidOrderCount,
      capturedPaymentIds: q.capturedPaymentIds,
      hoursBeforeStart: Math.round(q.diffHours),
      refundPercent: q.refundPercent,
      policyApplied: q.policyApplied,
      refundableAmount: q.refundableAmount,
      cancellationFee: q.cancellationFee,
      paidWithCredits: q.paidWithCredits,
      creditPaidAmount: q.creditPaidAmount,
      creditPaidBucket: q.creditPaidBucket,
      alreadyRefunded: q.alreadyRefunded,
      refundStatus: booking.refundStatus ?? 'none',
      refundMethod: booking.refundMethod ?? null,
      refundId: booking.refundId ?? null,
      creditRefundMode: q.creditRefundMode,
      defaultRefundMethod: q.paidWithCredits ? 'cobuddy_credits' : 'original_payment',
      availableMethods,
    };
  }

  // ── CANCEL BOOKING (Tiered Refund Calculation + Explicit Refund Choice) ───
  async cancelBooking(
    customerId: string,
    bookingId: string,
    dto: CancelBookingDto,
  ) {
    const booking = await this.prisma.customerBooking.findFirst({
      where: { id: bookingId, customerId },
    });
    if (!booking) throw new NotFoundException('Booking not found');

    const cancellableStatuses = [
      'pending',
      'counter_proposed',
      'accepted',
      'confirmed',
    ];
    if (!cancellableStatuses.includes(booking.status)) {
      throw new BadRequestException(
        `Cannot cancel a booking with status: ${booking.status}`,
      );
    }

    const paidOrders = await this.loadPaidOrdersForBooking(customerId, bookingId);
    const q = this.computeRefundQuoteData(booking, paidOrders, 'customer');
    if (q.alreadyRefunded) {
      throw new BadRequestException(
        'A refund has already been initiated or completed for this booking.',
      );
    }

    // Reject expired or version-mismatched quote so the customer always reviews fresh terms.
    if (dto.expectedQuoteExpiresAt) {
      const expMs = new Date(dto.expectedQuoteExpiresAt).getTime();
      if (!Number.isFinite(expMs) || expMs < Date.now()) {
        throw new ConflictException(
          'Your refund quote has expired. Please review the refreshed refund quote before confirming.',
        );
      }
    }
    if (
      dto.expectedPolicyVersion &&
      dto.expectedPolicyVersion !== q.policyVersion
    ) {
      throw new ConflictException(
        'The refund policy changed since your quote was loaded. Please refresh and review the updated quote.',
      );
    }

    const actualRefundAmount = q.refundableAmount;
    const isProd = process.env.NODE_ENV === 'production';

    // Determine authoritative refund destination (never force wallet refunds!)
    let chosenMethod: 'original_payment' | 'cobuddy_credits' = q.paidWithCredits
      ? 'cobuddy_credits'
      : dto.refundMethod === 'cobuddy_credits'
        ? 'cobuddy_credits'
        : 'original_payment';
    let targetCreditBucket: 'paid' | 'promo' | 'test' | null = null;
    let refundConsentAt: Date | null = null;
    let providerPreClaimed = false;
    let providerRefundId: string | null = null;
    let providerRefundFinal = false;
    let providerRefundPendingRetry = false;
    let refundSourceLabel = 'Razorpay';
    let providerErrorNote: string | null = null;
    const orderRefundPlans: Array<{
      orderId?: string | null;
      paymentId?: string | null;
      amountPaise: number;
      refundId: string | null;
      state: 'completed' | 'processing' | 'pending_retry';
      isTestMode: boolean;
      sourceLabel: string;
      receiptKey: string;
    }> = [];

    if (actualRefundAmount > 0) {
      if (q.paidWithCredits && q.creditPaidBucket) {
        // Bookings paid with credits ALWAYS return to the exact same eligible bucket.
        chosenMethod = 'cobuddy_credits';
        targetCreditBucket = q.creditPaidBucket;
        refundSourceLabel = `CoBuddy Credits (${targetCreditBucket})`;
      } else if (chosenMethod === 'cobuddy_credits') {
        if (dto.refundCreditConsent !== true) {
          throw new BadRequestException(
            'Explicit consent is required to receive refunds as booking-only CoBuddy Credits.',
          );
        }
        if (isProd && q.creditRefundMode !== 'live') {
          throw new ForbiddenException(
            'Instant CoBuddy Credits refunds are not enabled in production yet. Please choose Original Payment Method.',
          );
        }
        refundConsentAt = new Date();
        // Demo/test mode credits MUST stay isolated in testCredits — never paidCredits.
        targetCreditBucket =
          isProd && q.creditRefundMode === 'live' && booking.paymentMode !== 'test'
            ? 'paid'
            : 'test';
        refundSourceLabel =
          targetCreditBucket === 'test'
            ? 'CoBuddy Credits (Test/Demo)'
            : 'CoBuddy Credits (Paid)';
      } else {
        // Default: Original Payment Method via lookup-first safe Razorpay refund helper
        const keyId = process.env.RAZORPAY_KEY_ID;
        const keySecret = process.env.RAZORPAY_KEY_SECRET;
        const canIssueProviderRefund =
          paidOrders.length > 0 &&
          paidOrders.some(
            (ord) =>
              Boolean(ord?.paymentId) &&
              !String(ord?.paymentId || '').startsWith('pay_sim_'),
          ) &&
          Boolean(keyId && keySecret);

        if (canIssueProviderRefund) {
          // Claim cancellation/refund lock atomically BEFORE calling Razorpay to prevent duplicate refunds.
          if (this.prisma.customerBooking.updateMany) {
            const preClaim = await this.prisma.customerBooking.updateMany({
              where: {
                id: bookingId,
                customerId,
                status: { in: cancellableStatuses as any },
                paymentStatus: 'completed',
                OR: [
                  { refundStatus: null },
                  { refundStatus: { notIn: ['processing', 'completed', 'pending_retry'] } },
                ],
              } as any,
              data: {
                status: 'cancelled',
                refundStatus: 'processing',
                cancelReason: dto.reason,
                cancelledAt: new Date(),
                refundAmount: actualRefundAmount,
                refundMethod: chosenMethod,
              } as any,
            });
            if (!preClaim.count) {
              throw new BadRequestException(
                'Booking cancellation or refund is already being processed.',
              );
            }
            providerPreClaimed = true;
          }

          let remainingPaise = q.refundableAmountPaise;
          for (let i = 0; i < paidOrders.length && remainingPaise > 0; i += 1) {
            const ord = paidOrders[i];
            const ordCapPaise = Math.min(remainingPaise, toPaise(ord.amount));
            if (ordCapPaise <= 0) continue;
            remainingPaise -= ordCapPaise;
            const ordSuffix =
              i === 0 ? '' : String(ord.orderId || `ext${i}`).slice(-8);
            const receiptKey = makeRefundReceiptKey(bookingId, ordSuffix);
            const ordIsTest = Boolean(
              ord.isTestMode ?? booking.paymentMode === 'test',
            );
            if (!ord.paymentId || String(ord.paymentId).startsWith('pay_sim_')) {
              orderRefundPlans.push({
                orderId: ord.orderId,
                paymentId: ord.paymentId || null,
                amountPaise: ordCapPaise,
                refundId: null,
                state: 'pending_retry',
                isTestMode: ordIsTest,
                sourceLabel: 'Razorpay (Pending Retry)',
                receiptKey,
              });
              providerRefundPendingRetry = true;
              continue;
            }
            const safeRefund = await lookupAndSafelyIssueRazorpayRefund({
              bookingId,
              customerId,
              paymentId: ord.paymentId,
              amountPaise: ordCapPaise,
              bookingIsTestMode: ordIsTest,
              policyVersion: q.policyVersion,
              reason: dto.reason || 'Customer cancelled',
              keyId: keyId!,
              keySecret: keySecret!,
              receiptKey,
            });
            if (safeRefund.state === 'processed' || safeRefund.state === 'processing') {
              orderRefundPlans.push({
                orderId: ord.orderId,
                paymentId: ord.paymentId,
                amountPaise: ordCapPaise,
                refundId: safeRefund.refundId,
                state: safeRefund.state === 'processed' ? 'completed' : 'processing',
                isTestMode: safeRefund.isTestMode,
                sourceLabel: safeRefund.isTestMode
                  ? 'Razorpay (Test Mode)'
                  : 'Razorpay',
                receiptKey,
              });
            } else {
              orderRefundPlans.push({
                orderId: ord.orderId,
                paymentId: ord.paymentId,
                amountPaise: ordCapPaise,
                refundId: null,
                state: 'pending_retry',
                isTestMode: safeRefund.isTestMode,
                sourceLabel:
                  safeRefund.state === 'mode_mismatch'
                    ? 'Razorpay (Mode Mismatch — Review)'
                    : 'Razorpay (Pending Retry)',
                receiptKey,
              });
              providerErrorNote =
                providerErrorNote ||
                safeRefund.error ||
                'Payment provider could not process the refund immediately. Your booking is cancelled and the refund is queued for safe retry.';
            }
          }
          if (remainingPaise > 0) {
            providerRefundPendingRetry = true;
          }
          providerRefundId =
            orderRefundPlans.find((p) => p.refundId)?.refundId ?? null;
          providerRefundPendingRetry =
            providerRefundPendingRetry ||
            orderRefundPlans.some((p) => p.state === 'pending_retry');
          providerRefundFinal =
            orderRefundPlans.length > 0 &&
            !providerRefundPendingRetry &&
            orderRefundPlans.every((p) => p.state === 'completed');
          if (orderRefundPlans.length > 0) {
            refundSourceLabel = orderRefundPlans[0].sourceLabel;
          }
        } else {
          // Never silently substitute credits when customer chose Original Payment Method.
          providerRefundPendingRetry = true;
          refundSourceLabel = 'Razorpay (Pending Configuration)';
          providerErrorNote =
            'Refund provider is not currently available. Your booking is cancelled and your refund obligation is marked Pending Retry.';
        }
      }
    }

    const isCreditRefund =
      actualRefundAmount > 0 &&
      chosenMethod === 'cobuddy_credits' &&
      Boolean(targetCreditBucket);
    const generatedRefundRef = providerRefundPendingRetry
      ? `PENDING_REF_${bookingId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24)}`
      : providerRefundId ||
        `REF_CR_${crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
    const refundStatusValue =
      actualRefundAmount <= 0
        ? 'none'
        : providerRefundPendingRetry
          ? 'pending_retry'
          : isCreditRefund || providerRefundFinal
            ? 'completed'
            : 'processing';
    const nextPaymentStatus =
      actualRefundAmount > 0 && (isCreditRefund || providerRefundFinal)
        ? 'refunded'
        : booking.paymentStatus;
    const isTestRefund =
      isCreditRefund
        ? targetCreditBucket === 'test'
        : booking.paymentMode === 'test' ||
          String(process.env.RAZORPAY_KEY_ID || '').startsWith('rzp_test_');

    let updated: any;
    if (actualRefundAmount > 0) {
      updated = await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.customerBooking.updateMany({
          where: providerPreClaimed
            ? ({
                id: bookingId,
                customerId,
                status: 'cancelled',
                refundStatus: 'processing',
              } as any)
            : ({
                id: bookingId,
                customerId,
                status: { in: cancellableStatuses as any },
                paymentStatus: 'completed',
                OR: [
                  { refundStatus: null },
                  { refundStatus: { notIn: ['processing', 'completed', 'pending_retry'] } },
                ],
              } as any),
          data: {
            status: 'cancelled',
            paymentStatus: nextPaymentStatus as any,
            cancelReason: dto.reason,
            cancelledAt: new Date(),
            refundMethod: chosenMethod,
            refundStatus: refundStatusValue,
            refundAmount: actualRefundAmount,
            refundId: providerRefundPendingRetry ? null : generatedRefundRef,
            ...(refundConsentAt ? { refundConsentAt } : {}),
          } as any,
        });
        if (!claimed.count) {
          throw new BadRequestException(
            'Booking cancellation or refund was already processed.',
          );
        }
        const nextBooking = await tx.customerBooking.findUnique({
          where: { id: bookingId },
        });
        await tx.customerSession?.updateMany?.({
          where: { bookingId },
          data: { status: 'cancelled' },
        });
        if (isCreditRefund && targetCreditBucket) {
          const bucketField =
            targetCreditBucket === 'promo'
              ? 'promoCredits'
              : targetCreditBucket === 'test'
                ? 'testCredits'
                : 'paidCredits';
          await tx.customerWallet.upsert({
            where: { customerId },
            update: {
              balance: { increment: actualRefundAmount },
              [bucketField]: { increment: actualRefundAmount },
            } as any,
            create: {
              customerId,
              balance: actualRefundAmount,
              paidCredits: targetCreditBucket === 'paid' ? actualRefundAmount : 0,
              promoCredits: targetCreditBucket === 'promo' ? actualRefundAmount : 0,
              testCredits: targetCreditBucket === 'test' ? actualRefundAmount : 0,
              currency: 'INR',
            } as any,
          });
        } else if (refundStatusValue === 'processing' || refundStatusValue === 'pending_retry') {
          await tx.customerWallet.updateMany?.({
            where: { customerId },
            data: { pendingRefunds: { increment: actualRefundAmount } },
          });
        }
        if (orderRefundPlans.length > 0 && !isCreditRefund) {
          for (let i = 0; i < orderRefundPlans.length; i += 1) {
            const plan = orderRefundPlans[i];
            const planAmount = paiseToRupees(plan.amountPaise);
            const planRef =
              plan.refundId ||
              `PENDING_REF_${bookingId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 18)}${orderRefundPlans.length > 1 ? `_${i}` : ''}`;
            const orderTag =
              orderRefundPlans.length > 1 && plan.orderId
                ? ` [order ${plan.orderId}]`
                : '';
            if (plan.refundId && plan.orderId && tx.customerRazorpayOrder?.updateMany) {
              await tx.customerRazorpayOrder.updateMany({
                where: { orderId: plan.orderId },
                data: { refundId: plan.refundId } as any,
              });
            }
            await tx.customerTransaction.create({
              data: {
                customerId,
                bookingId,
                type: 'refund',
                amount: planAmount,
                description:
                  plan.state === 'pending_retry'
                    ? `${plan.isTestMode ? '[TEST MODE] ' : ''}Cancellation recorded — refund pending retry (${q.refundPercent}% policy)${orderTag}`
                    : `${plan.isTestMode ? '[TEST MODE] ' : ''}Refund to original payment method for cancelled booking (${q.refundPercent}% policy)${orderTag}`,
                paymentSource: plan.sourceLabel,
                referenceId: planRef,
                creditBucket: targetCreditBucket,
                isTestMode: plan.isTestMode,
                status: plan.state === 'completed' ? 'completed' : 'pending',
              } as any,
            });
          }
        } else {
          await tx.customerTransaction.create({
            data: {
              customerId,
              bookingId,
              type: 'refund',
              amount: actualRefundAmount,
              description: providerRefundPendingRetry
                ? `${isTestRefund ? '[TEST MODE] ' : ''}Cancellation recorded — refund pending retry (${q.refundPercent}% policy)`
                : isCreditRefund
                  ? `${isTestRefund ? '[TEST/DEMO] ' : ''}Refund to CoBuddy Credits (${targetCreditBucket}) for cancelled booking (${q.refundPercent}% policy)`
                  : `${isTestRefund ? '[TEST MODE] ' : ''}Refund to original payment method for cancelled booking (${q.refundPercent}% policy)`,
              paymentSource: refundSourceLabel,
              referenceId: generatedRefundRef,
              creditBucket: targetCreditBucket,
              isTestMode: isTestRefund,
              status: refundStatusValue === 'completed' ? 'completed' : 'pending',
            } as any,
          });
        }
        return nextBooking;
      });
    } else {
      const hasUpdateMany = typeof this.prisma.customerBooking.updateMany === 'function';
      if (hasUpdateMany) {
        const noRefundClaim = await this.prisma.customerBooking.updateMany({
          where: {
            id: bookingId,
            customerId,
            status: { in: cancellableStatuses as any },
            paymentStatus: booking.paymentStatus as any,
          } as any,
          data: {
            status: 'cancelled',
            cancelReason: dto.reason,
            cancelledAt: new Date(),
            refundStatus: 'none',
            refundAmount: 0,
          } as any,
        });
        if (!noRefundClaim.count) {
          throw new BadRequestException(
            'Booking state changed before cancellation completed. Please refresh and try again.',
          );
        }
        updated = await this.prisma.customerBooking.findUnique({ where: { id: bookingId } });
      } else {
        updated = await this.prisma.customerBooking.update({
          where: { id: bookingId },
          data: {
            status: 'cancelled',
            cancelReason: dto.reason,
            cancelledAt: new Date(),
            refundStatus: 'none',
            refundAmount: 0,
          } as any,
        });
      }
    }

    // S2S Sync cancellation to Admin & Companion Backends
    if (this.companionClient) {
      const cancelledAtIso = (updated?.cancelledAt || new Date()).toISOString();
      this.buildAdminBookingSyncPayload(updated, 'cancelled', {
        cancelReason: dto.reason,
        actualEndTime: cancelledAtIso,
        eventTimestamp: cancelledAtIso,
        actorType: 'CUSTOMER',
        actorId: customerId,
        endedByActorType: 'CUSTOMER',
        endedByActorId: customerId,
      })
        .then((syncPayload) => this.companionClient?.syncBookingToAdmin(syncPayload))
        .catch(() => {});
      const syncCancelWithRetry = async () => {
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          try {
            await this.companionClient?.cancelBookingRequest?.(bookingId, dto.reason);
            return;
          } catch (err) {
            if (attempt >= 2) {
              this.logger?.warn?.(
                `Companion cancel sync failed for booking ${bookingId} after ${attempt} attempts: ${err instanceof Error ? err.message : 'unknown error'}`,
              );
            } else {
              await new Promise((resolve) => setTimeout(resolve, 250));
            }
          }
        }
      };
      await syncCancelWithRetry();
      if (actualRefundAmount > 0 && refundStatusValue === 'completed') {
        this.companionClient
          .syncBookingPaymentStatus?.(bookingId, 'refunded')
          ?.catch(() => {});
      }
    }
    // Explicitly stop Admin live tracking & customer room stream on booking cancellation
    const adminUrl = (process.env.ADMIN_API_URL || '').replace(/\/+$/, '');
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET;
    if (adminUrl && internalSecret) {
      void fetch(`${adminUrl}/api/internal/sessions/location/stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-service-key': internalSecret },
        body: JSON.stringify({
          bookingId,
          userId: customerId,
          userType: 'CUSTOMER',
          reason: 'booking_cancelled',
        }),
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});
    }

    const response = this.buildBookingResponse(updated);
    return {
      ...response,
      cancellationSummary: {
        hoursBeforeStart: Math.round(q.diffHours),
        refundPercent: q.refundPercent,
        refundAmount: actualRefundAmount,
        refundAmountPaise: q.refundableAmountPaise,
        paidAmount: q.totalAmount,
        paidAmountPaise: q.paidAmountPaise,
        cancellationFee: q.cancellationFee,
        cancellationFeePaise: q.cancellationFeePaise,
        duplicateCaptureAmount: q.duplicateCaptureAmount,
        duplicateCaptureAmountPaise: q.duplicateCaptureAmountPaise,
        policyVersion: q.policyVersion,
        isSandboxPolicy: q.isSandboxPolicy,
        refundMethod: actualRefundAmount > 0 ? chosenMethod : null,
        refundStatus: refundStatusValue,
        refundId: actualRefundAmount > 0 && !providerRefundPendingRetry ? generatedRefundRef : null,
        refundRetryable: providerRefundPendingRetry,
        providerError: providerErrorNote,
        creditBucket: targetCreditBucket,
        isTestMode: actualRefundAmount > 0 ? isTestRefund : false,
        policyApplied: q.policyApplied,
      },
    };
  }

  // ── RETRY PENDING REFUND (Idempotent Claim + Provider Verification) ────────
  async retryRefund(customerId: string, bookingId: string) {
    const booking = await this.prisma.customerBooking.findFirst({
      where: { id: bookingId, customerId },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.status !== 'cancelled') {
      throw new BadRequestException('Only a cancelled booking can retry a pending refund.');
    }
    const amount = Math.round(Number((booking as any).refundAmount ?? 0) * 100) / 100;
    if (amount <= 0 || booking.paymentStatus === 'refunded') {
      throw new BadRequestException('No pending refund is due for this booking.');
    }
    const currentStatus = String((booking as any).refundStatus || '');
    if (!['pending_retry', 'failed'].includes(currentStatus)) {
      throw new BadRequestException(`Refund cannot be retried in status: ${currentStatus || 'none'}`);
    }

    const paidOrders = await this.loadPaidOrdersForBooking(customerId, bookingId);
    const primaryOrder = paidOrders[0] || null;
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!primaryOrder?.paymentId || !keyId || !keySecret) {
      throw new ServiceUnavailableException(
        'Refund provider is not configured. Your refund remains Pending Retry.',
      );
    }

    // Atomic claim prevents concurrent double-refund API requests
    const claim = await this.prisma.customerBooking.updateMany({
      where: {
        id: bookingId,
        customerId,
        status: 'cancelled',
        paymentStatus: 'completed',
        refundStatus: { in: ['pending_retry', 'failed'] },
      } as any,
      data: { refundStatus: 'processing' } as any,
    });
    if (!claim.count) {
      throw new BadRequestException('A refund retry is already in progress or completed.');
    }

    const { version: policyVersion } = resolveRefundPolicyVersion(booking);
    const existingRefundRows: Array<{
      id?: string;
      amount: number;
      status: string;
      referenceId?: string | null;
      description?: string | null;
    }> = this.prisma.customerTransaction?.findMany
      ? await this.prisma.customerTransaction.findMany({
          where: { bookingId, type: 'refund' },
          orderBy: { createdAt: 'asc' } as any,
          select: { id: true, amount: true, status: true, referenceId: true, description: true },
        })
      : [];

    const retryPlans: Array<{
      txId?: string;
      orderId?: string | null;
      paymentId: string;
      amountPaise: number;
      receiptKey: string;
      safeRefund: Awaited<ReturnType<typeof lookupAndSafelyIssueRazorpayRefund>>;
    }> = [];

    const ordersToRetry =
      paidOrders.length > 0 ? paidOrders : [primaryOrder];
    const refundableRows = existingRefundRows.filter(
      (r) => r.status === 'pending' || r.status === 'failed',
    );
    const matchedOrderIds = new Set<string>();

    if (refundableRows.length > 1) {
      for (let i = 0; i < refundableRows.length; i += 1) {
        const row = refundableRows[i];
        const ordMatch =
          ordersToRetry.find(
            (o) =>
              o.orderId &&
              String(row.description || '').includes(`[order ${o.orderId}]`),
          ) ||
          ordersToRetry.find(
            (o, idx) =>
              !matchedOrderIds.has(String(o.orderId || idx)) &&
              toPaise(o.amount) === toPaise(row.amount),
          ) ||
          ordersToRetry[i];
        if (!ordMatch?.paymentId) continue;
        const ordKey = String(ordMatch.orderId || i);
        matchedOrderIds.add(ordKey);
        const ordIdx = ordersToRetry.indexOf(ordMatch);
        const ordSuffix =
          ordIdx <= 0 ? '' : String(ordMatch.orderId || `ext${ordIdx}`).slice(-8);
        const safeRefund = await lookupAndSafelyIssueRazorpayRefund({
          bookingId,
          customerId,
          paymentId: ordMatch.paymentId,
          amountPaise: Math.min(toPaise(row.amount), toPaise(ordMatch.amount)),
          bookingIsTestMode: Boolean(
            ordMatch.isTestMode ?? booking.paymentMode === 'test',
          ),
          policyVersion,
          reason: 'Customer refund retry',
          keyId,
          keySecret,
          receiptKey: makeRefundReceiptKey(bookingId, ordSuffix),
        });
        retryPlans.push({
          txId: row.id,
          orderId: ordMatch.orderId,
          paymentId: ordMatch.paymentId,
          amountPaise: Math.min(toPaise(row.amount), toPaise(ordMatch.amount)),
          receiptKey: makeRefundReceiptKey(bookingId, ordSuffix),
          safeRefund,
        });
      }
    } else {
      let remainingPaise = toPaise(amount);
      for (let i = 0; i < ordersToRetry.length && remainingPaise > 0; i += 1) {
        const ord = ordersToRetry[i];
        if (!ord?.paymentId) continue;
        const ordCapPaise = Math.min(remainingPaise, toPaise(ord.amount));
        if (ordCapPaise <= 0) continue;
        remainingPaise -= ordCapPaise;
        const ordSuffix =
          i === 0 ? '' : String(ord.orderId || `ext${i}`).slice(-8);
        const safeRefund = await lookupAndSafelyIssueRazorpayRefund({
          bookingId,
          customerId,
          paymentId: ord.paymentId,
          amountPaise: ordCapPaise,
          bookingIsTestMode: Boolean(
            ord.isTestMode ?? booking.paymentMode === 'test',
          ),
          policyVersion,
          reason: 'Customer refund retry',
          keyId,
          keySecret,
          receiptKey: makeRefundReceiptKey(bookingId, ordSuffix),
        });
        retryPlans.push({
          txId: i === 0 ? refundableRows[0]?.id : undefined,
          orderId: ord.orderId,
          paymentId: ord.paymentId,
          amountPaise: ordCapPaise,
          receiptKey: makeRefundReceiptKey(bookingId, ordSuffix),
          safeRefund,
        });
      }
    }

    const usablePlans = retryPlans.filter(
      (p) =>
        p.safeRefund.state !== 'deferred_unknown' &&
        p.safeRefund.state !== 'mode_mismatch' &&
        Boolean(p.safeRefund.refundId),
    );
    if (usablePlans.length === 0) {
      await this.prisma.customerBooking.updateMany({
        where: { id: bookingId, customerId, refundStatus: 'processing' } as any,
        data: { refundStatus: 'pending_retry' } as any,
      });
      throw new ServiceUnavailableException(
        retryPlans[0]?.safeRefund?.error ||
          'Payment provider refund retry deferred safely. Your booking remains cancelled and refund stays Pending Retry.',
      );
    }

    const anyDeferred = usablePlans.length < retryPlans.length;
    const anyFailed = usablePlans.some((p) => p.safeRefund.state === 'failed');
    const final =
      !anyDeferred && usablePlans.every((p) => p.safeRefund.state === 'processed');
    const nextStatus = final
      ? 'completed'
      : anyDeferred
        ? 'pending_retry'
        : anyFailed
          ? 'failed'
          : 'processing';
    const safeRefund = usablePlans[0].safeRefund;
    const isTestRefund =
      booking.paymentMode === 'test' || safeRefund.isTestMode;

    await this.prisma.$transaction(async (tx) => {
      await tx.customerBooking.update({
        where: { id: bookingId },
        data: {
          refundId: safeRefund.refundId,
          refundStatus: nextStatus,
          ...(final ? { paymentStatus: 'refunded' } : {}),
        } as any,
      });
      const pendingRefundRows = tx.customerTransaction?.findMany
        ? await tx.customerTransaction.findMany({
            where: { bookingId, type: 'refund', status: 'pending' },
            select: { id: true, amount: true },
          })
        : [];
      let transitionedAmount = 0;
      if (usablePlans.some((p) => p.txId)) {
        for (const plan of usablePlans) {
          if (!plan.txId || !plan.safeRefund.refundId) continue;
          const pFinal = plan.safeRefund.state === 'processed';
          const pFailed = plan.safeRefund.state === 'failed';
          const targetTxStatus = pFinal ? 'completed' : pFailed ? 'failed' : 'pending';
          const planIsTest = booking.paymentMode === 'test' || plan.safeRefund.isTestMode;
          const nextTxDescription = `${planIsTest ? '[TEST MODE] ' : ''}Refund to original payment method (${pFinal ? 'Completed' : pFailed ? 'Failed' : 'Processing'})${usablePlans.length > 1 && plan.orderId ? ` [order ${plan.orderId}]` : ''}`;
          const claimed = await tx.customerTransaction.updateMany?.({
            where: { id: plan.txId, bookingId, type: 'refund', status: 'pending' },
            data: {
              referenceId: plan.safeRefund.refundId,
              paymentSource: planIsTest ? 'Razorpay (Test Mode)' : 'Razorpay',
              status: targetTxStatus,
              description: nextTxDescription,
            },
          });
          if (Number(claimed?.count ?? 0) === 1 && (pFinal || pFailed)) {
            const matchedRow = pendingRefundRows.find((r: any) => r.id === plan.txId);
            transitionedAmount += Math.max(
              0,
              Number(matchedRow?.amount ?? paiseToRupees(plan.amountPaise)) || 0,
            );
          }
          if (plan.orderId && tx.customerRazorpayOrder?.updateMany) {
            await tx.customerRazorpayOrder.updateMany({
              where: { orderId: plan.orderId },
              data: { refundId: plan.safeRefund.refundId } as any,
            });
          }
        }
      } else {
        const targetTxStatus = final ? 'completed' : nextStatus === 'failed' ? 'failed' : 'pending';
        const nextTxDescription = `${isTestRefund ? '[TEST MODE] ' : ''}Refund to original payment method (${final ? 'Completed' : nextStatus === 'failed' ? 'Failed' : 'Processing'})`;
        for (const row of Array.isArray(pendingRefundRows) ? pendingRefundRows : []) {
          if (!row?.id) continue;
          const claimed = await tx.customerTransaction.updateMany?.({
            where: { id: row.id, bookingId, type: 'refund', status: 'pending' },
            data: {
              referenceId: safeRefund.refundId,
              paymentSource: isTestRefund ? 'Razorpay (Test Mode)' : 'Razorpay',
              status: targetTxStatus,
              description: nextTxDescription,
            },
          });
          if (Number(claimed?.count ?? 0) === 1 && (final || nextStatus === 'failed')) {
            transitionedAmount += Math.max(0, Number(row?.amount) || 0);
          }
        }
      }
      if (usablePlans.length > 1 && refundableRows.length <= 1 && tx.customerTransaction?.create) {
        const primaryPlan = usablePlans[0];
        if (refundableRows[0]?.id && primaryPlan.safeRefund.refundId) {
          await tx.customerTransaction.updateMany?.({
            where: { id: refundableRows[0].id },
            data: { amount: paiseToRupees(primaryPlan.amountPaise) },
          });
        }
        for (let i = 1; i < usablePlans.length; i += 1) {
          const extra = usablePlans[i];
          const eFinal = extra.safeRefund.state === 'processed';
          const eFailed = extra.safeRefund.state === 'failed';
          if (extra.orderId && tx.customerRazorpayOrder?.updateMany) {
            await tx.customerRazorpayOrder.updateMany({
              where: { orderId: extra.orderId },
              data: { refundId: extra.safeRefund.refundId } as any,
            });
          }
          await tx.customerTransaction.create({
            data: {
              customerId,
              bookingId,
              type: 'refund',
              amount: paiseToRupees(extra.amountPaise),
              description: `${isTestRefund ? '[TEST MODE] ' : ''}Refund to original payment method (${eFinal ? 'Completed' : eFailed ? 'Failed' : 'Processing'}) [order ${extra.orderId || i}]`,
              paymentSource: isTestRefund ? 'Razorpay (Test Mode)' : 'Razorpay',
              referenceId: extra.safeRefund.refundId!,
              isTestMode: isTestRefund,
              status: eFinal ? 'completed' : eFailed ? 'failed' : 'pending',
            } as any,
          });
        }
      }
      transitionedAmount = Math.round(transitionedAmount * 100) / 100;
      if (transitionedAmount > 0) {
        await tx.customerWallet.updateMany?.({
          where: { customerId, pendingRefunds: { gte: transitionedAmount } },
          data: { pendingRefunds: { decrement: transitionedAmount } },
        });
      }
    });

    if (final) {
      void this.companionClient?.syncBookingPaymentStatus?.(bookingId, 'refunded')?.catch(() => {});
    }

    return {
      success: nextStatus !== 'failed',
      bookingId,
      refundId: safeRefund.refundId,
      refundStatus: nextStatus,
      refundAmount: amount,
      isTestMode: isTestRefund,
      recoveredExisting: safeRefund.existing,
    };
  }

  // ── MODIFY BOOKING ────────────────────────────────────────────────────────
  async modifyBooking(
    customerId: string,
    bookingId: string,
    dto: ModifyBookingDto,
  ) {
    const booking = await this.prisma.customerBooking.findFirst({
      where: { id: bookingId, customerId },
    });
    if (!booking) throw new NotFoundException('Booking not found');

    if (booking.status !== 'pending') {
      throw new BadRequestException('Only a pending booking request can be modified.');
    }

    const scheduleChanged =
      dto.date !== undefined ||
      dto.time !== undefined ||
      dto.scheduledStart !== undefined;
    if (
      scheduleChanged &&
      (!dto.date || !dto.time || !dto.timeZone || !dto.scheduledStart)
    ) {
      throw new BadRequestException(
        'Date, time, time zone, and scheduled start are required together.',
      );
    }
    const scheduledStart = scheduleChanged
      ? new Date(dto.scheduledStart!)
      : booking.date;
    if (!Number.isFinite(scheduledStart.getTime())) {
      throw new BadRequestException(
        'A valid scheduled start time is required.',
      );
    }
    const requestedTime = dto.time ?? booking.time;
    if (scheduleChanged) {
      this.assertLocalScheduleMatches(
        scheduledStart,
        dto.date!,
        requestedTime,
        dto.timeZone!,
      );
    }
    const durationHours = dto.durationHours ?? booking.durationHours;
    const pricing = await this.calculateAuthoritativePricing(
      booking.companionId,
      booking.activityId ?? '',
      durationHours,
    );
    const scheduledEnd = new Date(
      scheduledStart.getTime() + durationHours * 60 * 60 * 1000,
    );
    const updatedValues = {
      date: scheduledStart,
      time: requestedTime,
      durationHours,
      venueName: dto.venueName ?? booking.venueName,
      specialInstructions:
        dto.specialInstructions ?? booking.specialInstructions,
      baseRate: pricing.baseRate,
      durationMultiplier: pricing.multiplier,
      baseTotal: pricing.baseTotal,
      platformFee: pricing.platformFee,
      taxAmount: pricing.taxAmount,
      totalAmount: pricing.totalAmount,
    };
    const updated = await this.prisma.customerBooking.update({
      where: { id: bookingId },
      data: updatedValues,
    });

    try {
      if (!this.companionClient)
        throw new ServiceUnavailableException(
          'Companion booking update is not configured.',
        );
      await this.companionClient.modifyBookingRequest(bookingId, {
        proposedStart: scheduledStart.toISOString(),
        proposedEnd: scheduledEnd.toISOString(),
        durationMinutes: Math.round(durationHours * 60),
        venueName: updatedValues.venueName,
        venueArea: booking.venueArea ?? '',
        venueCity: booking.venueCity ?? '',
        venueType: booking.venueType ?? 'UNVERIFIED',
        venueMeetingPoint: booking.meetingPoint ?? '',
        venueLandmark: booking.landmark ?? '',
        estimatedEarning: String(pricing.baseTotal),
        customerNote: updatedValues.specialInstructions ?? '',
      });
    } catch (error) {
      try {
        await this.prisma.customerBooking.update({
          where: { id: bookingId },
          data: {
            date: booking.date,
            time: booking.time,
            durationHours: booking.durationHours,
            venueName: booking.venueName,
            specialInstructions: booking.specialInstructions,
            baseRate: booking.baseRate,
            durationMultiplier: booking.durationMultiplier,
            baseTotal: booking.baseTotal,
            platformFee: booking.platformFee,
            taxAmount: booking.taxAmount,
            totalAmount: booking.totalAmount,
          },
        });
      } catch {
        this.logger.error(
          'Booking change synchronization and local rollback both failed; reconciliation is required.',
        );
        throw new ServiceUnavailableException(
          'Booking update requires support reconciliation. No success was reported.',
        );
      }
      throw error;
    }

    return this.buildBookingResponse(updated);
  }

  // ── ACCEPT COUNTER OFFER ──────────────────────────────────────────────────
  async respondToCounterOffer(
    customerId: string,
    bookingId: string,
    dto: CounterOfferResponseDto,
  ) {
    const booking = await this.prisma.customerBooking.findFirst({
      where: { id: bookingId, customerId, status: 'counter_proposed' },
    });
    if (!booking) throw new NotFoundException('Counter offer not found');
    if (!this.companionClient) {
      throw new ServiceUnavailableException(
        'Companion counter-offer service is unavailable. No response was recorded.',
      );
    }

    const companionResult = await this.companionClient.respondToCounterOffer(
      bookingId,
      dto.action,
    );
    if (dto.action === 'accept' && !companionResult.sessionPassCode) {
      throw new ServiceUnavailableException(
        'Companion did not confirm the accepted counter-offer with a session pass.',
      );
    }

    const syncResult = await this.handleInternalStatusUpdate(bookingId, {
      status: dto.action === 'accept' ? 'accepted' : 'declined',
      sessionPassCode: companionResult.sessionPassCode,
      sessionId: companionResult.sessionId || companionResult.session?.id,
      companionId: booking.companionId,
      acceptedAt: companionResult.acceptedAt || companionResult.request?.respondedAt,
      paymentDueAt: companionResult.paymentDueAt || companionResult.request?.expiresAt,
      reason: 'Customer declined the counter-offer.',
    });

    return syncResult.booking;
  }

  // ── DISPUTE BOOKING ───────────────────────────────────────────────────────
  async disputeBooking(
    customerId: string,
    bookingId: string,
    dto: DisputeBookingDto,
  ) {
    const booking = await this.prisma.customerBooking.findFirst({
      where: { id: bookingId, customerId },
    });
    if (!booking) throw new NotFoundException('Booking not found');

    await this.prisma.customerDispute.create({
      data: {
        bookingId,
        customerId,
        reason: dto.reason,
        description: dto.description,
      },
    });

    await this.prisma.customerBooking.update({
      where: { id: bookingId },
      data: { status: 'disputed' },
    });

    this.companionClient
      ?.syncDisputeToAdmin?.({
        bookingId,
        raisedBy: 'CUSTOMER',
        reason: dto.reason,
        description: dto.description || dto.reason || 'Booking dispute filed by customer',
      })
      ?.catch(() => {});

    return {
      message:
        'Dispute filed successfully. Our team will review within 24-48 hours.',
    };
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

  // ── HELPER: BUILD RICH STRUCTURED RESPONSE ────────────────────────────────
  private buildBookingResponse(booking: any) {
    const startDate = new Date(booking.date);
    const durationMs = (booking.durationHours || 1) * 60 * 60 * 1000;
    const endDate = new Date(startDate.getTime() + durationMs);
    const venueCoords = this.resolveVenueCoords(booking.venueId, booking.venueName);

    const venueObj = {
      venueId: booking.venueId ?? null,
      name: booking.venueName,
      area: booking.venueArea || '',
      city: booking.venueCity || '',
      isApproved: booking.isApproved ?? false,
      venueType: booking.venueType,
      meetingPoint: booking.meetingPoint,
      landmark: booking.landmark || '',
      ...(venueCoords ?? {}),
    };

    const activeSession = booking.sessions?.[0];
    const isTerminalBooking = [
      'completed',
      'cancelled',
      'declined',
      'expired',
      'refunded',
      'disputed',
    ].includes(booking.status);
    const effectiveBookingStatus =
      activeSession?.status === 'completed' && !isTerminalBooking
        ? 'completed'
        : booking.status;
    const isLive =
      !isTerminalBooking &&
      activeSession?.status !== 'completed' &&
      (activeSession?.status === 'active' ||
        activeSession?.status === 'in_progress' ||
        activeSession?.status === 'extending' ||
        ['in_progress', 'active', 'ongoing', 'started'].includes(effectiveBookingStatus));

    const publicBookingRef = resolvePublicBookingRef(booking.bookingRef);

    return {
      id: booking.id,
      bookingRef: publicBookingRef,
      companionId: booking.companionId,
      companionName: booking.companionName,
      activity: booking.activityName,
      activityId: booking.activityId,
      activityName: booking.activityName,
      activityIcon: booking.activityIcon,
      venue: venueObj,
      venueName: booking.venueName,
      venueAddress: booking.venueAddress,
      scheduledStart: startDate.toISOString(),
      scheduledEnd: endDate.toISOString(),
      date: booking.date,
      time: booking.time,
      durationHours: booking.durationHours,
      specialInstructions: booking.specialInstructions,
      requestStatus: isLive ? 'in_progress' : effectiveBookingStatus,
      sessionStatus:
        isTerminalBooking
          ? (activeSession?.status || effectiveBookingStatus)
          : (activeSession?.status ||
            (isLive ? 'active' : (effectiveBookingStatus === 'accepted' ? 'upcoming' : undefined))),
      status: isLive ? 'in_progress' : effectiveBookingStatus,
      sessionPassCode: activeSession?.passCode ?? null,
      startedAt: activeSession?.checkInTime?.toISOString() || (isLive ? (booking.acceptedAt || booking.createdAt) : null),
      checkInTime: activeSession?.checkInTime?.toISOString() || null,
      sessions: booking.sessions || [],
      matchScore: null,
      safetyTimerActive: false,
      earningsBreakdown: {
        base: booking.baseTotal,
        tip: 0,
        total: booking.totalAmount,
      },
      pricing: {
        baseRate: booking.baseRate ?? 0,
        durationHours: booking.durationHours ?? 1,
        baseTotal: booking.baseTotal ?? 0,
        platformFee: booking.platformFee ?? 0,
        taxAmount: booking.taxAmount ?? 0,
        totalAmount: booking.totalAmount ?? 0,
        formatted: {
          baseTotal: `₹${(booking.baseTotal ?? 0).toLocaleString('en-IN')}`,
          platformFee: `₹${(booking.platformFee ?? 0).toLocaleString('en-IN')}`,
          taxAmount: `₹${(booking.taxAmount ?? 0).toLocaleString('en-IN')}`,
          totalAmount: `₹${(booking.totalAmount ?? 0).toLocaleString('en-IN')}`,
        },
      },
      counterOffer:
        booking.counterDate || booking.counterTime || booking.counterMessage
          ? {
              date: booking.counterDate,
              time: booking.counterTime,
              venueName: booking.counterVenueName,
              durationHours: booking.counterDurationHours,
              totalAmount: booking.counterTotalAmount,
              message: booking.counterMessage,
            }
          : null,
      cancelReason: booking.cancelReason,
      declineReason: booking.declineReason,
      paymentStatus: booking.paymentStatus,
      paymentMode: booking.paymentMode ?? null,
      creditPaidAmount: Number(booking.creditPaidAmount ?? 0),
      creditPaidBucket: booking.creditPaidBucket ?? null,
      refundMethod: booking.refundMethod ?? null,
      refundStatus: booking.refundStatus ?? null,
      refundAmount: Number(booking.refundAmount ?? 0),
      refundId: booking.refundId ?? null,
      requestedAt: booking.requestedAt,
      acceptedAt: booking.acceptedAt,
      bookingMode: booking.bookingMode ?? null,
      serverTime: new Date().toISOString(),
      ...(() => {
        if (!booking.acceptedAt || booking.status !== 'accepted' || booking.paymentStatus !== 'pending') {
          return { paymentDueAt: null, paymentHoldExpired: false };
        }
        const acceptedAtDate = new Date(booking.acceptedAt);
        if (!Number.isFinite(acceptedAtDate.getTime()) || acceptedAtDate.getTime() <= 0) {
          return { paymentDueAt: null, paymentHoldExpired: false };
        }
        const { paymentDueAt } = bookingPaymentWindow(booking, acceptedAtDate, startDate);
        return {
          paymentDueAt: paymentDueAt.toISOString(),
          paymentHoldExpired: Date.now() >= paymentDueAt.getTime(),
        };
      })(),
      cancelledAt: booking.cancelledAt,
      completedAt: booking.completedAt,
      createdAt: booking.createdAt,
    };
  }

  // ── S2S INTERNAL: HANDLE STATUS UPDATE FROM COMPANION BACKEND ─────────────
  async handleInternalStatusUpdate(
    bookingId: string,
    dto: InternalStatusUpdateDto,
  ) {
    const booking = await this.prisma.customerBooking.findUnique({
      where: { id: bookingId },
      include: { sessions: true },
    });
    if (!booking) {
      throw new NotFoundException(`Booking with ID ${bookingId} not found`);
    }

    const status = dto.status.toLowerCase();
    const effectivePassCode = dto.sessionPassCode || dto.passCode;
    const syncMetaOptions = {
      sessionId: dto.sessionId,
      companionSessionId: dto.companionSessionId || dto.sessionId,
      actualStartTime:
        dto.startedAt || booking.sessions?.[0]?.checkInTime?.toISOString?.(),
      actualEndTime:
        dto.endedAt ||
        booking.sessions?.[0]?.checkOutTime?.toISOString?.() ||
        booking.completedAt?.toISOString?.() ||
        booking.cancelledAt?.toISOString?.(),
      eventTimestamp: dto.eventTimestamp || dto.endedAt || dto.startedAt,
      actorType: dto.actorType,
      actorId: dto.actorId,
      endedByActorType: dto.endedByActorType,
      endedByActorId: dto.endedByActorId,
    };

    if (status === booking.status) {
      // Replays must not create duplicate notifications or reset session timestamps.
      // A prior local counter-offer response may have set the booking to accepted
      // before the Companion callback arrived. Persist its server-issued pass
      // without regressing an existing session status or duplicating notifications.
      if (status === 'accepted') {
        const backfillAcceptedAt = !booking.acceptedAt && dto.acceptedAt ? new Date(dto.acceptedAt) : null;
        const backfillPaymentDueAt = !booking.paymentDueAt && dto.paymentDueAt ? new Date(dto.paymentDueAt) : null;
        if (
          (backfillAcceptedAt && Number.isFinite(backfillAcceptedAt.getTime())) ||
          (backfillPaymentDueAt && Number.isFinite(backfillPaymentDueAt.getTime()))
        ) {
          await this.prisma.customerBooking.updateMany?.({
            where: {
              id: bookingId,
              status: 'accepted',
              paymentDueAt: null,
            },
            data: {
              ...(backfillAcceptedAt && Number.isFinite(backfillAcceptedAt.getTime())
                ? { acceptedAt: backfillAcceptedAt }
                : {}),
              ...(backfillPaymentDueAt && Number.isFinite(backfillPaymentDueAt.getTime())
                ? { paymentDueAt: backfillPaymentDueAt }
                : {}),
            },
          });
        }
        if (effectivePassCode) {
          await this.prisma.customerSession.upsert({
            where: {
              bookingId_customerId: { bookingId, customerId: booking.customerId },
            },
            create: {
              bookingId,
              customerId: booking.customerId,
              companionId: booking.companionId,
              status: 'upcoming',
              passCode: effectivePassCode,
            },
            update: { passCode: effectivePassCode },
          });
        }
      }
      if (status === 'in_progress') {
        const syncStart = dto.startedAt ? new Date(dto.startedAt) : new Date();
        const durationMins = Math.max(
          30,
          Number(
            booking.sessions?.[0]?.totalMinutes ??
              Math.round(Number(booking.durationHours || 1) * 60),
          ),
        );
        const authoritativeEnd =
          booking.sessions?.[0]?.endsAt
            ? new Date(booking.sessions[0].endsAt)
            : new Date(syncStart.getTime() + durationMins * 60_000);
        await this.prisma.customerSession.updateMany({
          where: { bookingId },
          data: {
            status: 'active',
            checkInTime: syncStart,
            endsAt: authoritativeEnd,
          } as any,
        });
        const existingNotif = await this.prisma.customerNotification.findFirst({
          where: { customerId: booking.customerId, category: 'session', title: { contains: 'Started' } },
        });
          if (!existingNotif) {
            await this.prisma.customerNotification.create({
              data: {
                customerId: booking.customerId,
                title: 'Session Started! 🎉',
                description: `Your session with ${booking.companionName || 'your companion'} is now in progress. Enjoy!`,
                category: 'session',
                icon: 'account-clock',
                iconColor: '#3498DB',
                route: 'ActiveSessionScreen',
                stack: 'LiveSessionStack',
                routeParams: {
                  bookingId: booking.id,
                  companionId: booking.companionId,
                  companionName: booking.companionName,
                },
              },
            });
            void this.fcmService?.sendToCustomer(booking.customerId, {
              title: 'Session Started! 🎉',
              body: `Your session with ${booking.companionName || 'your companion'} is now in progress.`,
              category: 'session',
              route: 'ActiveSessionScreen',
              stack: 'LiveSessionStack',
              routeParams: {
                bookingId: booking.id,
                companionId: booking.companionId,
                companionName: booking.companionName,
              },
            }).catch(() => undefined);
          }
      }
      if (status === 'completed') {
        await this.prisma.customerSession.updateMany({
          where: { bookingId, status: { not: 'completed' } },
          data: {
            status: 'completed',
            checkOutTime: new Date(),
          },
        });
        await (this.prisma as any).customerSessionExtension?.updateMany?.({
          where: {
            bookingId,
            status: { in: ['PENDING', 'ACCEPTED', 'PAYMENT_PENDING', 'FAILED'] },
          },
          data: { status: 'EXPIRED', declineReason: 'session_completed' },
        }).catch?.(() => {});
      }
      // Security: legacy dto.extraMinutes bypass removed — only verified paid CustomerSessionExtension records extend a session.
      if (this.companionClient) {
        const syncPayload = await this.buildAdminBookingSyncPayload(booking, status, syncMetaOptions);
        await this.companionClient.syncBookingToAdmin(syncPayload);
      }
      return { success: true, duplicate: true, booking: this.buildBookingResponse(booking) };
    }
    if (
      ['completed', 'cancelled', 'declined', 'expired'].includes(booking.status) ||
      (status === 'expired' &&
        (['confirmed', 'in_progress', 'disputed'].includes(booking.status) ||
          ['completed', 'paid', 'refunded'].includes(
            String(booking.paymentStatus || '').toLowerCase(),
          ))) ||
      (['confirmed', 'in_progress'].includes(booking.status) && ['accepted', 'counter_proposed'].includes(status))
    ) {
      return { success: true, ignored: true, booking: this.buildBookingResponse(booking) };
    }
    if (status === 'accepted') {
      if (!effectivePassCode) {
        throw new BadRequestException(
          'The Companion Backend did not provide a session pass code.',
        );
      }
      await this.prisma.$transaction(async (tx) => {
        await tx.customerBooking.update({
          where: { id: bookingId, status: booking.status },
          data: {
            status: 'accepted',
            acceptedAt: dto.acceptedAt ? new Date(dto.acceptedAt) : new Date(),
            paymentDueAt: dto.paymentDueAt ? new Date(dto.paymentDueAt) : null,
            ...(booking.counterDate ? { date: booking.counterDate } : {}),
            ...(booking.counterTime ? { time: booking.counterTime } : {}),
            ...(booking.counterVenueName
              ? { venueName: booking.counterVenueName }
              : {}),
            ...(booking.counterDurationHours
              ? { durationHours: booking.counterDurationHours }
              : {}),
            ...(booking.counterTotalAmount
              ? { totalAmount: booking.counterTotalAmount }
              : {}),
          },
        });

        await tx.customerSession.upsert({
          where: {
            bookingId_customerId: {
              bookingId,
              customerId: booking.customerId,
            },
          },
          create: {
            bookingId,
            customerId: booking.customerId,
            companionId: booking.companionId,
            status: 'upcoming',
            passCode: effectivePassCode,
          },
          update: {
            status: 'upcoming',
            passCode: effectivePassCode,
          },
        });

        await tx.customerNotification.create({
          data: {
            customerId: booking.customerId,
            title: 'Booking Accepted! ✓',
            description: `Your booking request has been accepted by ${booking.companionName || 'your companion'}. Your session pass is available in the app.`,
            category: 'booking',
            icon: 'calendar-check',
            iconColor: '#27AE60',
            route: 'BookingDetailScreen',
            stack: 'BookingsTab',
            routeParams: { bookingId: booking.id, status: 'accepted' },
          },
        });
      });
      if (this.chatService) {
        try {
          await this.chatService.getOrCreateBookingConversation(booking.customerId, bookingId);
        } catch (err: any) {
          this.logger.warn(`Failed to auto-create conversation for accepted booking ${bookingId}: ${err.message}`);
        }
      }
      this.logger.log(`[S2S] Booking ${bookingId} updated to accepted.`);
    } else if (status === 'declined') {
      await this.prisma.$transaction(async (tx) => {
        await tx.customerBooking.update({
          where: { id: bookingId, status: booking.status },
          data: {
            status: 'declined',
            declineReason: dto.reason || 'Companion was unavailable',
          },
        });

        await tx.customerNotification.create({
          data: {
            customerId: booking.customerId,
            title: 'Booking Request Declined',
            description: `${booking.companionName || 'The companion'} was unable to accept your booking request.${dto.reason ? ` Reason: ${dto.reason}` : ''}`,
            category: 'booking',
            icon: 'calendar-remove',
            iconColor: '#E74C3C',
            route: 'BookingDetailScreen',
            stack: 'BookingsTab',
            routeParams: { bookingId: booking.id, status: 'declined' },
          },
        });
      });
      if (this.chatService) {
        try {
          await this.chatService.updateBookingConversationStatus(bookingId, 'closed');
        } catch (err: any) {
          this.logger.warn(`Failed to update conversation status for declined booking ${bookingId}: ${err.message}`);
        }
      }
      this.logger.log(
        `[S2S] Booking ${bookingId} updated to declined (reason: ${dto.reason})`,
      );
    } else if (status === 'counter_proposed') {
      const counterStart = dto.newStart ? new Date(dto.newStart) : undefined;
      await this.prisma.$transaction(async (tx) => {
        await tx.customerBooking.update({
          where: { id: bookingId, status: booking.status },
          data: {
            status: 'counter_proposed',
            counterDate: counterStart,
            counterTime: counterStart
              ? counterStart.toLocaleTimeString('en-IN', {
                  hour: '2-digit',
                  minute: '2-digit',
                  timeZone: 'Asia/Kolkata',
                })
              : undefined,
            counterMessage:
              'Companion proposed an alternative time for this session.',
          },
        });

        await tx.customerNotification.create({
          data: {
            customerId: booking.customerId,
            title: 'New Counter Offer Received',
            description: `${booking.companionName || 'Your companion'} proposed a new time for your booking. Please review.`,
            category: 'booking',
            icon: 'clock-edit',
            iconColor: '#F39C12',
            route: 'BookingCounterOfferScreen',
            stack: 'BookingFlowStack',
            routeParams: {
              bookingId: booking.id,
              companionName: booking.companionName,
              companionId: booking.companionId,
            },
          },
        });
      });
      this.logger.log(`[S2S] Booking ${bookingId} updated to counter_proposed`);
    } else if (status === 'in_progress' || status === 'active') {
      await this.prisma.$transaction(async (tx) => {
        if (dto.extraMinutes && dto.extraMinutes > 0) {
          // Security: unverified dto.extraMinutes bypass disabled; extensions require approval + verified payment.
          return;
        }

        await tx.customerBooking.update({
          where: { id: bookingId, status: booking.status },
          data: { status: 'in_progress' },
        });

        const syncStart = dto.startedAt ? new Date(dto.startedAt) : new Date();
        const durationMins = Math.max(
          30,
          Number(
            booking.sessions?.[0]?.totalMinutes ??
              Math.round(Number(booking.durationHours || 1) * 60),
          ),
        );
        const authoritativeEnd = new Date(syncStart.getTime() + durationMins * 60_000);
        await tx.customerSession.updateMany({
          where: { bookingId },
          data: {
            status: 'active',
            checkInTime: syncStart,
            endsAt: authoritativeEnd,
          } as any,
        });

        await tx.customerNotification.create({
          data: {
            customerId: booking.customerId,
            title: 'Session Started! 🎉',
            description: `Your session with ${booking.companionName || 'your companion'} is now in progress. Enjoy!`,
            category: 'session',
            icon: 'account-clock',
            iconColor: '#3498DB',
            route: 'ActiveSessionScreen',
            stack: 'LiveSessionStack',
            routeParams: {
              bookingId: booking.id,
              companionId: booking.companionId,
              companionName: booking.companionName,
            },
          },
        });
      });
      this.logger.log(`[S2S] Booking ${bookingId} transitioned to in_progress`);
    } else if (status === 'completed') {
      await this.prisma.$transaction(async (tx) => {
        await tx.customerBooking.update({
          where: { id: bookingId, status: booking.status },
          data: { status: 'completed', completedAt: new Date() },
        });

        await tx.customerSession.updateMany({
          where: { bookingId },
          data: {
            status: 'completed',
            checkOutTime: new Date(),
          },
        });
        await (tx as any).customerSessionExtension?.updateMany?.({
          where: {
            bookingId,
            status: { in: ['PENDING', 'ACCEPTED', 'PAYMENT_PENDING', 'FAILED'] },
          },
          data: { status: 'EXPIRED', declineReason: 'session_completed' },
        }).catch?.(() => {});

        await tx.customerNotification.create({
          data: {
            customerId: booking.customerId,
            title: 'Session Completed ✓',
            description: `Your session with ${booking.companionName || 'your companion'} has concluded. Please leave a review!`,
            category: 'session',
            icon: 'star',
            iconColor: '#F39C12',
            route: 'CompanionReviewScreen',
            stack: 'LiveSessionStack',
            routeParams: {
              bookingId: booking.id,
              companionId: booking.companionId,
              companionName: booking.companionName,
            },
          },
        });
      });
      if (this.chatService) {
        try {
          await this.chatService.updateBookingConversationStatus(bookingId, 'read_only');
        } catch (err: any) {
          this.logger.warn(`Failed to update conversation status for completed booking ${bookingId}: ${err.message}`);
        }
      }
      this.logger.log(`[S2S] Booking ${bookingId} transitioned to completed`);
    } else if (status === 'disputed') {
      // Safety/emergency/customer-request/mutual early end: immediate safe exit, hold for settlement review.
      await this.prisma.$transaction(async (tx) => {
        await tx.customerBooking.updateMany?.({
          where: { id: bookingId, status: { notIn: ['cancelled', 'completed', 'disputed'] } } as any,
          data: {
            status: 'disputed',
            cancelReason: dto.reason || 'Early end — settlement review pending',
          } as any,
        });
        await tx.customerSession.updateMany({
          where: { bookingId },
          data: { status: 'disputed' },
        });
        await (tx as any).customerSessionExtension?.updateMany?.({
          where: {
            bookingId,
            status: { in: ['PENDING', 'ACCEPTED', 'PAYMENT_PENDING', 'FAILED'] },
          },
          data: { status: 'EXPIRED', declineReason: 'session_under_review' },
        }).catch?.(() => {});
        await tx.customerNotification.create({
          data: {
            customerId: booking.customerId,
            title: 'Session Ended Early — Review Pending',
            description: `Your session with ${booking.companionName || 'your companion'} ended early and has been placed under settlement review. Our support team will update you with the final outcome.`,
            category: 'booking',
            icon: 'shield-alert',
            iconColor: '#F59E0B',
            route: 'BookingDetailScreen',
            stack: 'BookingsTab',
            routeParams: { bookingId: booking.id, status: 'disputed' },
          },
        });
      });
      if (this.chatService) {
        try {
          await this.chatService.updateBookingConversationStatus(bookingId, 'read_only');
        } catch (err: any) {
          this.logger.warn(`Failed to set read_only conversation status for disputed booking ${bookingId}: ${err.message}`);
        }
      }
      this.logger.log(`[S2S] Booking ${bookingId} transitioned to disputed (settlement review)`);
    } else if (status === 'cancelled') {
      // Companion / platform cancellation or voluntary early end:
      // Refund 100% of ALL verified captured payments (including eligible paid extensions!).
      const paidOrders = await this.loadPaidOrdersForBooking(booking.customerId, bookingId);
      const qComp = this.computeRefundQuoteData(booking, paidOrders, 'companion');
      const refundTotal = qComp.isPaid ? qComp.refundableAmount : 0;
      const isCreditRefund = qComp.paidWithCredits && Boolean(qComp.creditPaidBucket);
      const isTestRefund = isCreditRefund
        ? qComp.creditPaidBucket === 'test'
        : booking.paymentMode === 'test' ||
          String(process.env.RAZORPAY_KEY_ID || '').trim().startsWith('rzp_test_');

      let compRefundId: string | null = null;
      let compRefundStatus: 'none' | 'completed' | 'processing' | 'pending_retry' = 'none';
      let compRefundMethod: 'original_payment' | 'cobuddy_credits' | null = null;
      let compSourceLabel = 'Razorpay';
      const compOrderRefunds: Array<{
        orderId?: string | null;
        amountPaise: number;
        refundId: string | null;
        state: 'completed' | 'processing' | 'pending_retry';
        isTestMode: boolean;
      }> = [];

      if (refundTotal > 0) {
        if (isCreditRefund && qComp.creditPaidBucket) {
          compRefundMethod = 'cobuddy_credits';
          compRefundStatus = 'completed';
          compRefundId = `REF_CR_${crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
          compSourceLabel = `CoBuddy Credits (${qComp.creditPaidBucket})`;
        } else {
          compRefundMethod = 'original_payment';
          const keyId = process.env.RAZORPAY_KEY_ID;
          const keySecret = process.env.RAZORPAY_KEY_SECRET;
          if (paidOrders.length > 0 && paidOrders.some((o) => o.paymentId) && keyId && keySecret) {
            let anyPendingRetry = false;
            let anyProcessing = false;
            let firstRefundId: string | null = null;
            for (let i = 0; i < paidOrders.length; i += 1) {
              const ord = paidOrders[i];
              const orderPaise = toPaise(ord.amount);
              if (orderPaise <= 0) continue;
              const ordIsTest = Boolean(ord.isTestMode ?? booking.paymentMode === 'test');
              if (!ord.paymentId) {
                anyPendingRetry = true;
                compOrderRefunds.push({
                  orderId: ord.orderId,
                  amountPaise: orderPaise,
                  refundId: null,
                  state: 'pending_retry',
                  isTestMode: ordIsTest,
                });
                continue;
              }
              const ordSuffix =
                i === 0 ? '' : String(ord.orderId || `ext${i}`).slice(-8);
              const safeOrdRefund = await lookupAndSafelyIssueRazorpayRefund({
                bookingId,
                customerId: booking.customerId,
                paymentId: ord.paymentId,
                amountPaise: orderPaise,
                bookingIsTestMode: ordIsTest,
                policyVersion: qComp.policyVersion,
                reason: dto.reason || 'Companion cancelled booking',
                keyId,
                keySecret,
                receiptKey: makeRefundReceiptKey(bookingId, ordSuffix),
              });
              if (safeOrdRefund.state === 'processed' || safeOrdRefund.state === 'processing') {
                if (!firstRefundId) firstRefundId = safeOrdRefund.refundId;
                if (safeOrdRefund.state === 'processing') anyProcessing = true;
                compOrderRefunds.push({
                  orderId: ord.orderId,
                  amountPaise: orderPaise,
                  refundId: safeOrdRefund.refundId,
                  state: safeOrdRefund.state === 'processed' ? 'completed' : 'processing',
                  isTestMode: safeOrdRefund.isTestMode,
                });
              } else {
                anyPendingRetry = true;
                compOrderRefunds.push({
                  orderId: ord.orderId,
                  amountPaise: orderPaise,
                  refundId: null,
                  state: 'pending_retry',
                  isTestMode: safeOrdRefund.isTestMode,
                });
              }
            }
            compRefundId = firstRefundId;
            compRefundStatus = anyPendingRetry
              ? 'pending_retry'
              : anyProcessing
                ? 'processing'
                : firstRefundId
                  ? 'completed'
                  : 'pending_retry';
            compSourceLabel = isTestRefund ? 'Razorpay (Test Mode)' : 'Razorpay';
          } else {
            compRefundStatus = 'pending_retry';
            compSourceLabel = 'Razorpay (Pending Configuration)';
          }
        }
      }

      await this.prisma.$transaction(async (tx) => {
        await tx.customerBooking.update({
          where: { id: bookingId, status: booking.status },
          data: {
            status: 'cancelled',
            ...(compRefundStatus === 'completed' ? { paymentStatus: 'refunded' } : {}),
            ...(refundTotal > 0
              ? {
                  refundMethod: compRefundMethod,
                  refundStatus: compRefundStatus,
                  refundAmount: refundTotal,
                  refundId: compRefundId,
                }
              : { refundStatus: 'none', refundAmount: 0 }),
            cancelReason: dto.reason || 'Cancelled by companion',
            cancelledAt: new Date(),
          } as any,
        });

        await tx.customerSession.updateMany({
          where: { bookingId },
          data: { status: 'cancelled' },
        });
        await (tx as any).customerSessionExtension?.updateMany?.({
          where: {
            bookingId,
            status: { in: ['PENDING', 'ACCEPTED', 'PAYMENT_PENDING', 'FAILED'] },
          },
          data: { status: 'EXPIRED', declineReason: 'session_cancelled' },
        }).catch?.(() => {});

        if (refundTotal > 0) {
          if (isCreditRefund && qComp.creditPaidBucket) {
            const bucketField =
              qComp.creditPaidBucket === 'promo'
                ? 'promoCredits'
                : qComp.creditPaidBucket === 'test'
                  ? 'testCredits'
                  : 'paidCredits';
            await tx.customerWallet.upsert({
              where: { customerId: booking.customerId },
              update: {
                balance: { increment: refundTotal },
                [bucketField]: { increment: refundTotal },
              } as any,
              create: {
                customerId: booking.customerId,
                balance: refundTotal,
                paidCredits: qComp.creditPaidBucket === 'paid' ? refundTotal : 0,
                promoCredits: qComp.creditPaidBucket === 'promo' ? refundTotal : 0,
                testCredits: qComp.creditPaidBucket === 'test' ? refundTotal : 0,
                currency: 'INR',
              } as any,
            });
          } else if (compRefundStatus === 'processing' || compRefundStatus === 'pending_retry') {
            await tx.customerWallet.updateMany?.({
              where: { customerId: booking.customerId },
              data: { pendingRefunds: { increment: refundTotal } },
            });
          }
          if (compOrderRefunds.length > 0 && !isCreditRefund) {
            for (let i = 0; i < compOrderRefunds.length; i += 1) {
              const cor = compOrderRefunds[i];
              if (cor.refundId && cor.orderId && tx.customerRazorpayOrder?.updateMany) {
                await tx.customerRazorpayOrder.updateMany({
                  where: { orderId: cor.orderId },
                  data: { refundId: cor.refundId } as any,
                });
              }
              await tx.customerTransaction.create({
                data: {
                  customerId: booking.customerId,
                  bookingId,
                  type: 'refund',
                  amount: paiseToRupees(cor.amountPaise),
                  description: `${cor.isTestMode ? '[TEST MODE] ' : ''}100% refund — companion cancelled booking (${cor.state === 'pending_retry' ? 'Pending Retry' : cor.state === 'completed' ? 'Completed' : 'Processing'})${compOrderRefunds.length > 1 && cor.orderId ? ` [order ${cor.orderId}]` : ''}`,
                  paymentSource: compSourceLabel,
                  referenceId:
                    cor.refundId ||
                    `PENDING_REF_${bookingId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 18)}${compOrderRefunds.length > 1 ? `_${i}` : ''}`,
                  creditBucket: null,
                  isTestMode: cor.isTestMode,
                  status: cor.state === 'completed' ? 'completed' : 'pending',
                } as any,
              });
            }
          } else {
            await tx.customerTransaction.create({
              data: {
                customerId: booking.customerId,
                bookingId,
                type: 'refund',
                amount: refundTotal,
                description: `${isTestRefund ? '[TEST MODE] ' : ''}100% refund — companion cancelled booking (${compRefundStatus === 'pending_retry' ? 'Pending Retry' : compRefundStatus === 'completed' ? 'Completed' : 'Processing'})`,
                paymentSource: compSourceLabel,
                referenceId:
                  compRefundId ||
                  `PENDING_REF_${bookingId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24)}`,
                creditBucket: isCreditRefund ? qComp.creditPaidBucket : null,
                isTestMode: isTestRefund,
                status: compRefundStatus === 'completed' ? 'completed' : 'pending',
              } as any,
            });
          }
        }

        await tx.customerNotification.create({
          data: {
            customerId: booking.customerId,
            title: 'Booking Cancelled',
            description: `Your booking was cancelled by ${booking.companionName || 'the companion'}.${dto.reason ? ` Reason: ${dto.reason}.` : ''}${refundTotal > 0 ? ` 100% refund of ₹${refundTotal.toLocaleString('en-IN')} (${compRefundStatus === 'completed' ? 'Completed' : compRefundStatus === 'pending_retry' ? 'Pending Retry' : 'Processing'}) initiated.` : ''}`,
            category: 'booking',
            icon: 'calendar-remove',
            iconColor: '#E74C3C',
            route: 'BookingDetailScreen',
            stack: 'BookingsTab',
            routeParams: { bookingId: booking.id, status: 'cancelled' },
          },
        });
      });
      if (compRefundStatus === 'completed') {
        void this.companionClient?.syncBookingPaymentStatus?.(bookingId, 'refunded')?.catch(() => {});
      }
      if (this.chatService) {
        try {
          await this.chatService.updateBookingConversationStatus(bookingId, 'closed');
        } catch (err: any) {
          this.logger.warn(`Failed to update conversation status for cancelled booking ${bookingId}: ${err.message}`);
        }
      }
      this.logger.log(`[S2S] Booking ${bookingId} transitioned to cancelled`);
    } else if (status === 'expired') {
      const expireResult = await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.customerBooking.updateMany({
          where: {
            id: bookingId,
            status: { in: ['pending', 'counter_proposed', 'accepted'] },
            paymentStatus: 'pending',
          },
          data: {
            status: 'expired',
            cancelReason:
              dto.reason ||
              'Payment hold expired before checkout completed. The time slot has been released.',
          },
        });
        if (!claimed.count) {
          return false;
        }
        await tx.customerSession.updateMany({
          where: {
            bookingId,
            status: { in: ['upcoming', 'pre_arrival'] },
          },
          data: { status: 'cancelled' },
        });
        await (tx as any).customerSessionExtension?.updateMany?.({
          where: {
            bookingId,
            status: { in: ['PENDING', 'ACCEPTED', 'PAYMENT_PENDING', 'FAILED'] },
          },
          data: { status: 'EXPIRED', declineReason: 'booking_expired' },
        }).catch?.(() => {});
        await tx.customerNotification.create({
          data: {
            customerId: booking.customerId,
            title: 'Booking Request Expired',
            description:
              dto.reason ||
              `Your booking request with ${booking.companionName || 'the companion'} expired and the time slot was released.`,
            category: 'booking',
            icon: 'clock-alert',
            iconColor: '#E67E22',
            route: 'BookingDetailScreen',
            stack: 'BookingsTab',
            routeParams: { bookingId: booking.id, status: 'expired' },
          },
        });
        return true;
      });
      if (!expireResult) {
        return { success: true, ignored: true, booking: this.buildBookingResponse(booking) };
      }
      if (this.chatService) {
        try {
          await this.chatService.updateBookingConversationStatus(bookingId, 'closed');
        } catch (err: any) {
          this.logger.warn(`Failed to update conversation status for expired booking ${bookingId}: ${err.message}`);
        }
      }
      this.logger.log(`[S2S] Booking ${bookingId} transitioned to expired`);
    }

    const updated = await this.prisma.customerBooking.findUnique({
      where: { id: bookingId },
      include: { sessions: true },
    });

    if (['accepted', 'declined', 'cancelled', 'expired', 'completed', 'counter_proposed', 'counter_offer'].includes(status)) {
      const pushMetaByStatus: Record<string, { title: string; body: string; category: string; route: string }> = {
        accepted: {
          title: 'Booking Accepted! 🎉',
          body: `${booking.companionName || 'Your companion'} accepted your booking. Complete payment to confirm.`,
          category: 'booking',
          route: 'BookingDetailScreen',
        },
        declined: {
          title: 'Booking Declined',
          body: `${booking.companionName || 'The companion'} couldn't accept this booking.${dto.reason ? ` Reason: ${dto.reason}` : ''}`,
          category: 'booking',
          route: 'BookingDetailScreen',
        },
        cancelled: {
          title: 'Booking Cancelled',
          body: `Your booking with ${booking.companionName || 'your companion'} was cancelled.${dto.reason ? ` Reason: ${dto.reason}` : ''}`,
          category: 'booking',
          route: 'BookingDetailScreen',
        },
        expired: {
          title: 'Booking Request Expired',
          body: `Your booking request to ${booking.companionName || 'the companion'} expired.`,
          category: 'booking',
          route: 'BookingDetailScreen',
        },
        completed: {
          title: 'Session Completed',
          body: `Your session with ${booking.companionName || 'your companion'} is complete. Tap to leave a review.`,
          category: 'session',
          route: 'CompanionReviewScreen',
        },
        counter_proposed: {
          title: 'New Time Proposed',
          body: `${booking.companionName || 'Your companion'} sent a counter-offer for your booking.`,
          category: 'booking',
          route: 'BookingDetailScreen',
        },
        counter_offer: {
          title: 'New Time Proposed',
          body: `${booking.companionName || 'Your companion'} sent a counter-offer for your booking.`,
          category: 'booking',
          route: 'BookingDetailScreen',
        },
      };
      const meta = pushMetaByStatus[status];
      if (meta) {
        void this.fcmService?.sendToCustomer(booking.customerId, {
          title: meta.title,
          body: meta.body,
          category: meta.category,
          route: meta.route,
          stack: status === 'completed' ? 'LiveSessionStack' : 'BookingsTab',
          routeParams: { bookingId, status },
        }).catch(() => undefined);
      }
    }

    // S2S Sync to Admin Backend on every status change
    if (this.companionClient) {
      const targetBooking = updated || booking;
      const endedIso =
        dto.endedAt ||
        (status === 'completed' ? targetBooking.completedAt?.toISOString?.() : undefined) ||
        (status === 'cancelled' ? targetBooking.cancelledAt?.toISOString?.() : undefined);
      const startedIso =
        dto.startedAt || targetBooking.sessions?.[0]?.checkInTime?.toISOString?.();
      const syncPayload = await this.buildAdminBookingSyncPayload(targetBooking, status, {
        cancelReason: dto.reason,
        sessionId: dto.sessionId,
        companionSessionId: dto.companionSessionId || dto.sessionId,
        actualStartTime: startedIso,
        actualEndTime: endedIso,
        eventTimestamp: dto.eventTimestamp || endedIso || startedIso || new Date().toISOString(),
        actorType: dto.actorType,
        actorId: dto.actorId,
        endedByActorType: dto.endedByActorType,
        endedByActorId: dto.endedByActorId,
      });
      await this.companionClient
        .syncBookingToAdmin(syncPayload)
        .catch((err) => {
          this.logger.warn(`Failed S2S admin booking sync: ${err.message}`);
        });
    }

    return {
      success: true,
      message: `Booking status updated to ${status}`,
      booking: this.buildBookingResponse(updated),
    };
  }

  // ── S2S HELPER: DISPATCH BOOKING TO COMPANION BACKEND ─────────────────────
  private async notifyCompanionBackendOfNewBooking(
    booking: any,
    customerId: string,
    timing?: ComputedBookingTiming,
    extra?: { venueLat?: number; venueLng?: number; slotId?: string; policyVersion?: string },
  ): Promise<boolean> {
    const [customer, completedSessions] = await Promise.all([
      this.prisma.customer.findUnique({
        where: { id: customerId },
        select: { name: true, kycStatus: true, spokenLanguages: true },
      }),
      this.prisma.customerBooking?.count?.({
        where: { customerId, status: 'completed' },
      }).catch(() => 0) ?? Promise.resolve(0),
    ]);
    let initials = 'C.U.';
    if (customer?.name) {
      const parts = customer.name.trim().split(/\s+/);
      if (parts.length >= 2) {
        initials = `${parts[0][0].toUpperCase()}.${parts[1][0].toUpperCase()}.`;
      } else if (parts.length === 1 && parts[0].length > 0) {
        initials = `${parts[0][0].toUpperCase()}.`;
      }
    }
    const isVerified = customer?.kycStatus === 'verified';
    const customerTrustScore = Math.min(
      100,
      45 + (isVerified ? 35 : 0) + Math.min(20, completedSessions * 4),
    );
    const preferredLanguage =
      Array.isArray(customer?.spokenLanguages) && customer.spokenLanguages.length > 0
        ? customer.spokenLanguages[0]
        : 'English';

    const companionBackendUrl =
      process.env.COMPANION_API_URL || 'http://localhost:4001';
    const internalToken = process.env.INTERNAL_SERVICE_SECRET;

    const startDate = new Date(booking.date);
    const durationMs = (booking.durationHours || 1) * 60 * 60 * 1000;
    const endDate = new Date(startDate.getTime() + durationMs);

    const publicBookingRef = resolvePublicBookingRef(booking.bookingRef);

    const payload = {
      bookingId: booking.id,
      ...(publicBookingRef ? { bookingRef: publicBookingRef } : {}),
      companionId: booking.companionId,
      customerId,
      customerInitials: initials,
      customerTrustScore,
      customerSessionCount: completedSessions,
      customerVerified: isVerified,
      customerSafetyConsent: booking.safetyAcknowledged === true,
      category: this.mapActivityToCategory(booking.activityName),
      venueName: booking.venueName,
      venueArea: booking.venueArea || '',
      venueCity: booking.venueCity || '',
      venueType: booking.venueType || 'UNVERIFIED',
      venueMeetingPoint: booking.meetingPoint || '',
      venueLandmark: booking.landmark || '',
      ...(typeof extra?.venueLat === 'number' && Number.isFinite(extra.venueLat) ? { venueLat: extra.venueLat } : {}),
      ...(typeof extra?.venueLng === 'number' && Number.isFinite(extra.venueLng) ? { venueLng: extra.venueLng } : {}),
      ...(extra?.slotId ? { slotId: extra.slotId } : {}),
      ...(extra?.policyVersion ? { policyVersion: extra.policyVersion } : {}),
      proposedStart: startDate.toISOString(),
      proposedEnd: endDate.toISOString(),
      durationMinutes: Math.round((booking.durationHours || 1) * 60),
      language: preferredLanguage,
      estimatedEarning: booking.baseTotal,
      customerNote: booking.specialInstructions || undefined,
      bookingMode: booking.bookingMode ?? timing?.bookingMode ?? 'scheduled',
      paymentHoldMinutes: timing?.paymentHoldMinutes ?? 30,
      expiresAt: (
        timing?.acceptExpiresAt ??
        new Date(Date.now() + 15 * 60 * 1000)
      ).toISOString(),
    };

    if (this.companionClient) {
      try {
        await this.companionClient.createBookingRequest(payload);
        this.companionClient.clearDiscoveryCache();
        this.logger.log(
          `Successfully dispatched booking ${booking.id} to companion backend via CompanionClientService`,
        );
        return true;
      } catch (err: any) {
        this.logger.warn(
          `Failed to dispatch booking request to Companion Backend: ${err?.message || err}`,
        );
        return false;
      }
    }

    if (!internalToken) {
      this.logger.warn(
        'Cannot dispatch booking request: S2S secret is not configured.',
      );
      return false;
    }

    try {
      const res = await fetch(
        `${companionBackendUrl}/api/v1/internal/companion/requests`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-service-key': internalToken,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(12000),
        },
      );

      if (!res.ok) {
        this.logger.warn(
          `Failed to dispatch booking request to Companion Backend with status ${res.status}.`,
        );
        return false;
      } else {
        this.logger.log(
          `Successfully dispatched booking ${booking.id} to companion backend at ${companionBackendUrl}`,
        );
        return true;
      }
    } catch {
      this.logger.warn(
        'Could not connect to Companion Backend to dispatch booking request.',
      );
      return false;
    }
  }

  private mapActivityToCategory(activityName?: string): string {
    if (!activityName) return 'cafe_conversation';
    const norm = activityName.toLowerCase();
    if (norm.includes('walk') || norm.includes('explore')) return 'city_walk';
    if (
      norm.includes('art') ||
      norm.includes('museum') ||
      norm.includes('gallery')
    )
      return 'art_culture';
    if (
      norm.includes('food') ||
      norm.includes('dine') ||
      norm.includes('dinner') ||
      norm.includes('lunch')
    )
      return 'food_experience';
    if (norm.includes('shop')) return 'shopping_assistance';
    if (
      norm.includes('event') ||
      norm.includes('concert') ||
      norm.includes('festival')
    )
      return 'events';
    if (norm.includes('business') || norm.includes('network'))
      return 'business_networking';
    if (norm.includes('book')) return 'bookstore';
    if (
      norm.includes('wellness') ||
      norm.includes('fitness') ||
      norm.includes('yoga')
    )
      return 'wellness_walk';
    if (norm.includes('movie') || norm.includes('cinema')) return 'movies';
    return 'cafe_conversation';
  }

  private assertLocalScheduleMatches(
    startDate: Date,
    date: string,
    time: string,
    timeZone: string,
  ) {
    const dateMatch = date.match(/^(\d{4})-(\d{2})-(\d{2})/);
    const timeMatch = time.trim().match(/^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);
    if (!dateMatch || !timeMatch) {
      throw new BadRequestException(
        'Booking date and display time must use supported formats.',
      );
    }

    const [, year, month, day] = dateMatch;
    const [, hourText, minuteText, meridiem] = timeMatch;
    let requestedHour = Number(hourText);
    const requestedMinute = Number(minuteText);
    if (requestedMinute > 59) {
      throw new BadRequestException('Booking display time is invalid.');
    }
    if (meridiem) {
      if (requestedHour < 1 || requestedHour > 12) {
        throw new BadRequestException('Booking display time is invalid.');
      }
      requestedHour =
        meridiem.toUpperCase() === 'AM'
          ? requestedHour === 12
            ? 0
            : requestedHour
          : requestedHour === 12
            ? 12
            : requestedHour + 12;
    } else if (requestedHour > 23) {
      throw new BadRequestException('Booking display time is invalid.');
    }

    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(startDate);
      const value = (type: Intl.DateTimeFormatPartTypes) =>
        parts.find((part) => part.type === type)?.value;
      if (
        value('year') !== year ||
        value('month') !== month ||
        value('day') !== day ||
        Number(value('hour')) !== requestedHour ||
        Number(value('minute')) !== requestedMinute
      ) {
        throw new BadRequestException(
          'Booking timestamp does not match the selected local date and time.',
        );
      }
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      throw new BadRequestException(
        'A valid IANA time zone is required for the booking.',
      );
    }
  }

  async getInternalPaymentStatus(bookingId: string) {
    const booking = await this.prisma.customerBooking.findUnique({
      where: { id: bookingId },
      select: { id: true, status: true, paymentStatus: true },
    });
    if (!booking) {
      return { bookingId, found: false, status: null, paymentStatus: null };
    }
    return {
      bookingId: booking.id,
      found: true,
      status: booking.status,
      paymentStatus: booking.paymentStatus,
    };
  }

  async getCustomerIdentity(customerId: string) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      select: { id: true, name: true, accountStatus: true },
    });
    if (!customer) {
      return { id: customerId, name: null, accountType: 'CUSTOMER', found: false, deleted: false };
    }
    return {
      id: customer.id,
      name: customer.name || null,
      accountType: 'CUSTOMER',
      found: true,
      deleted: customer.accountStatus === 'deleted',
    };
  }

  // ── S2S: Admin Ban / Unban Customer ──
  async updateCustomerBanStatus(customerId: string, payload: { isBanned: boolean; reason?: string; phone?: string }) {
    let customer = await this.prisma.customer.findUnique({ where: { id: customerId } });
    if (!customer && payload.phone) {
      customer = await this.prisma.customer.findUnique({ where: { phone: payload.phone } });
    }
    if (!customer) {
      customer = await this.prisma.customer.findFirst({
        where: { OR: [{ id: customerId }, { phone: customerId }] },
      });
    }
    if (!customer) throw new NotFoundException('Customer not found');

    const targetId = customer.id;
    const newStatus = payload.isBanned ? 'suspended' : 'active';
    await this.prisma.customer.update({
      where: { id: targetId },
      data: payload.isBanned
        ? { accountStatus: newStatus, tokenVersion: { increment: 1 } }
        : { accountStatus: newStatus },
    });

    if (payload.isBanned) {
      // Invalidate refresh tokens and force-disconnect active sockets
      const existingTokens = await this.prisma.customerRefreshToken
        .findMany({ where: { customerId: targetId }, select: { sid: true } })
        .catch(() => []);
      await this.prisma.customerRefreshToken.deleteMany({
        where: { customerId: targetId },
      }).catch(() => {});
      if (this.chatService) {
        (this.chatService as any).chatGateway?.forceDisconnectRevokedSession?.({
          userId: targetId,
          all: true,
          reason: 'account_suspended',
        });
      }
      for (const row of existingTokens) {
        if (row.sid && (this.chatService as any)?.chatGateway?.redisService) {
          await (this.chatService as any).chatGateway.redisService.revokeSid(row.sid, 1800).catch(() => {});
        }
      }

      // Add notification
      await this.prisma.customerNotification.create({
        data: {
          customerId: targetId,
          title: 'Account Suspended',
          description: `Your account has been suspended: ${payload.reason || 'Violation of terms.'}`,
          category: 'safety',
          icon: 'alert-octagon',
          iconColor: '#E74C3C',
          route: 'AccountSuspendedScreen',
          stack: 'SafetyStack',
        },
      }).catch(() => {});
    }

    this.logger.log(`[S2S Admin] Customer ${targetId} (phone: ${customer.phone}) ban status set to: ${newStatus}`);
    return { success: true, accountStatus: newStatus, customerId: targetId };
  }

  async updateCustomerVerificationStatus(customerId: string, payload: { status: 'approved' | 'rejected'; reason?: string }) {
    let customer = await this.prisma.customer.findUnique({ where: { id: customerId } });
    if (!customer) {
      customer = await this.prisma.customer.findFirst({
        where: { OR: [{ id: customerId }, { phone: customerId }] },
      });
    }
    if (!customer) throw new NotFoundException('Customer not found');

    const kycStatus = payload.status === 'approved' ? 'verified' : 'rejected';
    await this.prisma.customer.update({
      where: { id: customer.id },
      data: { kycStatus },
    });

    await this.prisma.customerKyc.upsert({
      where: { customerId: customer.id },
      create: {
        customerId: customer.id,
        status: payload.status === 'approved' ? 'verified' : 'rejected',
        verifiedAt: payload.status === 'approved' ? new Date() : null,
        rejectionReason: payload.status === 'rejected' ? (payload.reason || 'Verification rejected by administrator') : null,
      },
      update: {
        status: payload.status === 'approved' ? 'verified' : 'rejected',
        verifiedAt: payload.status === 'approved' ? new Date() : null,
        rejectionReason: payload.status === 'rejected' ? (payload.reason || 'Verification rejected by administrator') : null,
      },
    });

    this.logger.log(`[S2S Admin] Customer ${customer.id} KYC status updated to: ${kycStatus}`);
    return { success: true, customerId: customer.id, kycStatus };
  }
}
