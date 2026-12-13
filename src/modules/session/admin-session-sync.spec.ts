import { PrismaService } from '../../prisma/prisma.service';
import { BookingService } from '../booking/booking.service';
import { SessionService } from './session.service';

describe('Customer Backend Admin Session Sync & Identity Contracts', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('syncs check-in to Admin with customerSessionId, actualStartTime, and CUSTOMER actor', async () => {
    const startedAt = new Date('2026-12-12T12:15:00.000Z');
    const existingSession = {
      id: 'cust-sess-1',
      bookingId: 'booking-1',
      customerId: 'customer-1',
      companionId: 'companion-1',
      status: 'upcoming',
      passCode: '123456',
    };
    const updatedSession = {
      ...existingSession,
      status: 'checked_in',
      checkInTime: startedAt,
      booking: {
        id: 'booking-1',
        bookingRef: 'BK-CUST-1',
        customerId: 'customer-1',
        companionId: 'companion-1',
        companionName: 'Riya',
        city: 'Mumbai',
        date: new Date('2026-12-12T12:00:00.000Z'),
        durationHours: 2,
      },
    };

    const tx = {
      customerSession: {
        findUnique: jest.fn().mockResolvedValue(existingSession),
        update: jest.fn().mockResolvedValue(updatedSession),
      },
      customerBooking: {
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const prisma: any = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue(updatedSession.booking),
      },
      $transaction: jest.fn((cb: (t: typeof tx) => unknown) => cb(tx)),
    };
    const companionClient: any = {
      syncBookingToAdmin: jest.fn().mockResolvedValue({ synced: true }),
    };
    const bookingService: any = {
      buildAdminBookingSyncPayload: jest.fn().mockResolvedValue({
        bookingId: 'booking-1',
        bookingRef: 'BK-CUST-1',
        status: 'active',
        customerId: 'customer-1',
        customerName: 'Aarav',
        companionId: 'companion-1',
        companionName: 'Riya',
        cityName: 'Mumbai',
        sessionId: 'cust-sess-1',
        customerSessionId: 'cust-sess-1',
        actualStartTime: startedAt.toISOString(),
        actorType: 'CUSTOMER',
        actorId: 'customer-1',
      }),
    };

    const service = new SessionService(
      prisma as unknown as PrismaService,
      companionClient,
      bookingService,
    );

    await service.checkIn('customer-1', 'booking-1');
    await new Promise((r) => setTimeout(r, 10));

    expect(bookingService.buildAdminBookingSyncPayload).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'booking-1',
        sessions: expect.arrayContaining([
          expect.objectContaining({ id: 'cust-sess-1', status: 'checked_in' }),
        ]),
      }),
      'in_progress',
      expect.objectContaining({
        customerSessionId: 'cust-sess-1',
        actorType: 'CUSTOMER',
        actorId: 'customer-1',
      }),
    );
    expect(companionClient.syncBookingToAdmin).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: 'booking-1',
        status: 'active',
        actorType: 'CUSTOMER',
      }),
    );
  });

  it('syncs Customer endSession with full authoritative booking snapshot and CUSTOMER endedBy attribution', async () => {
    const checkInTime = new Date('2026-12-12T12:00:00.000Z');
    const session = {
      id: 'cust-sess-2',
      bookingId: 'booking-2',
      customerId: 'customer-2',
      companionId: 'companion-2',
      status: 'active',
      checkInTime,
      booking: {
        id: 'booking-2',
        bookingRef: 'BK-CUST-2',
        customerId: 'customer-2',
        companionId: 'companion-2',
        companionName: 'Ananya',
        city: 'Delhi',
        durationHours: 1,
      },
    };

    const tx = {
      customerSession: {
        update: jest.fn().mockImplementation(async ({ data }: any) => ({ ...session, ...data })),
      },
      customerBooking: { update: jest.fn().mockResolvedValue({}) },
      customerNotification: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma: any = {
      customerSession: { findFirst: jest.fn().mockResolvedValue(session) },
      $transaction: jest.fn((cb: (t: typeof tx) => unknown) => cb(tx)),
    };
    const companionClient: any = {
      completeSession: jest.fn().mockResolvedValue({
        success: true,
        session: { id: 'comp-sess-2', status: 'completed', checkOutTime: '2026-12-12T12:45:00.000Z' },
      }),
      syncBookingToAdmin: jest.fn().mockResolvedValue({ synced: true }),
    };
    const bookingService: any = {
      buildAdminBookingSyncPayload: jest.fn().mockImplementation(async (_b: any, status: string, extra: any) => ({
        bookingId: 'booking-2',
        bookingRef: 'BK-CUST-2',
        status,
        customerId: 'customer-2',
        customerName: 'Vikram',
        companionId: 'companion-2',
        companionName: 'Ananya',
        ...extra,
      })),
    };

    const service = new SessionService(
      prisma as unknown as PrismaService,
      companionClient,
      bookingService,
    );

    await service.endSession('customer-2', 'cust-sess-2');
    await new Promise((r) => setTimeout(r, 10));

    expect(companionClient.syncBookingToAdmin).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: 'booking-2',
        bookingRef: 'BK-CUST-2',
        customerId: 'customer-2',
        companionId: 'companion-2',
        companionSessionId: 'comp-sess-2',
        customerSessionId: 'cust-sess-2',
        status: 'completed',
        endedByActorType: 'CUSTOMER',
        endedByActorId: 'customer-2',
      }),
    );
  });

  it('resolves customer identity by ID without exposing private contact info', async () => {
    const prisma: any = {
      customer: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({ id: 'cust-1', name: 'Aarav Mehta', accountStatus: 'active' })
          .mockResolvedValueOnce({ id: 'cust-2', name: 'Old Name', accountStatus: 'deleted' })
          .mockResolvedValueOnce(null),
      },
    };
    const service = new BookingService(prisma);

    const active = await service.getCustomerIdentity('cust-1');
    expect(active).toEqual({
      id: 'cust-1',
      name: 'Aarav Mehta',
      accountType: 'CUSTOMER',
      found: true,
      deleted: false,
    });
    expect((active as any).phone).toBeUndefined();

    const deleted = await service.getCustomerIdentity('cust-2');
    expect(deleted.deleted).toBe(true);

    const missing = await service.getCustomerIdentity('cust-404');
    expect(missing).toEqual({
      id: 'cust-404',
      name: null,
      accountType: 'CUSTOMER',
      found: false,
      deleted: false,
    });
  });
});
