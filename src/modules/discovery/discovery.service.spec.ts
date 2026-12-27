import { DiscoveryService } from './discovery.service';
import { BookingService } from '../booking/booking.service';
import { SystemController } from '../system/system.controller';

describe('DiscoveryService activity booking contract', () => {
  it('offers the configured activities without publishing placeholder hourly prices', () => {
    const discovery = new DiscoveryService({} as never, {} as never);
    const configured = new SystemController().getMasterData().activityCategories;
    const activities = discovery.getActivities();

    expect(activities.length).toBeGreaterThan(0);
    expect(activities.map(({ id }: { id: string }) => id)).toEqual(configured.map(({ id }: { id: string }) => id));
    expect(new Set(activities.map(({ id }: { id: string }) => id)).size).toBe(activities.length);
    for (const activity of activities) {
      expect(activity.defaultTitle).toBeTruthy();
      expect(activity).not.toHaveProperty('price');
    }
  });

  it('can quote every offered activity using the configured multiplier and Companion rate', async () => {
    const companionClient = {
      getCompanionById: jest.fn().mockResolvedValue({ hourlyRate: 1200 }),
    };
    const discovery = new DiscoveryService({} as never, companionClient as never);
    const booking = new BookingService({} as never, companionClient as never);
    const configured = new SystemController().getMasterData().activityCategories;

    for (const activity of discovery.getActivities()) {
      const category = configured.find(({ id }) => id === activity.id)!;
      await expect(booking.getBookingQuote({
        companionId: 'companion-1',
        activityId: activity.id,
        durationHours: 2,
      })).resolves.toMatchObject({
        currency: 'INR',
        baseRate: 1200 * category.multiplier,
        baseTotal: 2400 * category.multiplier,
      });
    }
    expect(companionClient.getCompanionById).toHaveBeenCalledTimes(configured.length);
  });
});

describe('DiscoveryService campaign audience', () => {
  it('uses only the authenticated customer profile city for city eligibility', async () => {
    const prisma = {
      customer: { findUnique: jest.fn().mockResolvedValue({ city: 'Pune' }) },
    };
    const companionClient = {
      getCampaigns: jest
        .fn()
        .mockResolvedValue({ success: true, campaigns: [] }),
    };
    const service = new DiscoveryService(
      prisma as never,
      companionClient as never,
    );

    await service.getCampaigns('customer-1');
    expect(prisma.customer.findUnique).toHaveBeenCalledWith({
      where: { id: 'customer-1' },
      select: { city: true },
    });
    expect(companionClient.getCampaigns).toHaveBeenCalledWith('Pune');
  });

  it('does not accept or infer a city for guests or missing customer profiles', async () => {
    const prisma = {
      customer: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const companionClient = {
      getCampaigns: jest
        .fn()
        .mockResolvedValue({ success: true, campaigns: [] }),
    };
    const service = new DiscoveryService(
      prisma as never,
      companionClient as never,
    );

    await service.getCampaigns();
    expect(prisma.customer.findUnique).not.toHaveBeenCalled();
    expect(companionClient.getCampaigns).toHaveBeenCalledWith(undefined);

    await service.getCampaigns('customer-without-profile-city');
    expect(companionClient.getCampaigns).toHaveBeenLastCalledWith(undefined);
  });
});

describe('DiscoveryService companion detail & availability', () => {
  it('bypasses cache on explicit refresh and never fabricates zero-review averages', async () => {
    const prisma = {
      customerBlock: { findFirst: jest.fn().mockResolvedValue(null) },
      customerReview: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const companionClient = {
      invalidateCompanionDetailCache: jest.fn(),
      getCompanionById: jest.fn().mockResolvedValue({
        id: 'comp-shyam',
        hourlyRate: 799,
        reviews: { average: 5, count: 0, categories: { punctuality: 5 }, items: [] },
      }),
    };
    const service = new DiscoveryService(prisma as never, companionClient as never);
    const detail = await service.getCompanionDetail('comp-shyam', 'cust-1', true);

    expect(companionClient.invalidateCompanionDetailCache).toHaveBeenCalledWith('comp-shyam');
    expect(detail.reviews.average).toBe(0);
    expect(detail.reviews.categories).toBeNull();
  });

  it('marks companion slots as unavailable when customer bookings already occupy the slot', async () => {
    const future = new Date(Date.now() + 2 * 24 * 60 * 60_000);
    const ymd = future.toISOString().slice(0, 10);
    const slot10 = `${ymd}T04:30:00.000Z`;
    const slot11 = `${ymd}T05:30:00.000Z`;
    const slot12 = `${ymd}T06:30:00.000Z`;
    const prisma = {
      customerBlock: { findFirst: jest.fn().mockResolvedValue(null) },
      customerBooking: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'cb-1',
            date: new Date(slot10), // 10:00 AM IST
            durationHours: 1,
          },
        ]),
      },
    };
    const companionClient = {
      getCompanionAvailability: jest.fn().mockResolvedValue({
        companionId: 'comp-shyam',
        timeZone: 'Asia/Kolkata',
        days: [
          {
            date: ymd,
            dayName: 'Future',
            status: 'available',
            slots: [
              { time: '10:00 AM', isoStart: slot10, available: true },
              { time: '11:00 AM', isoStart: slot11, available: true },
              { time: '12:00 PM', isoStart: slot12, available: true },
            ],
          },
        ],
      }),
    };
    const service = new DiscoveryService(prisma as never, companionClient as never);
    const avail = await service.getCompanionAvailability('comp-shyam', 'cust-1', {
      startDate: ymd,
      days: 1,
      durationHours: 1,
    });

    expect(avail.days[0].slots[0]).toMatchObject({ time: '10:00 AM', available: false, reason: 'Already booked' });
    // 30-min TOTAL buffer gap after 10:00–11:00 blocks 11:00 AM and keeps 12:00 PM open.
    expect(avail.days[0].slots[1]).toMatchObject({ time: '11:00 AM', available: false, reason: 'Already booked' });
    expect(avail.days[0].slots[2]).toMatchObject({ time: '12:00 PM', available: true });
  });

  it('keeps offline companions in scheduled mode and omits live GPS filters', async () => {
    const companionClient = {
      getCompanions: jest.fn().mockResolvedValue({
        companions: [
          { id: 'c-offline', isOnline: false, isBookable: false, acceptsScheduled: true },
          { id: 'c-vac', isOnline: false, isBookable: false, acceptsScheduled: false },
        ],
        total: 2,
      }),
    };
    const service = new DiscoveryService({} as never, companionClient as never);
    const res = await service.getCompanions({
      bookingMode: 'scheduled',
      lat: 23.25,
      lng: 77.41,
      maxDistance: 5,
      isOnline: true,
    });

    expect(companionClient.getCompanions).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingMode: 'scheduled',
        lat: undefined,
        lng: undefined,
        maxDistance: undefined,
        isOnline: undefined,
      }),
    );
    expect(res.companions.map((c: any) => c.id)).toEqual(['c-offline']);
  });

  it('defaults book_now radius to 5 km when coordinates are provided', async () => {
    const companionClient = {
      getCompanions: jest.fn().mockResolvedValue({
        companions: [
          { id: 'c-on', isOnline: true, isBookable: true },
          { id: 'c-off', isOnline: false, isBookable: false },
        ],
        total: 2,
      }),
    };
    const service = new DiscoveryService({} as never, companionClient as never);
    const res = await service.getCompanions({
      bookingMode: 'book_now',
      lat: 23.25,
      lng: 77.41,
    });

    expect(companionClient.getCompanions).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingMode: 'book_now',
        maxDistance: 5,
        lat: 23.25,
        lng: 77.41,
      }),
    );
    expect(res.companions.map((c: any) => c.id)).toEqual(['c-on']);
  });
});
