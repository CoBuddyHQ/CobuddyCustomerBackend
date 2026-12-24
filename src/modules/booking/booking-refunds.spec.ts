import {
  BadRequestException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { BookingService } from './booking.service';

describe('BookingService refund quote & cancellation refund methods', () => {
  const origEnv = { ...process.env };
  const future72h = new Date(Date.now() + 72 * 60 * 60 * 1000);
  const future30h = new Date(Date.now() + 30 * 60 * 60 * 1000);

  beforeEach(() => {
    process.env = { ...origEnv, NODE_ENV: 'test' };
    delete process.env.ALLOW_LIVE_CREDIT_REFUNDS;
    delete process.env.ALLOW_SIMULATED_PAYMENTS;
    delete process.env.ALLOW_SIMULATED_REFUNDS;
    process.env.RAZORPAY_KEY_ID = 'rzp_test_dummy';
    process.env.RAZORPAY_KEY_SECRET = 'dummy_secret';
  });

  afterAll(() => {
    process.env = origEnv;
  });

  it('defaults refund quote to original_payment with 50% cancellation fee at 30h notice', async () => {
    const prisma = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk_1',
          customerId: 'cust_1',
          status: 'confirmed',
          paymentStatus: 'completed',
          paymentMode: 'test',
          date: future30h,
          totalAmount: 1000,
          creditPaidAmount: 0,
          creditPaidBucket: null,
          refundStatus: null,
        }),
      },
    };
    const service = new BookingService(prisma as any);
    const quote = await service.getRefundQuote('cust_1', 'bk_1');

    expect(quote.defaultRefundMethod).toBe('original_payment');
    expect(quote.refundPercent).toBe(50);
    expect(quote.refundableAmount).toBe(500);
    expect(quote.cancellationFee).toBe(500);
    expect(quote.creditRefundMode).toBe('demo');
    expect(quote.availableMethods.map((m) => m.id)).toEqual([
      'original_payment',
      'cobuddy_credits',
    ]);
    expect(quote.availableMethods[1].requiresConsent).toBe(true);
    expect(quote.availableMethods[1].isTestMode).toBe(true);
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

  it('calls Razorpay refund API for original_payment and keeps processing until webhook when pending', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ id: 'rfnd_rzp_1', status: 'pending' }),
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
      customerRazorpayOrder: { findFirst: jest.fn().mockResolvedValue({ paymentId: 'pay_rzp_1' }) },
      $transaction: jest.fn((cb) => cb(tx)),
    };
    const service = new BookingService(prisma as any);

    try {
      const res = await service.cancelBooking('cust_1', 'bk_rzp', {
        reason: 'Change of plans',
        refundMethod: 'original_payment',
      });
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://api.razorpay.com/v1/payments/pay_rzp_1/refund',
        expect.objectContaining({ method: 'POST' }),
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

  it('retries a pending_retry refund atomically and updates refundId without double-refunding', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ id: 'rfnd_retry_1', status: 'pending' }),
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
      customerRazorpayOrder: { findFirst: jest.fn().mockResolvedValue({ paymentId: 'pay_rzp_retry' }) },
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
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
