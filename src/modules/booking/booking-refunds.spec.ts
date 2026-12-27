import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { BookingService } from './booking.service';
import {
  lookupAndSafelyIssueRazorpayRefund,
  REFUND_POLICY_V1_LIVE_VERSION,
  REFUND_POLICY_V2_SANDBOX_VERSION,
} from '../payment/refund-policy.util';

describe('BookingService refund quote & cancellation refund methods', () => {
  const origEnv = { ...process.env };
  const future72h = new Date(Date.now() + 72 * 60 * 60 * 1000);
  const future30h = new Date(Date.now() + 30 * 60 * 60 * 1000);
  const future14h = new Date(Date.now() + 14 * 60 * 60 * 1000);
  const future3h = new Date(Date.now() + 3 * 60 * 60 * 1000);
  const future30m = new Date(Date.now() + 30 * 60 * 1000);

  beforeEach(() => {
    process.env = { ...origEnv, NODE_ENV: 'test' };
    delete process.env.ALLOW_LIVE_CREDIT_REFUNDS;
    delete process.env.ALLOW_REFUND_POLICY_V2_LIVE;
    delete process.env.ALLOW_SIMULATED_PAYMENTS;
    delete process.env.ALLOW_SIMULATED_REFUNDS;
    process.env.RAZORPAY_KEY_ID = 'rzp_test_dummy';
    process.env.RAZORPAY_KEY_SECRET = 'dummy_secret';
  });

  afterAll(() => {
    process.env = origEnv;
  });

  it('applies proposed v2.0-sandbox tiers to Test Mode bookings (14h on ₹3,192 -> ₹2,394 refund + ₹798 fee) while keeping live v1.0 unchanged', async () => {
    const prismaTest14h = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk_14h',
          customerId: 'cust_1',
          status: 'confirmed',
          paymentStatus: 'completed',
          paymentMode: 'test',
          date: future14h,
          totalAmount: 9999, // Mutable field must be ignored when captured order exists!
          creditPaidAmount: 0,
          creditPaidBucket: null,
          refundStatus: null,
        }),
      },
      customerRazorpayOrder: {
        findMany: jest.fn().mockResolvedValue([
          { orderId: 'order_1', paymentId: 'pay_1', amount: 3192, currency: 'INR', isTestMode: true, createdAt: new Date(1000) },
        ]),
      },
    };
    const q14 = await new BookingService(prismaTest14h as any).getRefundQuote('cust_1', 'bk_14h');
    expect(q14.policyVersion).toBe(REFUND_POLICY_V2_SANDBOX_VERSION);
    expect(q14.isSandboxPolicy).toBe(true);
    expect(q14.defaultRefundMethod).toBe('original_payment');
    expect(q14.totalAmount).toBe(3192);
    expect(q14.paidAmountPaise).toBe(319200);
    expect(q14.refundPercent).toBe(75);
    expect(q14.refundableAmount).toBe(2394);
    expect(q14.cancellationFee).toBe(798);
    expect(q14.quoteExpiresAt).toBeTruthy();
    expect(q14.availableMethods[1].requiresConsent).toBe(true);
    expect(q14.availableMethods[1].isTestMode).toBe(true);

    // 3h -> 50%, 30m -> 25%, 30h -> 100% under v2.0-sandbox
    const service2 = new BookingService({
      customerBooking: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({ id: 'bk_3h', customerId: 'cust_1', status: 'confirmed', paymentStatus: 'completed', paymentMode: 'test', date: future3h, totalAmount: 1000 })
          .mockResolvedValueOnce({ id: 'bk_30m', customerId: 'cust_1', status: 'confirmed', paymentStatus: 'completed', paymentMode: 'test', date: future30m, totalAmount: 1000 })
          .mockResolvedValueOnce({ id: 'bk_30h', customerId: 'cust_1', status: 'confirmed', paymentStatus: 'completed', paymentMode: 'test', date: future30h, totalAmount: 1000 }),
      },
    } as any);
    expect((await service2.getRefundQuote('cust_1', 'bk_3h')).refundPercent).toBe(50);
    expect((await service2.getRefundQuote('cust_1', 'bk_30m')).refundPercent).toBe(25);
    expect((await service2.getRefundQuote('cust_1', 'bk_30h')).refundPercent).toBe(100);

    // Duplicate capture refunds extra 100% in integer paise on top of primary tier refund
    const dupService = new BookingService({
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({ id: 'bk_dup', customerId: 'cust_1', status: 'confirmed', paymentStatus: 'completed', paymentMode: 'test', date: future3h, totalAmount: 1596 }),
      },
      customerRazorpayOrder: {
        findMany: jest.fn().mockResolvedValue([
          { orderId: 'o1', paymentId: 'p1', amount: 1596, currency: 'INR', isTestMode: true, createdAt: new Date(1000) },
          { orderId: 'o2', paymentId: 'p2', amount: 1596, currency: 'INR', isTestMode: true, createdAt: new Date(2000) },
        ]),
      },
    } as any);
    const qDup = await dupService.getRefundQuote('cust_1', 'bk_dup');
    expect(qDup.duplicateCaptureAmount).toBe(1596);
    expect(qDup.refundableAmount).toBe(798 + 1596);
    expect(qDup.cancellationFee).toBe(798);

    // Live production booking stays on v1.0-legacy-live until explicitly approved (30h -> 50%, 14h -> 0%)
    process.env.NODE_ENV = 'production';
    process.env.RAZORPAY_KEY_ID = 'rzp_live_dummy';
    const liveService = new BookingService({
      customerBooking: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({ id: 'bk_l1', customerId: 'cust_1', status: 'confirmed', paymentStatus: 'completed', paymentMode: 'live', date: future30h, totalAmount: 1000 })
          .mockResolvedValueOnce({ id: 'bk_l2', customerId: 'cust_1', status: 'confirmed', paymentStatus: 'completed', paymentMode: 'live', date: future14h, totalAmount: 1000 }),
      },
    } as any);
    const ql30 = await liveService.getRefundQuote('cust_1', 'bk_l1');
    const ql14 = await liveService.getRefundQuote('cust_1', 'bk_l2');
    expect(ql30.policyVersion).toBe(REFUND_POLICY_V1_LIVE_VERSION);
    expect(ql30.refundPercent).toBe(50);
    expect(ql14.refundPercent).toBe(0);
  });

  it('rejects expired or policy-mismatched cancellation quote before cancelling', async () => {
    const prisma = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk_exp',
          customerId: 'cust_1',
          status: 'confirmed',
          paymentStatus: 'completed',
          paymentMode: 'test',
          date: future14h,
          totalAmount: 3192,
        }),
      },
      $transaction: jest.fn(),
    };
    const service = new BookingService(prisma as any);
    await expect(
      service.cancelBooking('cust_1', 'bk_exp', {
        reason: 'Plans changed',
        expectedQuoteExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      service.cancelBooking('cust_1', 'bk_exp', {
        reason: 'Plans changed',
        expectedPolicyVersion: 'v1.0-legacy-live',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('disables live credit refund option in production without compliance flag', async () => {
    process.env.NODE_ENV = 'production';
    const prisma = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk_1',
          customerId: 'cust_1',
          status: 'confirmed',
          paymentStatus: 'completed',
          paymentMode: 'live',
          date: future72h,
          totalAmount: 1000,
          creditPaidAmount: 0,
          creditPaidBucket: null,
          refundStatus: null,
        }),
      },
    };
    const service = new BookingService(prisma as any);
    const quote = await service.getRefundQuote('cust_1', 'bk_1');
    expect(quote.creditRefundMode).toBe('disabled');
    expect(quote.availableMethods[1].enabled).toBe(false);
  });

  it('rejects cobuddy_credits refund without explicit customer consent', async () => {
    const prisma = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk_1',
          customerId: 'cust_1',
          status: 'confirmed',
          paymentStatus: 'completed',
          paymentMode: 'test',
          date: future72h,
          totalAmount: 1000,
          creditPaidAmount: 0,
          creditPaidBucket: null,
          refundStatus: null,
        }),
      },
      $transaction: jest.fn(),
    };
    const service = new BookingService(prisma as any);
    await expect(
      service.cancelBooking('cust_1', 'bk_1', {
        reason: 'Changed plan',
        refundMethod: 'cobuddy_credits',
        refundCreditConsent: false,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects duplicate refund if refundStatus is already processing or completed', async () => {
    const prisma = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk_1',
          customerId: 'cust_1',
          status: 'confirmed',
          paymentStatus: 'completed',
          date: future72h,
          totalAmount: 1000,
          refundStatus: 'processing',
        }),
      },
      $transaction: jest.fn(),
    };
    const service = new BookingService(prisma as any);
    await expect(
      service.cancelBooking('cust_1', 'bk_1', { reason: 'Retry' }),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refunds a credit-paid booking back to the exact same promoCredits bucket', async () => {
    const booking = {
      id: 'bk_promo',
      customerId: 'cust_1',
      status: 'confirmed',
      paymentStatus: 'completed',
      paymentMode: 'live',
      date: future72h,
      totalAmount: 400,
      creditPaidAmount: 400,
      creditPaidBucket: 'promo',
      refundStatus: null,
      sessions: [],
    };
    const tx = {
      customerBooking: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ ...booking, status: 'cancelled', paymentStatus: 'refunded', refundStatus: 'completed' }),
      },
      customerSession: { updateMany: jest.fn() },
      customerWallet: { upsert: jest.fn().mockResolvedValue({}) },
      customerTransaction: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      customerBooking: { findFirst: jest.fn().mockResolvedValue(booking) },
      $transaction: jest.fn((cb) => cb(tx)),
    };
    const service = new BookingService(prisma as any);

    const res = await service.cancelBooking('cust_1', 'bk_promo', {
      reason: 'Cancelled',
      refundMethod: 'original_payment', // Must still return to promoCredits bucket!
    });
    expect(res.cancellationSummary.refundMethod).toBe('cobuddy_credits');
    expect(res.cancellationSummary.creditBucket).toBe('promo');
    expect(tx.customerWallet.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: { balance: { increment: 400 }, promoCredits: { increment: 400 } },
      }),
    );
  });

  it('isolates demo credit refund in testCredits and never increments paidCredits', async () => {
    const booking = {
      id: 'bk_demo',
      customerId: 'cust_1',
      status: 'confirmed',
      paymentStatus: 'completed',
      paymentMode: 'test',
      date: future72h,
      totalAmount: 600,
      creditPaidAmount: 0,
      creditPaidBucket: null,
      refundStatus: null,
      sessions: [],
    };
    const tx = {
      customerBooking: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ ...booking, status: 'cancelled', paymentStatus: 'refunded', refundStatus: 'completed' }),
      },
      customerSession: { updateMany: jest.fn() },
      customerWallet: { upsert: jest.fn().mockResolvedValue({}) },
      customerTransaction: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      customerBooking: { findFirst: jest.fn().mockResolvedValue(booking) },
      $transaction: jest.fn((cb) => cb(tx)),
    };
    const service = new BookingService(prisma as any);
    const res = await service.cancelBooking('cust_1', 'bk_demo', {
      reason: 'Testing',
      refundMethod: 'cobuddy_credits',
      refundCreditConsent: true,
    });
    expect(res.cancellationSummary.creditBucket).toBe('test');
    expect(res.cancellationSummary.isTestMode).toBe(true);
    expect(tx.customerWallet.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: { balance: { increment: 600 }, testCredits: { increment: 600 } },
      }),
    );
  });

  it('blocks cobuddy_credits refund in production without compliance flag', async () => {
    process.env.NODE_ENV = 'production';
    const prisma = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk_prod',
          customerId: 'cust_1',
          status: 'confirmed',
          paymentStatus: 'completed',
          paymentMode: 'live',
          date: future72h,
          totalAmount: 600,
          creditPaidAmount: 0,
          creditPaidBucket: null,
          refundStatus: null,
        }),
      },
      $transaction: jest.fn(),
    };
    const service = new BookingService(prisma as any);
    await expect(
      service.cancelBooking('cust_1', 'bk_prod', {
        reason: 'Prod cancel',
        refundMethod: 'cobuddy_credits',
        refundCreditConsent: true,
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('calls Razorpay lookup-first then refund API for original_payment and keeps processing until webhook when pending', async () => {
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ items: [] }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ id: 'rfnd_rzp_1', status: 'pending', amount: 80000, payment_id: 'pay_rzp_1', currency: 'INR' }),
      } as Response);

    const booking = {
      id: 'bk_rzp',
      customerId: 'cust_1',
      status: 'confirmed',
      paymentStatus: 'completed',
      paymentMode: 'test',
      date: future72h,
      totalAmount: 800,
      creditPaidAmount: 0,
      creditPaidBucket: null,
      refundStatus: null,
      sessions: [],
    };
    const tx = {
      customerBooking: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ ...booking, status: 'cancelled', refundStatus: 'processing', refundId: 'rfnd_rzp_1' }),
      },
      customerSession: { updateMany: jest.fn() },
      customerWallet: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      customerTransaction: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      customerBooking: { findFirst: jest.fn().mockResolvedValue(booking) },
      customerRazorpayOrder: {
        findMany: jest.fn().mockResolvedValue([{ paymentId: 'pay_rzp_1', amount: 800, isTestMode: true, createdAt: new Date(1000) }]),
      },
      $transaction: jest.fn((cb) => cb(tx)),
    };
    const service = new BookingService(prisma as any);

    try {
      const res = await service.cancelBooking('cust_1', 'bk_rzp', {
        reason: 'Change of plans',
        refundMethod: 'original_payment',
      });
      expect(fetchSpy).toHaveBeenNthCalledWith(
        1,
        'https://api.razorpay.com/v1/payments/pay_rzp_1/refunds',
        expect.anything(),
      );
      expect(fetchSpy).toHaveBeenNthCalledWith(
        2,
        'https://api.razorpay.com/v1/payments/pay_rzp_1/refund',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'X-Razorpay-Idempotency': expect.stringMatching(/^idem_ref_/) }),
        }),
      );
      expect(res.cancellationSummary.refundStatus).toBe('processing');
      expect(tx.customerWallet.updateMany).toHaveBeenCalledWith({
        where: { customerId: 'cust_1' },
        data: { pendingRefunds: { increment: 800 } },
      });
      expect(tx.customerTransaction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          referenceId: 'rfnd_rzp_1',
          status: 'pending',
          creditBucket: null,
        }),
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('records cancellation as pending_retry when provider refund API fails instead of leaving booking active', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 500,
    } as Response);
    const tx = {
      customerBooking: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'bk_fail',
          customerId: 'cust_1',
          status: 'cancelled',
          paymentStatus: 'completed',
          refundStatus: 'pending_retry',
          refundAmount: 800,
          refundId: null,
          date: future72h,
          durationHours: 1,
          sessions: [],
        }),
      },
      customerSession: { updateMany: jest.fn() },
      customerWallet: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      customerTransaction: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk_fail',
          customerId: 'cust_1',
          status: 'confirmed',
          paymentStatus: 'completed',
          paymentMode: 'test',
          date: future72h,
          totalAmount: 800,
          creditPaidAmount: 0,
          creditPaidBucket: null,
          refundStatus: null,
        }),
      },
      customerRazorpayOrder: { findFirst: jest.fn().mockResolvedValue({ paymentId: 'pay_rzp_fail' }) },
      $transaction: jest.fn((cb) => cb(tx)),
    };
    const service = new BookingService(prisma as any);
    try {
      const res = await service.cancelBooking('cust_1', 'bk_fail', { refundMethod: 'original_payment' });
      expect(res.status).toBe('cancelled');
      expect(res.cancellationSummary.refundStatus).toBe('pending_retry');
      expect(res.cancellationSummary.refundRetryable).toBe(true);
      expect(res.cancellationSummary.refundId).toBeNull();
      expect(tx.customerWallet.updateMany).toHaveBeenCalledWith({
        where: { customerId: 'cust_1' },
        data: { pendingRefunds: { increment: 800 } },
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('retries a pending_retry refund using lookup-first and never double-POSTs when lookup fails or finds an existing refund', async () => {
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ items: [] }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ id: 'rfnd_retry_1', status: 'pending', amount: 60000, payment_id: 'pay_rzp_retry', currency: 'INR' }),
      } as Response);
    const tx = {
      customerBooking: { update: jest.fn().mockResolvedValue({}) },
      customerTransaction: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      customerWallet: { updateMany: jest.fn() },
    };
    const prisma = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk_retry',
          customerId: 'cust_1',
          status: 'cancelled',
          paymentStatus: 'completed',
          paymentMode: 'test',
          refundStatus: 'pending_retry',
          refundAmount: 600,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customerRazorpayOrder: {
        findMany: jest.fn().mockResolvedValue([{ paymentId: 'pay_rzp_retry', amount: 600, isTestMode: true, createdAt: new Date(1000) }]),
      },
      $transaction: jest.fn((cb) => cb(tx)),
    };
    const service = new BookingService(prisma as any);
    try {
      const res = await service.retryRefund('cust_1', 'bk_retry');
      expect(res.success).toBe(true);
      expect(res.refundId).toBe('rfnd_retry_1');
      expect(res.refundStatus).toBe('processing');
      expect(prisma.customerBooking.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ refundStatus: { in: ['pending_retry', 'failed'] } }),
          data: { refundStatus: 'processing' },
        }),
      );

      // Lookup failure / timeout must NOT trigger POST refund
      fetchSpy.mockReset();
      fetchSpy.mockRejectedValueOnce(new Error('network timeout'));
      const deferred = await lookupAndSafelyIssueRazorpayRefund({
        bookingId: 'bk_unknown',
        customerId: 'cust_1',
        paymentId: 'pay_unknown',
        amountPaise: 50000,
        bookingIsTestMode: true,
        policyVersion: REFUND_POLICY_V2_SANDBOX_VERSION,
        reason: 'timeout test',
        keyId: 'rzp_test_dummy',
        keySecret: 'dummy',
      });
      expect(deferred.state).toBe('deferred_unknown');
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Mode mismatch (test booking vs rzp_live_ key) must be blocked with zero network calls
      fetchSpy.mockReset();
      const mismatched = await lookupAndSafelyIssueRazorpayRefund({
        bookingId: 'bk_mismatch',
        customerId: 'cust_1',
        paymentId: 'pay_test_1',
        amountPaise: 50000,
        bookingIsTestMode: true,
        policyVersion: REFUND_POLICY_V2_SANDBOX_VERSION,
        reason: 'mode mismatch',
        keyId: 'rzp_live_blocked',
        keySecret: 'dummy',
      });
      expect(mismatched.state).toBe('mode_mismatch');
      expect(fetchSpy).not.toHaveBeenCalled();

      // Existing matching refund recovered without calling POST
      fetchSpy.mockReset();
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            items: [
              { id: 'rfnd_existing_9', payment_id: 'pay_ex_9', amount: 50000, currency: 'INR', status: 'processed', receipt: 'ref_bk_ex_9' },
            ],
          }),
      } as Response);
      const recovered = await lookupAndSafelyIssueRazorpayRefund({
        bookingId: 'bk_ex_9',
        customerId: 'cust_1',
        paymentId: 'pay_ex_9',
        amountPaise: 50000,
        bookingIsTestMode: true,
        policyVersion: REFUND_POLICY_V2_SANDBOX_VERSION,
        reason: 'recover',
        keyId: 'rzp_test_dummy',
        keySecret: 'dummy',
      });
      expect(recovered).toMatchObject({ state: 'processed', refundId: 'rfnd_existing_9', existing: true });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('refunds 100% of primary + paid extension orders on companion voluntary cancel/early-end and holds disputed review', async () => {
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      // Order 1 lookup -> empty, POST -> pending
      .mockResolvedValueOnce({ ok: true, json: async () => ({ items: [] }) } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 'rfnd_base_1', status: 'processed', amount: 132900, payment_id: 'pay_base_1', currency: 'INR' }),
      } as Response)
      // Extension order lookup -> empty, POST -> processed
      .mockResolvedValueOnce({ ok: true, json: async () => ({ items: [] }) } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 'rfnd_ext_1', status: 'processed', amount: 66500, payment_id: 'pay_ext_1', currency: 'INR' }),
      } as Response);

    const booking = {
      id: 'bk_comp_vol',
      customerId: 'cust_1',
      companionId: 'comp_1',
      companionName: 'QA Buddy',
      status: 'confirmed',
      paymentStatus: 'completed',
      paymentMode: 'test',
      date: future30m,
      totalAmount: 1329,
      sessions: [],
    };
    const tx: any = {
      customerBooking: {
        update: jest.fn().mockResolvedValue({ ...booking, status: 'cancelled' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customerSession: { updateMany: jest.fn() },
      customerSessionExtension: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      customerWallet: { updateMany: jest.fn(), upsert: jest.fn() },
      customerTransaction: { create: jest.fn() },
      customerNotification: { create: jest.fn() },
    };
    const prisma: any = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue(booking),
        findUnique: jest
          .fn()
          .mockResolvedValueOnce(booking)
          .mockResolvedValueOnce({ ...booking, status: 'cancelled', paymentStatus: 'refunded', refundAmount: 1994 }),
      },
      customerRazorpayOrder: {
        findMany: jest.fn().mockResolvedValue([
          { orderId: 'o_base', paymentId: 'pay_base_1', amount: 1329, isTestMode: true, createdAt: new Date(1000) },
          { orderId: 'o_ext', paymentId: 'pay_ext_1', amount: 665, isTestMode: true, createdAt: new Date(2000) },
        ]),
      },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const service = new BookingService(prisma);

    try {
      await service.handleInternalStatusUpdate('bk_comp_vol', {
        status: 'cancelled',
        reason: 'Voluntary early end',
        endCategory: 'voluntary',
        sourceEvent: 'COMPANION_ENDED_EARLY_VOLUNTARY',
      } as any);
      expect(fetchSpy).toHaveBeenCalledTimes(4);
      expect(tx.customerWallet.upsert).not.toHaveBeenCalled();
      expect(tx.customerTransaction.create).toHaveBeenCalledTimes(2);
      expect(tx.customerTransaction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          amount: 1329,
          referenceId: 'rfnd_base_1',
          status: 'completed',
          paymentSource: 'Razorpay (Test Mode)',
        }),
      });
      expect(tx.customerTransaction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          amount: 665,
          referenceId: 'rfnd_ext_1',
          status: 'completed',
          paymentSource: 'Razorpay (Test Mode)',
        }),
      });

      // Disputed / safety review must NOT issue premature refund
      fetchSpy.mockReset();
      tx.customerTransaction.create.mockClear();
      prisma.customerBooking.findUnique
        .mockResolvedValueOnce(booking)
        .mockResolvedValueOnce({ ...booking, status: 'disputed' });
      await service.handleInternalStatusUpdate('bk_comp_vol', {
        status: 'disputed',
        reason: 'Feeling unsafe',
        endCategory: 'safety_emergency',
        sourceEvent: 'COMPANION_ENDED_EARLY_REVIEW',
      } as any);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(tx.customerTransaction.create).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
