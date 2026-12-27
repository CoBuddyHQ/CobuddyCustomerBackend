import { computePaymentDueAt, DEFAULT_BOOKING_POLICY } from './booking-policy.util';
import { WalletService } from '../wallet/wallet.service';
import { PaymentService } from '../payment/payment.service';

describe('P1 #06: Authoritative paymentDueAt hold, travel cap, and late-capture reconciliation', () => {
  afterEach(() => jest.restoreAllMocks());

  it('caps paymentDueAt so the 30-min travel buffer is always preserved', () => {
    const acceptedAt = new Date('2026-12-27T10:00:00.000Z');
    const startsIn35m = new Date(acceptedAt.getTime() + 35 * 60_000);
    const { holdMinutes, paymentDueAt } = computePaymentDueAt(
      acceptedAt,
      startsIn35m,
      DEFAULT_BOOKING_POLICY,
      'book_now',
    );
    expect(holdMinutes).toBe(10);
    expect(paymentDueAt.toISOString()).toBe('2026-12-27T10:05:00.000Z'); // 35 - 30 = 5m left before travel
  });

  it('rejects credit checkout on a 60-minute-old accepted booking', async () => {
    const tx: any = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk-60m',
          customerId: 'cust-1',
          status: 'accepted',
          paymentStatus: 'pending',
          creditPaidAmount: 0,
          acceptedAt: new Date(Date.now() - 60 * 60_000),
          date: new Date(Date.now() + 26 * 60 * 60_000),
          totalAmount: 100,
        }),
      },
    };
    const prisma: any = { $transaction: jest.fn().mockImplementation((fn: any) => fn(tx)) };
    const wallet = new WalletService(prisma);
    await expect(wallet.payBookingWithCredits('cust-1', 'bk-60m')).rejects.toThrow(/payment hold/i);
  });

  it('routes a late payment.captured on an expired booking into [REFUND REQUIRED] reconciliation', async () => {
    const createdTxs: any[] = [];
    const tx: any = {
      customerRazorpayOrder: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customerBooking: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }), // expired booking is non-payable!
        findUnique: jest.fn().mockResolvedValue({ id: 'bk-exp', status: 'expired', paymentStatus: 'pending' }),
      },
      customerTransaction: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(async ({ data }: any) => {
          createdTxs.push(data);
          return data;
        }),
      },
    };
    const prisma: any = {
      customerRazorpayOrder: {
        findFirst: jest.fn().mockResolvedValue({
          orderId: 'order_late',
          bookingId: 'bk-exp',
          customerId: 'cust-1',
          amount: 100,
          currency: 'INR',
          status: 'created',
          isTestMode: true,
          description: 'Booking: Coffee',
        }),
      },
      $transaction: jest.fn().mockImplementation((fn: any) => fn(tx)),
    };
    const payment = new PaymentService(prisma);
    const res = await (payment as any).settleCapturedPayment(
      tx,
      {
        orderId: 'order_late',
        bookingId: 'bk-exp',
        customerId: 'cust-1',
        amount: 100,
        currency: 'INR',
        status: 'created',
        isTestMode: true,
        description: 'Booking: Coffee',
      },
      'pay_late_1',
      'upi',
    );
    expect(res).toBeDefined();
    expect(createdTxs).toHaveLength(1);
    expect(createdTxs[0].description).toContain('[REFUND REQUIRED]');
  });
});
