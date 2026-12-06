import { Injectable, NotFoundException, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CompanionFilterDto } from './dto/discovery.dto';
import { CompanionClientService } from '../companion-client/companion-client.service';
import { ACTIVITY_CATEGORIES } from '../../common/constants/activity-catalog';

export { CompanionFilterDto };

@Injectable()
export class DiscoveryService {
  private readonly logger = new Logger(DiscoveryService.name);
  private masterDataCache: any = null;
  private masterDataExpiresAt = 0;

  constructor(
    private prisma: PrismaService,
    private companionClient: CompanionClientService,
  ) {}

  async getMasterData(refresh?: boolean) {
    const now = Date.now();
    if (!refresh && this.masterDataCache && this.masterDataExpiresAt > now) {
      return this.masterDataCache;
    }

    const adminUrl = (process.env.ADMIN_API_URL || 'http://admin-backend:4000').replace(/\/+$/, '');
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET || '';

    try {
      const res = await fetch(`${adminUrl}/api/internal/master-data/bundle`, {
        method: 'GET',
        headers: {
          'X-Internal-Service-Key': internalSecret,
        },
        signal: AbortSignal.timeout(5000),
      });

      if (res.ok) {
        const body: any = await res.json();
        const data = body?.data || body;
        this.masterDataCache = data;
        this.masterDataExpiresAt = now + 30 * 1000;
        return data;
      }
    } catch (err: any) {
      this.logger.warn(`Failed to fetch master data bundle from Admin: ${err?.message}`);
    }

    if (this.masterDataCache) {
      return this.masterDataCache;
    }

    return {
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
    const data = await this.fetchCompanionsFromService({
      city: filter.city,
      category: filter.category,
      gender: filter.gender,
      search: filter.search,
      page: filter.page,
      limit: filter.limit,
      minRating: filter.minRating,
      maxPrice: filter.maxPrice,
      maxDistance: filter.maxDistance,
      isOnline: filter.isOnline,
    });
    if (customerId && data?.companions) {
      const blocked = await this.prisma.customerBlock.findMany({
        where: { blockerId: customerId },
        select: { blockedId: true },
      });
      if (blocked.length > 0) {
        const blockedIds = new Set(blocked.map((b) => b.blockedId));
        data.companions = data.companions.filter((c: any) => !blockedIds.has(c.id));
        if (typeof data.total === 'number') {
          data.total = data.companions.length;
        }
      }
    }
    return data;
  }

  async getFeaturedCompanions(customerId?: string) {
    const data = await this.fetchCompanionsFromService({ limit: 10 });
    let list = (data.companions || []).filter((c: any) => (c.rating ?? 0) >= 4.8);
    if (customerId && list.length > 0) {
      const blocked = await this.prisma.customerBlock.findMany({
        where: { blockerId: customerId },
        select: { blockedId: true },
      });
      if (blocked.length > 0) {
        const blockedIds = new Set(blocked.map((b) => b.blockedId));
        list = list.filter((c: any) => !blockedIds.has(c.id));
      }
    }
    return list;
  }

  async getCompanionDetail(companionId: string, customerId?: string) {
    if (customerId) {
      const isBlocked = await this.prisma.customerBlock.findFirst({
        where: { blockerId: customerId, blockedId: companionId },
      });
      if (isBlocked) {
        throw new NotFoundException('Companion profile is unavailable.');
      }
    }
    const profile = await this.fetchCompanionDetailFromService(companionId);

    try {
      const localReviews = await this.prisma.customerReview.findMany({
        where: { companionId, isPublic: true },
        include: { customer: { select: { name: true } }, booking: true },
        orderBy: { createdAt: 'desc' },
      });

      if (localReviews.length > 0) {
        const totalRating = localReviews.reduce((sum, r) => sum + r.rating, 0);
        const avg = Number((totalRating / localReviews.length).toFixed(1));

        const existingItems = profile.reviews?.items || [];
        const localItems = localReviews.map((r) => ({
          id: r.id,
          author: r.customer?.name
            ? `${r.customer.name.slice(0, 2)}.`.toUpperCase()
            : 'Customer',
          date: r.createdAt
            ? new Date(r.createdAt).toLocaleDateString('en-GB', {
                day: 'numeric',
                month: 'short',
                year: 'numeric',
              })
            : 'Recent',
          activity: r.booking?.activityName || 'Experience',
          text: r.comment || '',
          rating: r.rating,
          highlights: r.tags || [],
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
          categories: profile.reviews?.categories || {
            punctuality: 5.0,
            communication: 5.0,
            behavior: 4.9,
          },
          items: combinedItems,
        };
        profile.rating = profile.reviews.average;
        profile.totalReviews = profile.reviews.count;
      }
    } catch {
      // Safe fallback to profile
    }

    return profile;
  }

  async getFavorites(customerId: string) {
    const favorites = await this.prisma.customerFavorite.findMany({
      where: { customerId },
    });
    if (!favorites.length) return [];
    const profiles = await Promise.all(
      favorites.map((f) =>
        this.fetchCompanionDetailFromService(f.companionId).catch(() => null),
      ),
    );
    return profiles.filter(Boolean);
  }

  async addFavorite(customerId: string, companionId: string) {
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
    return ACTIVITY_CATEGORIES.map(({ id, title, icon }) => ({
      id,
      defaultTitle: title,
      icon,
    }));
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

    const categories = [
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

    const [featuredCompanions, campaignsRes] = await Promise.all([
      this.getFeaturedCompanions(customerId),
      this.companionClient
        .getCampaigns(customerProfile?.city ?? undefined)
        .catch(() => {
          this.logger.warn('Campaign feed unavailable');
          return { success: false, campaigns: [] };
        }),
    ]);

    const durationMs = Date.now() - startTime;
    this.logger.log(
      `[Customer Home API] GET /api/v1/discovery/home | customer: ${customerId ? 'authenticated' : 'guest'} | categories: ${categories.length} | featuredCompanions: ${featuredCompanions.length} | campaigns: ${campaignsRes.campaigns.length} | unreadNotifs: ${unreadNotificationCount} | upcomingBookings: ${upcomingBookingCount} | duration: ${durationMs}ms`,
    );

    return {
      success: true,
      data: {
        profile: customerProfile,
        categories,
        featuredCompanions,
        campaigns: campaignsRes.campaigns || [],
        campaignsAvailable: campaignsRes.success,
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

    let venues: any[] = (bundle?.venues && bundle.venues.length > 0)
      ? bundle.venues.map((v: any) => ({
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
      venues = venues.filter((v: any) => v.cityId === cityId);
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
