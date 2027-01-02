import { BookingService } from './booking.service';
import {
  generateShortBookingRef,
  isValidPublicBookingRef,
  resolvePublicBookingRef,
} from '../../common/utils/booking-ref.util';
import { runBookingRefBackfill } from '../../scripts/backfill-booking-refs';

describe('Short unique bookingRef generation, sanitization & backfill', () => {
  it('generates CB-XXXXXXXX without raw or truncated UUID fallbacks', () => {
    const code = generateShortBookingRef();
    expect(code).toMatch(/^CB-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/);
    expect(isValidPublicBookingRef(code)).toBe(true);
    expect(resolvePublicBookingRef(code)).toBe(code);

    const rawUuid = '550e8400-e29b-41d4-a716-446655440000';
    expect(isValidPublicBookingRef(rawUuid)).toBe(false);
    expect(resolvePublicBookingRef(rawUuid)).toBeNull();
    expect(resolvePublicBookingRef(undefined)).toBeNull();
    expect(resolvePublicBookingRef('BK-REF-100')).toBe('BK-REF-100');
  });

  it('retries booking creation on bookingRef P2002 collision while preserving internal UUID id', async () => {
    const createdRefs: string[] = [];
    let attempt = 0;

    const prismaMock: any = {
      customer: {
        findUnique: jest.fn().mockResolvedValue({
          name: 'Test Customer',
          city: 'Mumbai',
          kycStatus: 'verified',
        }),
      },
      customerBlock: { findFirst: jest.fn().mockResolvedValue(null) },
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      $transaction: jest.fn(async (cb: any) => {
        attempt += 1;
        return cb({
          customerBooking: {
            create: jest.fn(async ({ data }: any) => {
              createdRefs.push(data.bookingRef);
              if (attempt === 1) {
                const err: any = new Error('Unique constraint failed on the fields: (`bookingRef`)');
                err.code = 'P2002';
                err.meta = { target: ['bookingRef'] };
                throw err;
              }
              return {
                id: '550e8400-e29b-41d4-a716-446655440099',
                ...data,
                createdAt: new Date(),
                updatedAt: new Date(),
              };
            }),
          },
          customerNotification: { create: jest.fn().mockResolvedValue({ id: 'n-1' }) },
        });
      }),
    };

    const companionClientMock: any = {
      getCompanionById: jest.fn().mockResolvedValue({
        id: 'comp-1',
        hourlyRate: 800,
        categories: ['cafe_conversation'],
      }),
      calculateBookingPrice: jest.fn().mockResolvedValue({
        hourlyRate: 800,
        durationMultiplier: 1,
        baseTotal: 800,
        platformFee: 80,
        taxAmount: 144,
        totalAmount: 1024,
      }),
      getCompanionAvailability: jest.fn().mockResolvedValue({ days: [] }),
      createBookingRequest: jest.fn().mockResolvedValue({ success: true }),
      clearDiscoveryCache: jest.fn(),
      syncBookingToAdmin: jest.fn().mockResolvedValue({ success: true }),
    };

    const service = new BookingService(prismaMock, companionClientMock);
    const futureDate = new Date(Date.now() + 48 * 3600 * 1000);
    const yyyy = futureDate.getUTCFullYear();
    const mm = String(futureDate.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(futureDate.getUTCDate()).padStart(2, '0');
    // 14:00 IST = 08:30 UTC
    const startIso = new Date(Date.UTC(yyyy, futureDate.getUTCMonth(), futureDate.getUTCDate(), 8, 30, 0)).toISOString();
    companionClientMock.getCompanionAvailability.mockResolvedValue({
      days: [{ date: `${yyyy}-${mm}-${dd}`, status: 'available', slots: [{ slotId: 'comp-1:slot', time: '02:00 PM', isoStart: startIso, available: true }] }],
    });

    const result = await service.createBooking('cust-1', {
      companionId: 'comp-1',
      companionName: 'QA Buddy',
      activityId: 'INT-1',
      activityName: 'Coffee Meetup',
      date: `${yyyy}-${mm}-${dd}`,
      time: '14:00',
      timeZone: 'Asia/Kolkata',
      scheduledStart: startIso,
      durationHours: 1,
      venueName: 'Third Wave Coffee',
      safetyAcknowledged: true,
    } as any);

    expect(createdRefs).toHaveLength(2);
    expect(result.id).toBe('550e8400-e29b-41d4-a716-446655440099');
    expect(result.bookingRef).toBe(createdRefs[1]);
    expect(result.bookingRef).toMatch(/^CB-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/);
    expect(companionClientMock.createBookingRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: '550e8400-e29b-41d4-a716-446655440099',
        bookingRef: createdRefs[1],
      }),
    );
  });

  it('backfills legacy UUID bookingRefs idempotently without modifying existing short refs', async () => {
    const updatedRows: Array<{ id: string; bookingRef: string }> = [];
    let collideOnce = true;

    const prismaMock: any = {
      customerBooking: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([
            { id: 'b-old', bookingRef: '550e8400-e29b-41d4-a716-446655440001' },
            { id: 'b-keep', bookingRef: 'CB-7H4K9M2P' },
          ])
          .mockResolvedValueOnce([]),
        update: jest.fn(async ({ where, data }: any) => {
          if (collideOnce) {
            collideOnce = false;
            const err: any = new Error('P2002');
            err.code = 'P2002';
            err.meta = { target: ['bookingRef'] };
            throw err;
          }
          updatedRows.push({ id: where.id, bookingRef: data.bookingRef });
          return { id: where.id, bookingRef: data.bookingRef };
        }),
      },
    };

    const summary = await runBookingRefBackfill(prismaMock, 50);
    expect(summary).toEqual({ scanned: 2, updated: 1, skipped: 1 });
    expect(updatedRows).toHaveLength(1);
    expect(updatedRows[0].id).toBe('b-old');
    expect(updatedRows[0].bookingRef).toMatch(/^CB-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/);
  });
});
