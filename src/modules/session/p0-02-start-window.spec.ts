import { BadRequestException } from '@nestjs/common';
import { SessionService } from './session.service';

describe('P0 #02: Customer check-in authoritative 30-min start window & payment gate', () => {
  const BASE_NOW = new Date('2026-12-27T12:00:00.000Z').getTime();

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(BASE_NOW);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function makeService(booking: any) {
    const existing = {
      id: 'csess-1',
      bookingId: booking.id,
      customerId: booking.customerId,
      companionId: booking.companionId,
      status: 'upcoming',
      passCode: '7359',
      createdAt: new Date(BASE_NOW),
      booking,
    };
    const updateSession = jest.fn().mockImplementation(async ({ data }: any) => ({
      ...existing,
      ...data,
      booking,
    }));
    const prisma: any = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue(booking),
        update: jest.fn().mockResolvedValue({ ...booking, status: 'confirmed' }),
      },
      customerSession: {
        findFirst: jest.fn().mockResolvedValue(existing),
        findUnique: jest.fn().mockResolvedValue(existing),
        upsert: updateSession,
        update: updateSession,
      },
      $transaction: jest.fn().mockImplementation(async (fn: any) => fn(prisma)),
    };
    return { service: new SessionService(prisma), prisma };
  }

  it('rejects check-in 31 minutes before scheduledStart', async () => {
    const { service, prisma } = makeService({
      id: 'bk-31m',
      customerId: 'cust-1',
      companionId: 'comp-1',
      status: 'confirmed',
      paymentStatus: 'completed',
      date: new Date(BASE_NOW + 31 * 60_000),
      durationHours: 1,
    });
    await expect(service.checkIn('cust-1', 'bk-31m')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.customerSession.upsert).not.toHaveBeenCalled();
  });

  it('allows check-in at exactly 30 minutes before scheduledStart', async () => {
    const { service } = makeService({
      id: 'bk-30m',
      customerId: 'cust-1',
      companionId: 'comp-1',
      status: 'confirmed',
      paymentStatus: 'completed',
      date: new Date(BASE_NOW + 30 * 60_000),
      durationHours: 1,
    });
    const res = await service.checkIn('cust-1', 'bk-30m');
    expect(res.status).toBe('checked_in');
  });

  it('rejects check-in 24 hours before scheduledStart', async () => {
    const { service } = makeService({
      id: 'bk-24h',
      customerId: 'cust-1',
      companionId: 'comp-1',
      status: 'confirmed',
      paymentStatus: 'completed',
      date: new Date(BASE_NOW + 24 * 60 * 60_000),
      durationHours: 1,
    });
    await expect(service.checkIn('cust-1', 'bk-24h')).rejects.toThrow(/30 minutes/i);
  });

  it('rejects check-in on unpaid booking even inside the 30-min window', async () => {
    const { service } = makeService({
      id: 'bk-unpaid',
      customerId: 'cust-1',
      companionId: 'comp-1',
      status: 'accepted',
      paymentStatus: 'pending',
      date: new Date(BASE_NOW + 15 * 60_000),
      durationHours: 1,
    });
    await expect(service.checkIn('cust-1', 'bk-unpaid')).rejects.toThrow(/payment/i);
  });
});
