import { ConflictException } from '@nestjs/common';
import { BookingService } from './booking.service';
import { DiscoveryService } from '../discovery/discovery.service';
import { CompanionClientService } from '../companion-client/companion-client.service';

describe('P0 Customer BE audit regressions (P0-01, P0-05, P0-06, P0-07, P0-08)', () => {
  it('P0-01: DiscoveryService blocks unrestricted global Book Now without coordinates', async () => {
    const companionClient = { getCompanions: jest.fn() };
    const service = new DiscoveryService({} as any, companionClient as any);
    const res = await service.getCompanions({ bookingMode: 'book_now' });
    expect(res).toMatchObject({ companions: [], total: 0, reasonCode: 'GPS_REQUIRED' });
    expect(companionClient.getCompanions).not.toHaveBeenCalled();
  });

  it('P0-05: customer-specific block filtering never mutates shared discovery cache', async () => {
    const sharedPayload = {
      companions: [
        { id: 'c1', isOnline: true, isBookable: true },
        { id: 'c2', isOnline: true, isBookable: true },
      ],
      total: 2,
    };
    const prisma = {
      customerBlock: {
        findMany: jest.fn().mockImplementation(({ where }: any) =>
          where.blockerId === 'cust-A' ? [{ blockedId: 'c1' }] : [],
        ),
      },
    };
    const companionClient = {
      getCompanions: jest.fn().mockResolvedValue(sharedPayload),
    };
    const service = new DiscoveryService(prisma as any, companionClient as any);

    const resA = await service.getCompanions({ bookingMode: 'book_now', lat: 23.25, lng: 77.41 }, 'cust-A');
    const resB = await service.getCompanions({ bookingMode: 'book_now', lat: 23.25, lng: 77.41 }, 'cust-B');

    expect(resA.companions.map((c: any) => c.id)).toEqual(['c2']);
    expect(resB.companions.map((c: any) => c.id)).toEqual(['c1', 'c2']);
    expect(sharedPayload.companions).toHaveLength(2);

    // CompanionClientService cache also clones returned objects
    const client = new CompanionClientService();
    (client as any).companionsCache.set('k', { data: { companions: [{ id: 'c1' }], total: 1 }, expiresAt: Date.now() + 60_000 });
    const clone1 = (client as any).cloneCached((client as any).companionsCache.get('k').data);
    clone1.companions.pop();
    expect((client as any).companionsCache.get('k').data.companions).toHaveLength(1);
  });

  it('P0-06 & P0-07: accepts valid IST slot from foreign device TZ and rejects empty availability', async () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date('2027-01-05T09:30:00.000Z')); // 15:00 IST
      const basePrisma = () => ({
        customer: { findUnique: jest.fn().mockResolvedValue({ kycStatus: 'verified', name: 'A B', city: 'Bhopal' }) },
        customerBlock: { findFirst: jest.fn().mockResolvedValue(null) },
        customerBooking: {
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest.fn().mockResolvedValue([]),
          count: jest.fn().mockResolvedValue(0),
          create: jest.fn(),
        },
        customerNotification: { create: jest.fn().mockResolvedValue({}) },
        $transaction: jest.fn().mockImplementation(async (fn: any) => fn({
          customerBooking: {
            create: jest.fn().mockImplementation(async ({ data }: any) => ({
              id: 'bk-new-1',
              paymentStatus: 'unpaid',
              createdAt: new Date(),
              ...data,
            })),
          },
        })),
      });

      // Empty availability slots -> MUST reject with ConflictException!
      const prismaEmpty = basePrisma();
      const emptyClient = {
        invalidateCompanionDetailCache: jest.fn(),
        getCompanionById: jest.fn().mockResolvedValue({ id: 'comp-1', hourlyRate: 800, isOnline: true, isBookNowAvailable: true }),
        getMasterDataBundle: jest.fn().mockResolvedValue({ venues: [] }),
        getCompanionAvailability: jest.fn().mockResolvedValue({
          days: [{ date: '2027-01-05', status: 'available', slots: [] }],
        }),
      };
      const svcEmpty = new BookingService(prismaEmpty as any, emptyClient as any);
      await expect(
        svcEmpty.createBooking('cust-1', {
          companionId: 'comp-1',
          activityId: 'INT-1',
          activityName: 'Cafe',
          venueName: 'Cafe One',
          date: '2027-01-05',
          time: '04:00 PM',
          timeZone: 'America/New_York', // Foreign device timezone!
          scheduledStart: '2027-01-05T10:30:00.000Z', // 4:00 PM IST
          bookingMode: 'book_now',
          safetyAcknowledged: true,
          durationHours: 1,
        } as any),
      ).rejects.toBeInstanceOf(ConflictException);

      // P0-07 + P0-08: Valid IST slot from America/New_York device succeeds,
      // AND failed Companion delivery must NOT send "Booking Request Sent" notification or FCM!
      const prismaFail = basePrisma();
      const fcm = { sendToCustomer: jest.fn().mockResolvedValue(undefined) };
      const failClient = {
        invalidateCompanionDetailCache: jest.fn(),
        clearDiscoveryCache: jest.fn(),
        getCompanionById: jest.fn().mockResolvedValue({ id: 'comp-1', hourlyRate: 800, isOnline: true, isBookNowAvailable: true }),
        getMasterDataBundle: jest.fn().mockResolvedValue({ venues: [] }),
        getCompanionAvailability: jest.fn().mockResolvedValue({
          days: [{
            date: '2027-01-05',
            status: 'available',
            slots: [{ slotId: 'comp-1:2027-01-05:960:60', time: '04:00 PM', isoStart: '2027-01-05T10:30:00.000Z', available: true }],
          }],
        }),
        createBookingRequest: jest.fn().mockRejectedValue(new Error('Companion BE 503')),
        syncBookingToAdmin: jest.fn().mockResolvedValue(undefined),
      };
      const svcFail = new BookingService(prismaFail as any, failClient as any, undefined, fcm as any);
      const resFail = await svcFail.createBooking('cust-1', {
        companionId: 'comp-1',
        activityId: 'INT-1',
        activityName: 'Cafe',
        venueName: 'Cafe One',
        date: '2027-01-05',
        time: '04:00 PM',
        timeZone: 'America/New_York',
        scheduledStart: '2027-01-05T10:30:00.000Z',
        slotId: 'comp-1:2027-01-05:960:60',
        bookingMode: 'book_now',
        safetyAcknowledged: true,
        durationHours: 1,
      } as any);

      expect(resFail.deliveryStatus).toBe('delivery_failed');
      expect(resFail.companionRequestStatus).toBe('unavailable');
      expect(resFail.retryAvailable).toBe(true);
      expect(fcm.sendToCustomer).not.toHaveBeenCalled();
      expect(prismaFail.customerNotification.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ title: 'Request Delivery Pending' }),
        }),
      );
    } finally {
      jest.useRealTimers();
    }
  });
});
