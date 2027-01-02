import {
  BadRequestException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { BookingService } from './booking.service';

describe('BookingService authoritative pricing', () => {
  it('quotes from the Companion Backend rate rather than a client price', async () => {
    const companionClient = {
      getCompanionById: jest.fn().mockResolvedValue({ hourlyRate: 1200 }),
    };
    const service = new BookingService({} as any, companionClient as any);
    await expect(
      service.getBookingQuote({
        companionId: 'companion-1',
        activityId: 'INT-1',
        durationHours: 2,
      }),
    ).resolves.toMatchObject({
      currency: 'INR',
      baseRate: 1200,
      baseTotal: 2400,
      platformFee: 360,
      taxAmount: 432,
      totalAmount: 3192,
    });
  });

  it('does not fall back to a client-supplied rate when Companion pricing is unavailable', async () => {
    const prisma = {
      customer: { findUnique: jest.fn().mockResolvedValue({ kycStatus: 'verified' }) },
      customerBlock: { findFirst: jest.fn().mockResolvedValue(null) },
      customerBooking: { findFirst: jest.fn(), create: jest.fn() },
    };
    const companionClient = {
      getCompanionById: jest
        .fn()
        .mockRejectedValue(new Error('upstream unavailable')),
    };
    const service = new BookingService(prisma as any, companionClient as any);

    await expect(
      service.createBooking('customer-1', {
        companionId: 'companion-1',
        baseRate: 999999,
        activityId: 'INT-1',
        activityName: 'Coffee Meetup',
        venueName: 'Customer selected venue',
        date: '2026-10-20T00:00:00.000Z',
        time: '03:30 PM',
        timeZone: 'Asia/Kolkata',
        scheduledStart: '2026-10-20T10:00:00.000Z',
        safetyAcknowledged: true,
        durationHours: 1,
      } as any),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(companionClient.getCompanionById).toHaveBeenCalledWith(
      'companion-1',
    );
    expect(prisma.customerBooking.create).not.toHaveBeenCalled();
  });

  it('blocks booking when the companion has no published positive rate', async () => {
    const prisma = {
      customer: { findUnique: jest.fn().mockResolvedValue({ kycStatus: 'verified' }) },
      customerBlock: { findFirst: jest.fn().mockResolvedValue(null) },
      customerBooking: { findFirst: jest.fn(), create: jest.fn() },
    };
    const companionClient = {
      getCompanionById: jest.fn().mockResolvedValue({ hourlyRate: 0 }),
    };
    const service = new BookingService(prisma as any, companionClient as any);

    await expect(
      service.createBooking('customer-1', {
        companionId: 'companion-1',
        baseRate: 500,
        activityId: 'INT-1',
        activityName: 'Coffee Meetup',
        venueName: 'Customer selected venue',
        date: '2026-10-20T00:00:00.000Z',
        time: '03:30 PM',
        timeZone: 'Asia/Kolkata',
        scheduledStart: '2026-10-20T10:00:00.000Z',
        safetyAcknowledged: true,
        durationHours: 1,
      } as any),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.customerBooking.create).not.toHaveBeenCalled();
  });

  it('returns a false dispatch result when Companion Backend does not accept a booking request', async () => {
    const prisma = {
      customer: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ name: 'Test Customer', kycStatus: 'verified' }),
      },
    };
    const companionClient = {
      createBookingRequest: jest
        .fn()
        .mockRejectedValue(new Error('upstream unavailable')),
    };
    const service = new BookingService(prisma as any, companionClient as any);
    const booking = {
      id: 'booking-1',
      companionId: 'companion-1',
      date: new Date('2026-10-20T10:00:00.000Z'),
      durationHours: 1,
      activityName: 'Activity',
      venueName: 'Venue',
      safetyAcknowledged: true,
      baseTotal: 1200,
    };

    await expect(
      (service as any).notifyCompanionBackendOfNewBooking(
        booking,
        'customer-1',
      ),
    ).resolves.toBe(false);
    expect(companionClient.createBookingRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        customerSafetyConsent: true,
        customerVerified: true,
        estimatedEarning: 1200,
      }),
    );
  });

  it('rejects a client request that does not acknowledge safety', async () => {
    const companionClient = { getCompanionById: jest.fn() };
    const service = new BookingService({} as any, companionClient as any);

    await expect(
      service.createBooking('customer-1', {
        companionId: 'companion-1',
        activityId: 'INT-1',
        activityName: 'Coffee Meetup',
        venueName: 'Customer selected venue',
        time: '10:00 AM',
        scheduledStart: '2026-10-20T10:00:00.000Z',
        safetyAcknowledged: false,
        durationHours: 1,
      } as any),
    ).rejects.toThrow('Safety agreement must be acknowledged');
    expect(companionClient.getCompanionById).not.toHaveBeenCalled();
  });

  it('blocks booking when the customer has not completed KYC verification', async () => {
    const prisma = {
      customer: { findUnique: jest.fn().mockResolvedValue({ kycStatus: 'pending' }) },
      customerBlock: { findFirst: jest.fn().mockResolvedValue(null) },
      customerBooking: { findFirst: jest.fn(), create: jest.fn() },
    };
    const companionClient = { getCompanionById: jest.fn() };
    const service = new BookingService(prisma as any, companionClient as any);

    await expect(
      service.createBooking('customer-1', {
        companionId: 'companion-1',
        activityId: 'INT-1',
        activityName: 'Coffee Meetup',
        venueName: 'Customer selected venue',
        date: '2027-01-20T00:00:00.000Z',
        time: '10:00 AM',
        timeZone: 'UTC',
        scheduledStart: '2027-01-20T10:00:00.000Z',
        safetyAcknowledged: true,
        durationHours: 1,
      } as any),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(companionClient.getCompanionById).not.toHaveBeenCalled();
    expect(prisma.customerBooking.create).not.toHaveBeenCalled();
  });

  it('blocks booking when the customer record cannot be verified', async () => {
    const prisma = {
      customer: { findUnique: jest.fn().mockResolvedValue(null) },
      customerBlock: { findFirst: jest.fn().mockResolvedValue(null) },
      customerBooking: { findFirst: jest.fn(), create: jest.fn() },
    };
    const companionClient = { getCompanionById: jest.fn() };
    const service = new BookingService(prisma as any, companionClient as any);

    await expect(
      service.createBooking('customer-1', {
        companionId: 'companion-1',
        activityId: 'INT-1',
        activityName: 'Coffee Meetup',
        venueName: 'Customer selected venue',
        date: '2027-01-20T00:00:00.000Z',
        time: '10:00 AM',
        timeZone: 'UTC',
        scheduledStart: '2027-01-20T10:00:00.000Z',
        safetyAcknowledged: true,
        durationHours: 1,
      } as any),
    ).rejects.toMatchObject({ status: 403 });
    expect(companionClient.getCompanionById).not.toHaveBeenCalled();
    expect(prisma.customerBooking.create).not.toHaveBeenCalled();
  });

  it('rejects inconsistent local date, time, timezone, and scheduled timestamp values', async () => {
    const companionClient = {
      getCompanionById: jest.fn().mockResolvedValue({ hourlyRate: 1200 }),
    };
    const prisma = {
      customer: { findUnique: jest.fn().mockResolvedValue({ kycStatus: 'verified' }) },
      customerBlock: { findFirst: jest.fn().mockResolvedValue(null) },
      customerBooking: { findFirst: jest.fn(), create: jest.fn() },
    };
    const service = new BookingService(prisma as any, companionClient as any);

    await expect(
      service.createBooking('customer-1', {
        companionId: 'companion-1',
        activityId: 'INT-1',
        activityName: 'Coffee Meetup',
        venueName: 'Customer selected venue',
        date: '2026-10-20T00:00:00.000Z',
        time: '11:00 AM',
        timeZone: 'UTC',
        scheduledStart: '2026-10-20T10:00:00.000Z',
        safetyAcknowledged: true,
        durationHours: 1,
      } as any),
    ).rejects.toThrow('does not match the selected local date and time');
    expect(prisma.customerBooking.findFirst).not.toHaveBeenCalled();
  });

  it('rejects booking requests whose scheduled start time is in the past', async () => {
    const companionClient = {
      getCompanionById: jest.fn().mockResolvedValue({ hourlyRate: 1200 }),
    };
    const prisma = {
      customer: { findUnique: jest.fn().mockResolvedValue({ kycStatus: 'verified' }) },
      customerBlock: { findFirst: jest.fn().mockResolvedValue(null) },
      customerBooking: { findFirst: jest.fn(), create: jest.fn() },
    };
    const service = new BookingService(prisma as any, companionClient as any);

    await expect(
      service.createBooking('customer-1', {
        companionId: 'companion-1',
        activityId: 'INT-1',
        activityName: 'Coffee Meetup',
        venueName: 'Customer selected venue',
        date: '2026-10-20T00:00:00.000Z',
        time: '03:30 PM',
        timeZone: 'Asia/Kolkata',
        scheduledStart: '2026-10-20T10:00:00.000Z',
        safetyAcknowledged: true,
        durationHours: 1,
      } as any),
    ).rejects.toThrow('Selected booking time is in the past');
    expect(prisma.customerBooking.create).not.toHaveBeenCalled();
  });

  it('rejects unsupported activity IDs instead of applying the default multiplier', async () => {
    const companionClient = { getCompanionById: jest.fn() };
    const service = new BookingService({} as any, companionClient as any);

    await expect(
      service.getBookingQuote({
        companionId: 'companion-1',
        activityId: 'unknown-activity',
        durationHours: 1,
      }),
    ).rejects.toThrow('A supported activity is required');
    expect(companionClient.getCompanionById).not.toHaveBeenCalled();
  });

  it('cancels a paid booking as pending_retry without creating a fake wallet refund when provider refunds are unavailable', async () => {
    const futureDate = new Date(Date.now() + 72 * 60 * 60 * 1000);
    const tx = {
      customerBooking: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'booking-1',
          customerId: 'customer-1',
          status: 'cancelled',
          paymentStatus: 'completed',
          refundStatus: 'pending_retry',
          refundAmount: 100,
          refundId: null,
          date: futureDate,
          durationHours: 1,
          totalAmount: 100,
          sessions: [],
        }),
      },
      customerSession: { updateMany: jest.fn() },
      customerWallet: { upsert: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      customerTransaction: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'booking-1',
          customerId: 'customer-1',
          status: 'confirmed',
          paymentStatus: 'completed',
          date: futureDate,
          totalAmount: 100,
        }),
        update: jest.fn(),
      },
      $transaction: jest.fn((cb: any) => cb(tx)),
    };
    const service = new BookingService(prisma as any, undefined);

    const res = await service.cancelBooking('customer-1', 'booking-1', {
      reason: 'Changed plans',
    } as any);
    expect(res.status).toBe('cancelled');
    expect(res.paymentStatus).toBe('completed');
    expect(res.cancellationSummary.refundStatus).toBe('pending_retry');
    expect(res.cancellationSummary.refundId).toBeNull();
    expect(res.cancellationSummary.refundRetryable).toBe(true);
    expect(tx.customerWallet.upsert).not.toHaveBeenCalled();
    expect(tx.customerWallet.updateMany).toHaveBeenCalledWith({
      where: { customerId: 'customer-1' },
      data: { pendingRefunds: { increment: 100 } },
    });
  });

  it('returns zero refund on cancellation when the booking has never been paid', async () => {
    const booking = {
      id: 'booking-unpaid', customerId: 'customer-1', status: 'accepted',
      paymentStatus: 'pending', date: new Date(Date.now() + 72 * 60 * 60 * 1000),
      totalAmount: 100, baseRate: 100, durationHours: 1, durationMultiplier: 1,
      baseTotal: 100, platformFee: 0, taxAmount: 0, companionId: 'companion-1',
      activityName: 'Activity', venueName: 'Venue', time: '10:00 AM',
    };
    const prisma = { customerBooking: {
      findFirst: jest.fn().mockResolvedValue(booking),
      update: jest.fn().mockResolvedValue({ ...booking, status: 'cancelled' }),
    } };
    const service = new BookingService(prisma as any, undefined);

    await expect(service.cancelBooking('customer-1', 'booking-unpaid', { reason: 'Changed plans' } as any))
      .resolves.toMatchObject({
        status: 'cancelled',
        cancellationSummary: { refundPercent: 0, refundAmount: 0 },
      });
  });

  it('synchronizes a modified booking schedule and server-recalculated price to Companion', async () => {
    const booking = {
      id: 'booking-1',
      customerId: 'customer-1',
      companionId: 'companion-1',
      activityId: 'INT-1',
      activityName: 'Coffee Meetup',
      status: 'pending',
      paymentStatus: 'pending',
      date: new Date('2026-10-20T10:00:00.000Z'),
      time: '10:00 AM',
      durationHours: 1,
      venueName: 'Old Venue',
      venueArea: 'Area',
      venueCity: 'Pune',
      venueType: 'PUBLIC',
      meetingPoint: null,
      landmark: null,
      specialInstructions: null,
      baseRate: 1200,
      durationMultiplier: 1,
      baseTotal: 1200,
      platformFee: 180,
      taxAmount: 216,
      totalAmount: 1596,
    };
    const prisma = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue(booking),
        update: jest
          .fn()
          .mockImplementation(({ data }) =>
            Promise.resolve({ ...booking, ...data }),
          ),
      },
    };
    const companionClient = {
      getCompanionById: jest.fn().mockResolvedValue({ hourlyRate: 1200 }),
      modifyBookingRequest: jest.fn().mockResolvedValue({ success: true }),
    };
    const service = new BookingService(prisma as any, companionClient as any);
    const scheduledStart = '2026-10-20T12:00:00.000Z';

    const response = await service.modifyBooking('customer-1', 'booking-1', {
      date: '2026-10-20',
      time: '12:00 PM',
      timeZone: 'UTC',
      scheduledStart,
      durationHours: 2,
      venueName: 'New Venue',
    });

    expect(companionClient.modifyBookingRequest).toHaveBeenCalledWith(
      'booking-1',
      expect.objectContaining({
        proposedStart: scheduledStart,
        proposedEnd: '2026-10-20T14:00:00.000Z',
        durationMinutes: 120,
        venueName: 'New Venue',
        estimatedEarning: '2400',
      }),
    );
    expect(prisma.customerBooking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          date: new Date(scheduledStart),
          durationHours: 2,
          baseTotal: 2400,
          totalAmount: 3192,
        }),
      }),
    );
    expect(response.date).toEqual(new Date(scheduledStart));
  });

  it('rolls back the local booking and reports failure when Companion rejects a modification', async () => {
    const original = {
      id: 'booking-1',
      customerId: 'customer-1',
      companionId: 'companion-1',
      activityId: 'INT-1',
      status: 'pending',
      paymentStatus: 'pending',
      date: new Date('2026-10-20T10:00:00.000Z'),
      time: '10:00 AM',
      durationHours: 1,
      venueName: 'Old Venue',
      specialInstructions: null,
      baseRate: 1200,
      durationMultiplier: 1,
      baseTotal: 1200,
      platformFee: 180,
      taxAmount: 216,
      totalAmount: 1596,
    };
    const prisma = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue(original),
        update: jest.fn().mockResolvedValue(original),
      },
    };
    const companionClient = {
      getCompanionById: jest.fn().mockResolvedValue({ hourlyRate: 1200 }),
      modifyBookingRequest: jest
        .fn()
        .mockRejectedValue(
          new ServiceUnavailableException('upstream unavailable'),
        ),
    };
    const service = new BookingService(prisma as any, companionClient as any);

    await expect(
      service.modifyBooking('customer-1', 'booking-1', {
        venueName: 'New Venue',
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.customerBooking.update).toHaveBeenCalledTimes(2);
    expect(prisma.customerBooking.update.mock.calls[1][0].data).toMatchObject({
      venueName: 'Old Venue',
      date: original.date,
      totalAmount: 1596,
    });
  });
});

describe('BookingService accepted session pass synchronization', () => {
  it('persists a Companion-issued pass on an idempotent accepted-status replay', async () => {
    const booking = {
      id: 'booking-1', customerId: 'customer-1', companionId: 'companion-1',
      status: 'accepted', paymentStatus: 'pending', date: new Date('2026-10-20T10:00:00.000Z'),
      time: '10:00 AM', durationHours: 1, totalAmount: 100, baseRate: 100,
      baseTotal: 100, platformFee: 0, taxAmount: 0, activityName: 'Activity',
      venueName: 'Venue', sessions: [],
    };
    const prisma = {
      customerBooking: { findUnique: jest.fn().mockResolvedValue(booking) },
      customerSession: { upsert: jest.fn().mockResolvedValue({}) },
    };
    const companionClient = { syncBookingToAdmin: jest.fn().mockResolvedValue(true) };
    const service = new BookingService(prisma as any, companionClient as any);

    await expect(service.handleInternalStatusUpdate('booking-1', {
      status: 'accepted', sessionPassCode: '9137',
    } as any)).resolves.toMatchObject({ success: true, duplicate: true });
    expect(prisma.customerSession.upsert).toHaveBeenCalledWith({
      where: { bookingId_customerId: { bookingId: 'booking-1', customerId: 'customer-1' } },
      create: {
        bookingId: 'booking-1', customerId: 'customer-1', companionId: 'companion-1',
        status: 'upcoming', passCode: '9137',
      },
      update: { passCode: '9137' },
    });
  });

  it('does not mark a customer booking accepted without the Companion-issued pass', async () => {
    const prisma = {
      customerBooking: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'booking-1', customerId: 'customer-1', companionId: 'companion-1', sessions: [],
        }),
      },
      $transaction: jest.fn(),
    };
    const service = new BookingService(prisma as any);

    await expect(service.handleInternalStatusUpdate('booking-1', { status: 'accepted' } as any))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('BookingService counter-offer coordination', () => {
  const booking = {
    id: 'booking-1',
    customerId: 'customer-1',
    companionId: 'companion-1',
    status: 'counter_proposed',
  };

  it('asks Companion to accept first and applies the issued session pass to Customer state', async () => {
    const prisma = {
      customerBooking: { findFirst: jest.fn().mockResolvedValue(booking) },
    };
    const companionClient = {
      respondToCounterOffer: jest.fn().mockResolvedValue({
        sessionPassCode: '7314',
        sessionId: 'session-1',
      }),
    };
    const service = new BookingService(prisma as any, companionClient as any);
    const applyStatus = jest.spyOn(service, 'handleInternalStatusUpdate')
      .mockResolvedValue({ success: true, booking: { id: 'booking-1', status: 'accepted' } } as any);

    await expect(service.respondToCounterOffer('customer-1', 'booking-1', { action: 'accept' } as any))
      .resolves.toMatchObject({ id: 'booking-1', status: 'accepted' });
    expect(companionClient.respondToCounterOffer).toHaveBeenCalledWith('booking-1', 'accept');
    expect(applyStatus).toHaveBeenCalledWith('booking-1', expect.objectContaining({
      status: 'accepted', sessionPassCode: '7314', sessionId: 'session-1',
    }));
  });

  it('does not change Customer state when Companion cannot confirm the response', async () => {
    const prisma = {
      customerBooking: { findFirst: jest.fn().mockResolvedValue(booking) },
    };
    const companionClient = {
      respondToCounterOffer: jest.fn().mockRejectedValue(new ServiceUnavailableException()),
    };
    const service = new BookingService(prisma as any, companionClient as any);
    const applyStatus = jest.spyOn(service, 'handleInternalStatusUpdate');

    await expect(service.respondToCounterOffer('customer-1', 'booking-1', { action: 'decline' } as any))
      .rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(applyStatus).not.toHaveBeenCalled();
  });
});

describe('BookingService Admin sync payload city resolution', () => {
  it('resolves an active Admin city via companion profile when venueCity is empty and customer city is unmapped', async () => {
    const prisma = {
      customerBooking: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'booking-legacy',
          status: 'completed',
          customerId: 'customer-1',
          companionId: 'companion-1',
          companionName: 'Vhg',
          activityName: 'Gaming',
          venueName: 'Starbucks Reserve - Indiranagar',
          venueCity: '',
          venueArea: '',
          durationHours: 2,
          totalAmount: 1993,
          platformFee: 225,
          baseTotal: 1498,
          paymentStatus: 'pending',
          sessions: [],
        }),
      },
      customer: {
        findUnique: jest.fn().mockResolvedValue({ name: 'Egg UHF', phone: '+918435892398', city: 'Gun' }),
      },
      customerSession: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const companionClient = {
      getMasterDataBundle: jest.fn().mockResolvedValue({
        cities: [{ id: 'city-mum', cityCode: 'MUM', name: { en: 'Mumbai' }, active: true }],
        venues: [],
        areas: [],
      }),
      getCompanionById: jest.fn().mockResolvedValue({ id: 'companion-1', city: 'Mumbai' }),
      syncBookingToAdmin: jest.fn().mockResolvedValue({ success: true }),
    };

    const service = new BookingService(prisma as any, companionClient as any);
    jest.spyOn(service as any, 'buildBookingResponse').mockReturnValue({ id: 'booking-legacy' });

    await service.handleInternalStatusUpdate('booking-legacy', { status: 'completed' } as any);

    expect(companionClient.syncBookingToAdmin).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: 'booking-legacy',
        cityId: 'city-mum',
        cityName: 'Mumbai',
      }),
    );
  });
});

describe('BookingService quote drift and slot recheck', () => {
  it('throws 409 PRICE_CHANGED when companion rate changes between quote and submit', async () => {
    const prisma = {
      customer: { findUnique: jest.fn().mockResolvedValue({ kycStatus: 'verified' }) },
      customerBlock: { findFirst: jest.fn().mockResolvedValue(null) },
      customerBooking: { create: jest.fn() },
    };
    const companionClient = {
      invalidateCompanionDetailCache: jest.fn(),
      getCompanionById: jest.fn().mockResolvedValue({ hourlyRate: 900 }),
    };
    const service = new BookingService(prisma as any, companionClient as any);

    await expect(
      service.createBooking('customer-1', {
        companionId: 'companion-1',
        activityId: 'INT-1',
        activityName: 'Coffee Meetup',
        venueName: 'Third Wave Coffee',
        date: '2027-01-20T00:00:00.000Z',
        time: '10:00 AM',
        timeZone: 'UTC',
        scheduledStart: '2027-01-20T10:00:00.000Z',
        durationHours: 1,
        safetyAcknowledged: true,
        quotedHourlyRate: 600,
        quotedTotalAmount: 798,
      } as any),
    ).rejects.toMatchObject({
      status: 409,
    });
    expect(companionClient.invalidateCompanionDetailCache).toHaveBeenCalledWith('companion-1');
    expect(prisma.customerBooking.create).not.toHaveBeenCalled();
  });

  it('supports quoting companion category slugs directly without 400 fallback failure', async () => {
    const companionClient = {
      getCompanionById: jest.fn().mockResolvedValue({ hourlyRate: 600 }),
    };
    const service = new BookingService({} as any, companionClient as any);
    await expect(
      service.getBookingQuote({
        companionId: 'companion-qa',
        activityId: 'bookstore',
        durationHours: 1,
      }),
    ).resolves.toMatchObject({
      currency: 'INR',
      baseRate: 600,
      baseTotal: 600,
    });
  });

  it('supports quoting human-readable activity titles like Bookstores & Co-Study', async () => {
    const companionClient = {
      getCompanionById: jest.fn().mockResolvedValue({ hourlyRate: 900 }),
    };
    const service = new BookingService({} as any, companionClient as any);
    await expect(
      service.getBookingQuote({
        companionId: 'companion-qa',
        activityId: 'Bookstores & Co-Study',
        durationHours: 2,
      }),
    ).resolves.toMatchObject({
      currency: 'INR',
      baseRate: 900,
      baseTotal: 1800,
      platformFee: 270,
      taxAmount: 324,
      totalAmount: 2394,
    });
  });

  it('rejects customer double-booking another companion within the 30-minute total gap window', async () => {
    const existingStart = new Date(Date.now() + 48 * 60 * 60_000);
    existingStart.setUTCHours(9, 0, 0, 0); // 14:30 IST
    const overlappingStart = new Date(existingStart.getTime() + 75 * 60_000); // 10:15 UTC = 15:45 IST (15m gap after 1h session)
    const ymd = overlappingStart.toISOString().slice(0, 10);
    const prisma = {
      customer: { findUnique: jest.fn().mockResolvedValue({ kycStatus: 'verified' }) },
      customerBlock: { findFirst: jest.fn().mockResolvedValue(null) },
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockImplementation(async ({ where }: any) => {
          if (where?.customerId === 'customer-1') {
            return [{ id: 'other-bkg', date: existingStart, durationHours: 1 }];
          }
          return [];
        }),
        create: jest.fn(),
      },
    };
    const companionClient = {
      getCompanionById: jest.fn().mockResolvedValue({ hourlyRate: 700, isOnline: true, isBookable: true }),
      getCompanionAvailability: jest.fn().mockResolvedValue({ days: [] }),
    };
    const service = new BookingService(prisma as any, companionClient as any);

    await expect(
      service.createBooking('customer-1', {
        companionId: 'companion-2',
        activityId: 'INT-1',
        activityName: 'Coffee Meetup',
        venueName: 'Third Wave Coffee',
        date: `${ymd}T00:00:00.000Z`,
        time: '03:45 PM',
        timeZone: 'Asia/Kolkata',
        scheduledStart: overlappingStart.toISOString(),
        durationHours: 1,
        safetyAcknowledged: true,
      } as any),
    ).rejects.toMatchObject({
      status: 409,
    });
    expect(prisma.customerBooking.create).not.toHaveBeenCalled();
  });
});
