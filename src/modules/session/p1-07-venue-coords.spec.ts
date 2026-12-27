import { BookingService } from '../booking/booking.service';
import { SessionService } from './session.service';

describe('P1 #07: Bhopal venue lat/lng enrichment and missing-coordinate fallback (Customer BE)', () => {
  const BHOPAL_VENUE = {
    id: 'venue-bhopal-dbmall',
    name: 'DB City Mall, MP Nagar',
    lat: 23.2332,
    lng: 77.4343,
  };

  it('populates Bhopal venue.lat/venue.lng from master bundle in BookingService and SessionService', async () => {
    const companionClient = {
      getCachedMasterBundle: jest.fn().mockReturnValue({ venues: [BHOPAL_VENUE] }),
      getMasterDataBundle: jest.fn().mockResolvedValue({ venues: [BHOPAL_VENUE] }),
    };
    const now = new Date();
    const bookingRow = {
      id: 'bk-bhopal',
      bookingRef: 'CB-BPL1',
      customerId: 'cust-1',
      companionId: 'comp-1',
      companionName: 'Ananya',
      venueId: BHOPAL_VENUE.id,
      venueName: BHOPAL_VENUE.name,
      venueCity: 'Bhopal',
      date: now,
      durationHours: 1,
      status: 'confirmed',
      paymentStatus: 'completed',
      totalAmount: 999,
      sessions: [],
    };
    const prisma: any = {
      customerBooking: { findFirst: jest.fn().mockResolvedValue(bookingRow) },
      customerSession: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'sess-bhopal',
          bookingId: 'bk-bhopal',
          customerId: 'cust-1',
          companionId: 'comp-1',
          status: 'active',
          checkInTime: now,
          createdAt: now,
          totalMinutes: 60,
          booking: bookingRow,
        }),
      },
    };
    const bookingRes: any = await new BookingService(prisma, companionClient as any).getBooking('cust-1', 'bk-bhopal');
    expect(bookingRes.venue).toMatchObject({ lat: 23.2332, lng: 77.4343, latitude: 23.2332, longitude: 77.4343 });

    const sessionRes: any = await new SessionService(prisma, companionClient as any).getSessionById('cust-1', 'sess-bhopal');
    expect(sessionRes.venue).toMatchObject({ lat: 23.2332, lng: 77.4343, latitude: 23.2332, longitude: 77.4343 });
  });

  it('omits lat/lng cleanly when venue coordinates are missing (never invents Delhi default)', async () => {
    const companionClient = {
      getCachedMasterBundle: jest.fn().mockReturnValue({ venues: [] }),
      getMasterDataBundle: jest.fn().mockResolvedValue({ venues: [] }),
    };
    const now = new Date();
    const prisma: any = {
      customerSession: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'sess-nopin',
          bookingId: 'bk-nopin',
          customerId: 'cust-1',
          companionId: 'comp-1',
          status: 'active',
          checkInTime: now,
          createdAt: now,
          totalMinutes: 60,
          booking: {
            id: 'bk-nopin',
            venueId: 'unknown-venue',
            venueName: 'Unknown Cafe',
            venueCity: 'Bhopal',
            durationHours: 1,
          },
        }),
      },
    };
    const res: any = await new SessionService(prisma, companionClient as any).getSessionById('cust-1', 'sess-nopin');
    expect(res.venue.lat).toBeUndefined();
    expect(res.venue.lng).toBeUndefined();
    expect(res.venue.name).toBe('Unknown Cafe');
  });
});
