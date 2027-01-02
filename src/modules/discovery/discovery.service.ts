import { Injectable, NotFoundException, BadRequestException, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CompanionFilterDto } from './dto/discovery.dto';
import { CompanionClientService } from '../companion-client/companion-client.service';
import { ACTIVITY_CATEGORIES } from '../../common/constants/activity-catalog';
import { SystemController } from '../system/system.controller';
import {
  BOOKING_POLICY_VERSION,
  DEFAULT_BOOKING_POLICY,
  getLocalCalendarDayIndex,
  hasSessionGapConflict,
  isAllowedDurationHours,
  isValidTimeZone,
  resolveBookingPolicy,
} from '../booking/booking-policy.util';

export { CompanionFilterDto };

const REVIEW_TAG_LABEL_MAP: Record<string, string> = {
  punctual: 'Punctual',
  late: 'Arrived Late',
  rude_unprofessional: 'Unprofessional',
  made_uncomfortable: 'Made Uncomfortable',
  respectful: 'Respectful',
  good_communicator: 'Good Communicator',
  fun: 'Fun Company',
  no_show_risk: 'No-Show Concern',
  great_listener: 'Great Listener',
  dressed_well: 'Dressed Well',
  safe_comforting: 'Safe & Comforting',
  catfished_fake_profile: 'Different From Profile',
  boring: 'Low Engagement',
  great_conversation: 'Great Conversation',
  polite_respectful: 'Polite & Respectful',
  good_buildin: 'Good Rapport',
  good_building: 'Good Rapport',
};

function sanitizeReviewerDisplayName(name?: string | null): string {
  const clean = String(name || '').trim();
  if (!clean) return 'Verified customer';
  if (/^\+?\d[\d\s-]{6,}$/.test(clean)) return 'Verified customer';
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(clean)) return 'Verified customer';
  return clean;
}

function normalizeReviewTagLabels(tags: unknown, reviewTagsMaster?: any[]): string[] {
  if (!Array.isArray(tags)) return [];
  const masterMap = new Map<string, string>();
  if (Array.isArray(reviewTagsMaster)) {
    for (const item of reviewTagsMaster) {
      const code = String(item?.code || item?.id || '').trim().toLowerCase();
      const rawLabel =
        typeof item?.label === 'string'
          ? item.label
          : item?.label?.en || item?.labelText || '';
      const cleanLabel = String(rawLabel || '').trim();
      if (code && cleanLabel && !/^[A-Z0-9_]+$/.test(cleanLabel)) {
        masterMap.set(code, cleanLabel);
      }
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const str = String(raw || '').trim();
    if (!str) continue;
    const key = str.toLowerCase().replace(/[\s-]+/g, '_');
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(str)) continue;
    const mapped = masterMap.get(key) || REVIEW_TAG_LABEL_MAP[key];
    const resolved =
      mapped ||
      (/^[A-Z0-9_]+$/.test(str) || str.includes('_')
        ? str
            .toLowerCase()
            .replace(/[_-]+/g, ' ')
            .replace(/\b\w/g, (c) => c.toUpperCase())
        : str);
    if (resolved && !seen.has(resolved.toLowerCase())) {
      seen.add(resolved.toLowerCase());
      out.push(resolved);
    }
  }
  return out;
}

const CATEGORY_COLORS = ['#D4AF37', '#E11D48', '#10B981', '#3B82F6', '#8B5CF6', '#F59E0B', '#EC4899'];

@Injectable()
export class DiscoveryService {
  private readonly logger = new Logger(DiscoveryService.name);

  constructor(
    private prisma: PrismaService,
    private companionClient: CompanionClientService,
  ) {}

  async getMasterData(refresh?: boolean) {
    const bundle = await this.companionClient.getMasterDataBundle(refresh).catch(() => null);
    if (bundle) {
      return SystemController.buildLiveAdminValues(bundle);
    }

    return {
      ...SystemController.buildLiveAdminValues(null),
      cities: [],
      areas: [],
      interests: ACTIVITY_CATEGORIES,
      languages: [],
    };
  }

  async getCampaigns(customerId?: string) {
    const customer = customerId
      ? await this.prisma.customer.findUnique({
          where: { id: customerId },
          select: { city: true },
        })
      : null;
    return this.companionClient.getCampaigns(customer?.city ?? undefined);
  }

  private async fetchCompanionsFromService(query?: Record<string, any>) {
    return this.companionClient.getCompanions(query);
  }

  private async fetchCompanionDetailFromService(companionId: string) {
    return this.companionClient.getCompanionById(companionId);
  }

  async getCompanions(filter: CompanionFilterDto, customerId?: string) {
    const isScheduledMode = filter.bookingMode === 'scheduled';
    const hasCoords =
      filter.lat !== undefined &&
      filter.lng !== undefined &&
      Number.isFinite(Number(filter.lat)) &&
      Number.isFinite(Number(filter.lng)) &&
      Math.abs(Number(filter.lat)) <= 90 &&
      Math.abs(Number(filter.lng)) <= 180 &&
      !(Number(filter.lat) === 0 && Number(filter.lng) === 0);

    // P0-01: Never return unrestricted global results for Book Now when GPS/venue coords are missing.
    if (!isScheduledMode && !hasCoords) {
      return {
        companions: [],
        total: 0,
        page: filter.page || 1,
        limit: filter.limit || 12,
        totalPages: 1,
        reasonCode: 'GPS_REQUIRED',
        message: 'Enable location or select a public venue to find nearby companions.',
      };
    }

    const rawRadius = filter.maxDistance ?? filter.radiusKm;
    const effectiveRadius =
      !isScheduledMode
        ? Math.min(10, Math.max(1, Number.isFinite(Number(rawRadius)) && Number(rawRadius) > 0 ? Number(rawRadius) : 5))
        : undefined;
    const [data, blocked] = await Promise.all([
      this.fetchCompanionsFromService({
        city: filter.city,
        category: filter.category,
        gender: filter.gender,
        search: filter.search,
        page: filter.page,
        limit: filter.limit,
        minRating: filter.minRating,
        maxPrice: filter.maxPrice,
        maxDistance: effectiveRadius,
        lat: !isScheduledMode ? filter.lat : undefined,
        lng: !isScheduledMode ? filter.lng : undefined,
        isOnline: isScheduledMode ? undefined : filter.isOnline,
        bookingMode: filter.bookingMode,
      }),
      customerId
        ? this.prisma.customerBlock.findMany({
            where: { blockerId: customerId },
            select: { blockedId: true },
          })
        : Promise.resolve([]),
    ]);
    // P0-05: Never mutate shared cached discovery objects during customer-specific filtering.
    if (data?.companions && Array.isArray(data.companions)) {
      const blockedIds = customerId ? new Set(blocked.map((b) => b.blockedId)) : new Set<string>();
      const filteredCompanions = data.companions.filter((c: any) => {
        if (blockedIds.has(c.id)) return false;
        if (isScheduledMode) {
          return c?.acceptsScheduled !== false;
        }
        return c?.isOnline !== false && c?.isBookable !== false;
      });
      return {
        ...data,
        companions: filteredCompanions,
        total: typeof data.total === 'number' ? filteredCompanions.length : filteredCompanions.length,
      };
    }
    return data && typeof data === 'object' ? { ...data } : data;
  }

  async getFeaturedCompanions(customerId?: string) {
    const [data, blocked] = await Promise.all([
      this.fetchCompanionsFromService({ limit: 10 }),
      customerId
        ? this.prisma.customerBlock.findMany({
            where: { blockerId: customerId },
            select: { blockedId: true },
          })
        : Promise.resolve([]),
    ]);
    const rawList = Array.isArray(data?.companions) ? [...data.companions] : [];
    const allCompanions = rawList.filter(
      (c: any) => c?.isOnline !== false && c?.isBookable !== false,
    );
    const topRated = allCompanions.filter((c: any) => (c.rating ?? 0) >= 4.8);
    let list = topRated.length > 0 ? topRated : allCompanions.slice(0, 6);
    if (customerId && list.length > 0 && blocked.length > 0) {
      const blockedIds = new Set(blocked.map((b) => b.blockedId));
      list = list.filter((c: any) => !blockedIds.has(c.id));
    }
    return list;
  }

  async getCompanionDetail(
    companionId: string,
    customerId?: string,
    bypassCache = false,
  ) {
    if (bypassCache) {
      this.companionClient?.invalidateCompanionDetailCache?.(companionId);
    }
    const [isBlocked, profile, localReviewsRaw, bundle] = await Promise.all([
      customerId
        ? this.prisma.customerBlock.findFirst({
            where: { blockerId: customerId, blockedId: companionId },
          })
        : Promise.resolve(null),
      this.fetchCompanionDetailFromService(companionId),
      this.prisma.customerReview
        .findMany({
          where: { companionId, isPublic: true },
          include: {
            customer: { select: { name: true } },
            booking: { select: { activityName: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: 50,
        })
        .catch(() => [] as any[]),
      this.companionClient?.getMasterDataBundle?.()?.catch?.(() => null) ?? Promise.resolve(null),
    ]);
    const localReviews: any[] = Array.isArray(localReviewsRaw) ? localReviewsRaw : [];
    if (isBlocked) {
      throw new NotFoundException('Companion profile is unavailable.');
    }

    try {
      if (Array.isArray(localReviews) && localReviews.length > 0) {
        const totalRating = localReviews.reduce((sum: number, r: any) => sum + Number(r.rating || 0), 0);
        const avg = Number((totalRating / localReviews.length).toFixed(1));
        const masterReviewTags = Array.isArray(bundle?.reviewTags) ? bundle.reviewTags : [];
        const existingItems = (profile.reviews?.items || []).map((item: any) => ({
          ...item,
          author: sanitizeReviewerDisplayName(
            item?.author === 'Customer' ? 'Verified customer' : item?.author,
          ),
          highlights: normalizeReviewTagLabels(item?.highlights || item?.tags, masterReviewTags),
        }));
        const localItems = localReviews.map((r) => ({
          id: r.id,
          author: sanitizeReviewerDisplayName(r.customer?.name),
          date: r.createdAt
            ? new Date(r.createdAt).toLocaleDateString('en-GB', {
                day: 'numeric',
                month: 'short',
                year: 'numeric',
              })
            : 'Recent',
          activity: r.booking?.activityName || 'Meetup',
          text: r.comment || '',
          rating: r.rating,
          highlights: normalizeReviewTagLabels(r.tags || [], masterReviewTags),
        }));

        const existingIds = new Set(existingItems.map((i: any) => i.id));
        const combinedItems = [
          ...existingItems,
          ...localItems.filter((i) => !existingIds.has(i.id)),
        ];

        profile.reviews = {
          average:
            profile.reviews && profile.reviews.count > 0
              ? profile.reviews.average
              : avg,
          count: Math.max(profile.reviews?.count || 0, combinedItems.length),
          categories: profile.reviews?.categories ?? null,
          items: combinedItems,
        };
        profile.rating = profile.reviews.average;
        profile.totalReviews = profile.reviews.count;
      } else if (profile.reviews && (profile.reviews.count || 0) === 0) {
        profile.reviews = {
          ...profile.reviews,
          average: 0,
          categories: null,
        };
      }
    } catch {
      // Safe fallback to profile
    }

    return profile;
  }

  async getCompanionAvailability(
    companionId: string,
    customerId?: string,
    query?: { startDate?: string; days?: number; durationHours?: number; bookingMode?: string },
  ) {
    if (customerId) {
      const isBlocked = await this.prisma.customerBlock?.findFirst?.({
        where: { blockerId: customerId, blockedId: companionId },
      });
      if (isBlocked) {
        throw new NotFoundException('Companion availability is unavailable.');
      }
    }

    const bundle = await this.companionClient.getMasterDataBundle?.().catch(() => null);
    const policy = resolveBookingPolicy(bundle?.systemConfig);
    const requestedDurationHrs =
      query?.durationHours !== undefined && query?.durationHours !== null ? Number(query.durationHours) : 1;
    if (!Number.isFinite(requestedDurationHrs) || !isAllowedDurationHours(requestedDurationHrs, policy)) {
      throw new BadRequestException(
        `Duration must be one of: ${(policy.durationOptionsHours || [1, 2, 3]).join(', ')} hour(s).`,
      );
    }

    const upstream = await this.companionClient.getCompanionAvailability(
      companionId,
      query,
    );
    if (!upstream || !Array.isArray(upstream.days) || !this.prisma.customerBooking?.findMany) {
      return upstream;
    }

    const now = new Date();
    const nowMs = now.getTime();
    const timeZone = isValidTimeZone(policy.timezone) ? policy.timezone : DEFAULT_BOOKING_POLICY.timezone;
    const todayIdx = getLocalCalendarDayIndex(now, timeZone);
    const requestedMode =
      query?.bookingMode === 'book_now' || query?.bookingMode === 'scheduled'
        ? query.bookingMode
        : upstream.bookingMode === 'book_now' || upstream.bookingMode === 'scheduled'
          ? upstream.bookingMode
          : undefined;
    const isBookNow = requestedMode === 'book_now';
    const durationMinutes = Math.round(requestedDurationHrs * 60);
    const firstDate = upstream.days[0]?.date;
    const lastDate = upstream.days[upstream.days.length - 1]?.date;
    if (!firstDate || !lastDate) return upstream;

    const windowStart = new Date(`${firstDate}T00:00:00.000Z`);
    const windowEnd = new Date(new Date(`${lastDate}T23:59:59.999Z`).getTime() + 24 * 60 * 60 * 1000);
    const blockingCustomerBookings = await this.prisma.customerBooking
      .findMany({
        where: {
          companionId,
          status: { in: ['pending', 'counter_proposed', 'accepted', 'confirmed', 'in_progress'] },
          date: { gte: new Date(windowStart.getTime() - 12 * 60 * 60 * 1000), lte: windowEnd },
        },
        select: { id: true, date: true, durationHours: true },
      })
      .catch(() => []);

    const bookingWindows = blockingCustomerBookings.map((b: any) => {
      const startMs = new Date(b.date).getTime();
      const endMs = startMs + Math.max(1, Number(b.durationHours) || 1) * 60 * 60 * 1000;
      return { startMs, endMs };
    });

    const gapMinutes = policy.betweenSessionGapMinutes;
    const bookNowMaxStartMs = nowMs + policy.bookNowMaxHoursAway * 3_600_000;

    const days = upstream.days.map((day: any) => {
      if (!Array.isArray(day.slots) || day.slots.length === 0) return day;
      const slots = day.slots
        .map((slot: any) => {
          if (!slot.isoStart) return slot;
          const slotStartMs = Date.parse(slot.isoStart);
          if (!Number.isFinite(slotStartMs)) return slot;
          const slotEndMs = slotStartMs + durationMinutes * 60 * 1000;
          if (isBookNow) {
            if (getLocalCalendarDayIndex(new Date(slotStartMs), timeZone) !== todayIdx) return null;
            if (slotStartMs > bookNowMaxStartMs) return null;
            if (
              policy.allowCrossMidnightEnd !== true &&
              getLocalCalendarDayIndex(new Date(slotEndMs - 1), timeZone) !== todayIdx
            ) {
              return null;
            }
          }
          if (!slot.available) return slot;

          const hoursAway = (slotStartMs - nowMs) / 3_600_000;
          const effectiveMode =
            requestedMode ??
            (getLocalCalendarDayIndex(new Date(slotStartMs), timeZone) === todayIdx &&
            hoursAway <= policy.bookNowMaxHoursAway
              ? 'book_now'
              : 'scheduled');
          const payHoldMin =
            effectiveMode === 'book_now'
              ? policy.bookNowPayHoldMinutes
              : hoursAway < 24
                ? policy.sameDayPayHoldMinutes
                : policy.advancePayHoldMinutes;
          const minCutLead = policy.minAcceptWindowMinutes + payHoldMin + policy.travelPrepMinutes;
          const requiredLeadMin =
            effectiveMode === 'book_now'
              ? Math.max(policy.bookNowLeadMinutes ?? DEFAULT_BOOKING_POLICY.bookNowLeadMinutes!, minCutLead)
              : minCutLead;
          if (slotStartMs < nowMs + requiredLeadMin * 60_000) {
            return { ...slot, available: false, reason: 'Past or too soon', reasonCode: 'NO_NEAR_SLOT' };
          }
          const overlaps = bookingWindows.some((w) =>
            hasSessionGapConflict(slotStartMs, slotEndMs, w.startMs, w.endMs, gapMinutes),
          );
          return overlaps
            ? { ...slot, available: false, reason: 'Already booked', reasonCode: 'BUSY' }
            : slot;
        })
        .filter(Boolean);
      const anyOpen = slots.some((s: any) => s.available);
      const nextReasonCode = anyOpen
        ? undefined
        : slots.length > 0 && slots.every((s: any) => s.reasonCode === 'BUSY')
          ? 'BUSY'
          : isBookNow
            ? 'NO_NEAR_SLOT'
            : day.reasonCode || 'NO_NEAR_SLOT';
      return {
        ...day,
        status: !anyOpen && (day.status === 'available' || day.status === 'unscheduled_default')
          ? 'no_slots'
          : day.status,
        reason: !anyOpen && !day.reason
          ? isBookNow
            ? 'No instant availability today within the next window.'
            : 'All slots on this date are booked or past.'
          : day.reason,
        ...(nextReasonCode ? { reasonCode: nextReasonCode } : {}),
        slots,
      };
    });

    const filteredDays = isBookNow ? days.slice(0, 1) : days;
    const nextAvailableStart =
      filteredDays.flatMap((d: any) => d.slots || []).find((s: any) => s?.available)?.isoStart ?? null;
    const overallReasonCode = nextAvailableStart
      ? undefined
      : filteredDays[0]?.reasonCode || upstream.reasonCode || (isBookNow ? 'NO_NEAR_SLOT' : 'CLOSED');

    return {
      ...upstream,
      serverTime: upstream.serverTime || now.toISOString(),
      timezone: upstream.timezone || timeZone,
      timeZone: upstream.timeZone || timeZone,
      policyVersion: upstream.policyVersion || policy.policyVersion || BOOKING_POLICY_VERSION,
      bookingMode: requestedMode ?? upstream.bookingMode ?? null,
      nextAvailableStart,
      ...(overallReasonCode ? { reasonCode: overallReasonCode } : {}),
      days: filteredDays,
    };
  }

  async getFavorites(customerId: string) {
    const favorites = await this.prisma.customerFavorite.findMany({
      where: { customerId },
      orderBy: { savedAt: 'desc' },
    });
    if (!favorites.length) return [];
    const profiles = await Promise.all(
      favorites.map(async (f) => {
        try {
          return await this.fetchCompanionDetailFromService(f.companionId);
        } catch (err: any) {
          if (err instanceof NotFoundException || err?.status === 404) {
            return {
              id: f.companionId,
              displayName: 'Unavailable Companion',
              name: 'Unavailable Companion',
              unavailable: true,
              categories: [],
              activities: [],
              reviews: { average: 0, count: 0, items: [] },
            };
          }
          throw err;
        }
      }),
    );
    return profiles.filter(Boolean);
  }

  async addFavorite(customerId: string, companionId: string) {
    if (this.companionClient && typeof (this.companionClient as any).getCompanionById === 'function') {
      await this.getCompanionDetail(companionId, customerId);
    }
    await this.prisma.customerFavorite.upsert({
      where: { customerId_companionId: { customerId, companionId } },
      create: { customerId, companionId },
      update: {},
    });
    return { message: 'Added to favorites' };
  }

  async removeFavorite(customerId: string, companionId: string) {
    await this.prisma.customerFavorite.deleteMany({
      where: { customerId, companionId },
    });
    return { message: 'Removed from favorites' };
  }

  async getInterests() {
    const bundle = await this.companionClient.getMasterDataBundle().catch(() => null);
    if (bundle?.interests && bundle.interests.length > 0) {
      return bundle.interests.map((i: any) => ({
        id: i.id,
        name: i.name,
        icon: i.icon || 'star-outline',
        category: (i.category || 'general').toLowerCase(),
        multiplier: Number(i.multiplier ?? i.basePriceMultiplier ?? 1) || 1,
      }));
    }
    return [
      {
        id: 'int_1',
        name: 'Coffee & Conversation',
        icon: 'coffee',
        category: 'social',
      },
      {
        id: 'int_2',
        name: 'Fine Dining & Food',
        icon: 'silverware-fork-knife',
        category: 'dining',
      },
      {
        id: 'int_3',
        name: 'Shopping & Styling',
        icon: 'shopping',
        category: 'lifestyle',
      },
      {
        id: 'int_4',
        name: 'Movies & Cinema',
        icon: 'filmstrip',
        category: 'entertainment',
      },
      {
        id: 'int_5',
        name: 'Art & Museums',
        icon: 'palette',
        category: 'culture',
      },
      {
        id: 'int_6',
        name: 'Fitness & Workout',
        icon: 'dumbbell',
        category: 'health',
      },
      {
        id: 'int_7',
        name: 'City Guide & Walk',
        icon: 'map-marker-path',
        category: 'travel',
      },
      {
        id: 'int_8',
        name: 'Nightlife & Events',
        icon: 'glass-cocktail',
        category: 'nightlife',
      },
      {
        id: 'int_9',
        name: 'Networking & Biz',
        icon: 'briefcase',
        category: 'career',
      },
      {
        id: 'int_10',
        name: 'Gaming & Anime',
        icon: 'gamepad-variant',
        category: 'entertainment',
      },
    ];
  }

  getActivities() {
    const cached = this.companionClient?.getCachedMasterBundle?.();
    if (Array.isArray(cached?.interests) && cached.interests.length > 0) {
      return cached.interests.map((i: any) => ({
        id: i.id,
        defaultTitle: this.extractLabel(i.name) || i.id,
        icon: i.icon || 'star-outline',
        multiplier: Number(i.multiplier ?? i.basePriceMultiplier ?? 1) || 1,
      }));
    }
    return ACTIVITY_CATEGORIES.map(({ id, title, icon }) => ({
      id,
      defaultTitle: title,
      icon,
    }));
  }

  async getLiveActivities() {
    const bundle = await this.companionClient?.getMasterDataBundle?.().catch(() => null);
    if (Array.isArray(bundle?.interests) && bundle.interests.length > 0) {
      return bundle.interests.map((i: any) => {
        const labelText = this.extractLabel(i.name) || i.id;
        return {
          id: i.id,
          name: labelText,
          defaultTitle: labelText,
          icon: i.icon || 'star-outline',
          category: (i.category || 'activity').toLowerCase(),
          multiplier: Number(i.multiplier ?? i.basePriceMultiplier ?? 1) || 1,
        };
      });
    }
    return this.getActivities();
  }

  async getHomeData(customerId?: string) {
    const startTime = Date.now();
    let unreadNotificationCount = 0;
    let upcomingBookingCount = 0;
    let activeBooking = null;
    let customerProfile = null;

    if (customerId) {
      const [unreadCountRes, upcomingCountRes, profileRes, activeBookingRes] =
        await Promise.all([
          this.prisma.customerNotification
            .count({
              where: { customerId, isRead: false },
            })
            .catch(() => 0),

          this.prisma.customerBooking
            .count({
              where: {
                customerId,
                status: {
                  in: ['pending', 'accepted', 'confirmed', 'in_progress'],
                },
              },
            })
            .catch(() => 0),

          this.prisma.customer
            .findUnique({
              where: { id: customerId },
              select: {
                id: true,
                name: true,
                photoUrl: true,
                city: true,
                gender: true,
                interests: true,
              },
            })
            .catch(() => null),

          this.prisma.customerBooking
            .findFirst({
              where: {
                customerId,
                status: { in: ['accepted', 'confirmed', 'in_progress'] },
              },
              orderBy: { date: 'asc' },
            })
            .catch(() => null),
        ]);

      unreadNotificationCount = unreadCountRes;
      upcomingBookingCount = upcomingCountRes;
      customerProfile = profileRes;
      activeBooking = activeBookingRes;
    }

    const [featuredCompanions, campaignsRes, bundle] = await Promise.all([
      this.getFeaturedCompanions(customerId),
      this.companionClient
        .getCampaigns(customerProfile?.city ?? undefined)
        .catch(() => {
          this.logger.warn('Campaign feed unavailable');
          return { success: false, campaigns: [] };
        }),
      this.companionClient.getMasterDataBundle?.().catch(() => null) ?? Promise.resolve(null),
    ]);

    const maxFeatured = Number(bundle?.discoveryUi?.maxFeaturedCompanions);
    const boundedFeatured =
      Number.isFinite(maxFeatured) && maxFeatured > 0
        ? featuredCompanions.slice(0, maxFeatured)
        : featuredCompanions;

    const categories =
      Array.isArray(bundle?.interests) && bundle.interests.length > 0
        ? bundle.interests.map((interest: any, idx: number) => ({
            id: interest.id,
            title: this.extractLabel(interest.name) || interest.id,
            icon: interest.icon || 'star-outline',
            color: CATEGORY_COLORS[idx % CATEGORY_COLORS.length],
            category: interest.category,
            multiplier: Number(interest.multiplier ?? interest.basePriceMultiplier ?? 1) || 1,
          }))
        : [
            {
              id: 'coffee',
              title: 'Coffee Meetups',
              icon: 'coffee',
              color: '#D4AF37',
            },
            { id: 'movie', title: 'Movie Buffs', icon: 'movie', color: '#E11D48' },
            { id: 'city', title: 'City Walk', icon: 'map-marker', color: '#10B981' },
            { id: 'study', title: 'Study Buddy', icon: 'book', color: '#3B82F6' },
            {
              id: 'shopping',
              title: 'Shopping & Lifestyle',
              icon: 'shopping',
              color: '#8B5CF6',
            },
          ];

    const durationMs = Date.now() - startTime;
    this.logger.log(
      `[Customer Home API] GET /api/v1/discovery/home | customer: ${customerId ? 'authenticated' : 'guest'} | categories: ${categories.length} | featuredCompanions: ${boundedFeatured.length} | campaigns: ${campaignsRes.campaigns.length} | unreadNotifs: ${unreadNotificationCount} | upcomingBookings: ${upcomingBookingCount} | duration: ${durationMs}ms`,
    );

    return {
      success: true,
      data: {
        profile: customerProfile,
        categories,
        featuredCompanions: boundedFeatured,
        campaigns: campaignsRes.campaigns || [],
        campaignsAvailable: campaignsRes.success,
        specialEvents: Array.isArray(bundle?.specialEvents) ? bundle.specialEvents : [],
        discoveryUi: bundle?.discoveryUi || null,
        quickAccess: {
          notificationCount: unreadNotificationCount,
          bookingCount: upcomingBookingCount,
        },
        activeBooking,
      },
    };
  }

  private extractLabel(value: unknown): string {
    if (typeof value === 'string') return value.trim();
    if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
    const record = value as Record<string, unknown>;
    const preferred = record.en ?? Object.values(record).find((item) => typeof item === 'string');
    return typeof preferred === 'string' ? preferred.trim() : '';
  }

  async getVenues(cityId?: string, placeType?: string) {
    const bundle = await this.companionClient.getMasterDataBundle().catch(() => null);
    const cityNameById = new Map<string, string>();
    for (const c of bundle?.cities || []) {
      const label = this.extractLabel(c?.name);
      if (c?.id && label) cityNameById.set(c.id, label);
    }
    const areaNameById = new Map<string, string>();
    for (const a of bundle?.areas || []) {
      const label = this.extractLabel(a?.name);
      if (a?.id && label) areaNameById.set(a.id, label);
    }

    let venues: any[] = bundle
      ? (bundle.venues || []).map((v: any) => ({
          ...v,
          ...(v.cityId && cityNameById.has(v.cityId) ? { city: cityNameById.get(v.cityId) } : {}),
          ...(v.areaId && areaNameById.has(v.areaId) ? { area: areaNameById.get(v.areaId) } : {}),
        }))
      : [
      {
        id: 'venue-ngma-blr',
        name: 'National Gallery of Modern Art (NGMA)',
        address: '49, Manikyavelu Mansion, Palace Rd, Vasanth Nagar, Bengaluru',
        placeType: 'GALLERY',
        city: 'Bengaluru',
      },
      {
        id: 'venue-thirdwave-koramangala',
        name: 'Third Wave Coffee - Koramangala',
        address: '80 Feet Rd, 4th Block, Koramangala, Bengaluru',
        placeType: 'CAFE',
        city: 'Bengaluru',
      },
      {
        id: 'venue-starbucks-indiranagar',
        name: 'Starbucks Reserve - Indiranagar',
        address: '100 Feet Rd, HAL 2nd Stage, Indiranagar, Bengaluru',
        placeType: 'CAFE',
        city: 'Bengaluru',
      },
      {
        id: 'venue-forum-mall',
        name: 'The Forum Mall - Koramangala',
        address: 'Hosur Rd, Chikku Lakshmaiah Layout, Koramangala, Bengaluru',
        placeType: 'MALL',
        city: 'Bengaluru',
      },
    ];

    if (cityId) {
      const targetCity = cityId.trim().toLowerCase();
      venues = venues.filter(
        (v: any) =>
          v.cityId === cityId ||
          String(v.city || '').trim().toLowerCase() === targetCity,
      );
    }
    if (placeType) {
      const ptUpper = placeType.toUpperCase();
      venues = venues.filter((v: any) => (v.placeType || '').toUpperCase() === ptUpper);
    }

    return {
      success: true,
      data: venues,
    };
  }
}
