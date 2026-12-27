import { ConflictException } from '@nestjs/common';
import { BookingService } from './booking.service';
import { PaymentService } from '../payment/payment.service';
import { WalletService } from '../wallet/wallet.service';
import { ChatService } from '../chat/chat.service';
import { bookingPaymentWindow } from './booking-policy.util';

describe('45-bug audit regressions (Customer BE)', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  it('P0 #01: handleInternalStatusUpdate transitions accepted unpaid booking to expired and cancels session', async () => {
    const tx: any = {
      customerBooking: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      customerSession: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      customerSessionExtension: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      customerNotification: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma: any = {
      customerBooking: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({
            id: 'bk-exp-1',
            customerId: 'cust-1',
            companionId: 'comp-1',
            companionName: 'Ananya',
            status: 'accepted',
            paymentStatus: 'pending',
            date: new Date(Date.now() + 2 * 3600_000),
            durationHours: 1,
            totalAmount: 999,
            sessions: [],
          })
          .mockResolvedValueOnce({
            id: 'bk-exp-1',
            customerId: 'cust-1',
            companionId: 'comp-1',
            companionName: 'Ananya',
            status: 'expired',
            paymentStatus: 'pending',
            date: new Date(Date.now() + 2 * 3600_000),
            durationHours: 1,
            totalAmount: 999,
            sessions: [],
          }),
      },
      $transaction: jest.fn((cb) => cb(tx)),
    };
    const chatService: any = { updateBookingConversationStatus: jest.fn().mockResolvedValue({}) };
    const service = new BookingService(prisma, undefined, chatService);

    const res = await service.handleInternalStatusUpdate('bk-exp-1', {
      status: 'expired',
      reason: 'Payment hold expired',
    });

    expect(res.success).toBe(true);
    expect(tx.customerBooking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'bk-exp-1',
          status: { in: ['pending', 'counter_proposed', 'accepted'] },
          paymentStatus: 'pending',
        },
        data: expect.objectContaining({ status: 'expired' }),
      }),
    );
    expect(tx.customerSession.updateMany).toHaveBeenCalled();
    expect(chatService.updateBookingConversationStatus).toHaveBeenCalledWith('bk-exp-1', 'closed');
  });

  it('P0 #01: handleInternalStatusUpdate ignores expired status when booking is already paid/confirmed', async () => {
    const prisma: any = {
      customerBooking: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'bk-paid-1',
          customerId: 'cust-1',
          companionId: 'comp-1',
          status: 'confirmed',
          paymentStatus: 'completed',
          date: new Date(),
          durationHours: 1,
          totalAmount: 999,
          sessions: [],
        }),
      },
      $transaction: jest.fn(),
    };
    const service = new BookingService(prisma);
    const res = await service.handleInternalStatusUpdate('bk-paid-1', { status: 'expired' });
    expect((res as any).ignored).toBe(true);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('P0 #02: settleCapturedPayment flags post-expiry capture for refund instead of confirming booking', async () => {
    const order: any = {
      orderId: 'order_exp_1',
      bookingId: 'bk-overdue',
      customerId: 'cust-1',
      amount: 999,
      currency: 'INR',
      status: 'created',
      isTestMode: true,
      description: 'Booking payment',
    };
    const tx: any = {
      customerRazorpayOrder: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn(),
      },
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          acceptedAt: new Date(Date.now() - 25 * 60_000),
          bookingMode: 'book_now',
          paymentDueAt: new Date(Date.now() - 5 * 60_000),
          date: new Date(Date.now() + 2 * 3600_000),
        }),
        updateMany: jest.fn(),
      },
      customerTransaction: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({}),
      },
    };
    const service = new PaymentService({} as any);
    await (service as any).settleCapturedPayment(tx, order, 'pay_late_exp', 'upi');

    expect(tx.customerBooking.updateMany).not.toHaveBeenCalled();
    expect(tx.customerTransaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'pending',
          description: expect.stringContaining('Delayed capture after payment hold expired'),
        }),
      }),
    );
  });

  it('P1 #07: reconcilePendingRefunds does not decrement pendingRefunds when updateMany claims 0 rows', async () => {
    process.env.RAZORPAY_KEY_ID = 'rzp_test_dummy';
    process.env.RAZORPAY_KEY_SECRET = 'dummy_secret';
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'rfnd_race_1', status: 'processed', amount: 30000 }),
    } as any);

    const tx: any = {
      customerTransaction: {
        findFirst: jest.fn().mockResolvedValue({ id: 'tx-1', customerId: 'cust-1', amount: 300 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        count: jest.fn().mockResolvedValue(0),
      },
      customerWallet: { updateMany: jest.fn() },
      customerBooking: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const prisma: any = {
      customerBooking: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'bk-race',
            customerId: 'cust-1',
            status: 'cancelled',
            refundAmount: 300,
            refundMethod: 'original_payment',
            refundStatus: 'pending_retry',
            refundId: 'rfnd_race_1',
          },
        ]),
      },
      customerTransaction: {
        findFirst: jest.fn().mockResolvedValue({ id: 'tx-1', amount: 300 }),
        count: jest.fn().mockResolvedValue(0),
      },
      $transaction: jest.fn((cb) => cb(tx)),
    };
    const service = new PaymentService(prisma);
    await service.reconcilePendingRefunds();

    expect(tx.customerWallet.updateMany).not.toHaveBeenCalled();
  });

  it('P1 #08: cancelBooking issues separate per-order refunds across booking + extension orders', async () => {
    process.env.RAZORPAY_KEY_ID = 'rzp_test_dummy';
    process.env.RAZORPAY_KEY_SECRET = 'dummy_secret';
    jest.spyOn(global, 'fetch').mockImplementation(async (url: any, opts: any) => {
      if (!opts?.method || opts.method === 'GET') {
        return { ok: true, json: async () => ({ items: [] }) } as any;
      }
      const body = JSON.parse(opts.body);
      const isExt = String(url).includes('pay_ext_2');
      return {
        ok: true,
        json: async () => ({
          id: isExt ? 'rfnd_ext_2' : 'rfnd_prim_1',
          payment_id: isExt ? 'pay_ext_2' : 'pay_prim_1',
          amount: body.amount,
          currency: 'INR',
          status: 'processed',
        }),
      } as any;
    });

    const createdTxs: any[] = [];
    const tx: any = {
      customerBooking: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'bk-multi',
          status: 'cancelled',
          date: new Date(Date.now() + 48 * 3600_000),
          durationHours: 1,
          totalAmount: 1000,
        }),
      },
      customerSession: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      customerRazorpayOrder: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      customerWallet: { updateMany: jest.fn() },
      customerTransaction: {
        create: jest.fn().mockImplementation(async ({ data }) => {
          createdTxs.push(data);
          return data;
        }),
      },
    };
    const prisma: any = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk-multi',
          customerId: 'cust-1',
          companionId: 'comp-1',
          status: 'confirmed',
          paymentStatus: 'completed',
          paymentMode: 'test',
          date: new Date(Date.now() + 48 * 3600_000),
          totalAmount: 1000,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customerRazorpayOrder: {
        findMany: jest.fn().mockResolvedValue([
          { orderId: 'order_prim_1', paymentId: 'pay_prim_1', amount: 1000, status: 'paid', isTestMode: true },
          { orderId: 'order_ext_2', paymentId: 'pay_ext_2', amount: 500, status: 'paid', isTestMode: true },
        ]),
      },
      $transaction: jest.fn((cb) => cb(tx)),
    };
    const service = new BookingService(prisma);
    await service.cancelBooking('cust-1', 'bk-multi', {
      reason: 'Change of plans',
      refundMethod: 'original_payment',
    });

    expect(createdTxs).toHaveLength(2);
    expect(createdTxs.map((t) => t.amount)).toEqual([1000, 500]);
    expect(createdTxs.map((t) => t.referenceId)).toEqual(['rfnd_prim_1', 'rfnd_ext_2']);
  });

  it('P1 #09: payBookingWithCredits blocks when an in-flight Razorpay order exists', async () => {
    const tx: any = {
      $executeRaw: jest.fn(),
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk-rzp-flight',
          customerId: 'cust-1',
          status: 'accepted',
          paymentStatus: 'pending',
          totalAmount: 500,
          acceptedAt: new Date(),
          date: new Date(Date.now() + 4 * 3600_000),
        }),
      },
      customerRazorpayOrder: {
        findMany: jest.fn().mockResolvedValue([
          { orderId: 'order_inflight', status: 'created', description: 'Booking payment' },
        ]),
      },
    };
    const prisma: any = { $transaction: jest.fn((cb) => cb(tx)) };
    const service = new WalletService(prisma);

    await expect(service.payBookingWithCredits('cust-1', 'bk-rzp-flight', 'test')).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('P1 #10: handleInternalStatusUpdate replay backfills null paymentDueAt on accepted booking', async () => {
    const dueIso = new Date(Date.now() + 15 * 60_000).toISOString();
    const accIso = new Date().toISOString();
    const prisma: any = {
      customerBooking: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'bk-replay',
          customerId: 'cust-1',
          companionId: 'comp-1',
          status: 'accepted',
          paymentStatus: 'pending',
          acceptedAt: null,
          paymentDueAt: null,
          date: new Date(Date.now() + 3 * 3600_000),
          durationHours: 1,
          totalAmount: 999,
          sessions: [],
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customerSession: { upsert: jest.fn().mockResolvedValue({}) },
    };
    const service = new BookingService(prisma);
    await service.handleInternalStatusUpdate('bk-replay', {
      status: 'accepted',
      acceptedAt: accIso,
      paymentDueAt: dueIso,
      sessionPassCode: '1234',
    });

    expect(prisma.customerBooking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'bk-replay', status: 'accepted', paymentDueAt: null },
        data: expect.objectContaining({
          acceptedAt: new Date(accIso),
          paymentDueAt: new Date(dueIso),
        }),
      }),
    );
  });

  it('P2 #26 & #28: chat relay treats HTTP 200 success:false as failure and bookingPaymentWindow accepts policy override', async () => {
    process.env.INTERNAL_SERVICE_SECRET = 'secret-for-test';
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ success: false, reason: 'Session not found' }),
    } as any);
    const chatService = new ChatService({} as any, { isUserOnline: () => false } as any);
    await expect(
      (chatService as any).relayToCompanionBackend({ id: 'c1', bookingId: 'b1' }, { id: 'm1' }),
    ).rejects.toThrow(/Session not found/);

    const accepted = new Date('2026-12-27T10:00:00.000Z');
    const start = new Date('2026-12-29T10:00:00.000Z');
    const win = bookingPaymentWindow({ bookingMode: 'scheduled' }, accepted, start, {
      timezone: 'Asia/Kolkata',
      advanceWindowDays: 7,
      bookNowMaxHoursAway: 2,
      bookNowAcceptMinutes: 15,
      sameDayAcceptMinutes: 120,
      advanceAcceptMinutes: 720,
      bookNowPayHoldMinutes: 10,
      sameDayPayHoldMinutes: 12,
      advancePayHoldMinutes: 45,
      travelPrepMinutes: 30,
      betweenSessionGapMinutes: 30,
      minAcceptWindowMinutes: 5,
      durationOptionsHours: [1, 2, 3],
    });
    expect(win.holdMinutes).toBe(45);
  });
});
