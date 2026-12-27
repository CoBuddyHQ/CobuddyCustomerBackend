import { BookingService } from './booking.service';

describe('payment countdown serverTime clock-skew contract', () => {
  it('returns serverTime ISO string and accurate paymentHoldExpired on accepted unpaid booking', async () => {
    const now = Date.now();
    const dueAt = new Date(now + 3 * 60_000);
    const prisma: any = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk-clock-1',
          bookingRef: 'KB-CLK1',
          customerId: 'cust-1',
          companionId: 'comp-1',
          companionName: 'Ananya',
          activityName: 'Coffee',
          venueName: 'Cafe',
          status: 'accepted',
          paymentStatus: 'pending',
          bookingMode: 'book_now',
          acceptedAt: new Date(now - 7 * 60_000),
          paymentDueAt: dueAt,
          date: new Date(now + 60 * 60_000),
          durationHours: 1,
          hourlyRate: 999,
          baseTotal: 999,
          platformFee: 150,
          taxAmount: 180,
          totalAmount: 1329,
          sessions: [],
        }),
      },
    };
    const service = new BookingService(prisma);
    const res: any = await service.getBooking('cust-1', 'bk-clock-1');

    expect(typeof res.serverTime).toBe('string');
    expect(Number.isFinite(Date.parse(res.serverTime))).toBe(true);
    expect(res.paymentDueAt).toBe(dueAt.toISOString());
    expect(res.paymentHoldExpired).toBe(false);
    expect(Math.abs(Date.parse(res.serverTime) - now)).toBeLessThan(5000);
  });
});
