import * as crypto from 'crypto';
import {
  BadRequestException,
  ForbiddenException,
  ServiceUnavailableException,
  ValidationPipe,
} from '@nestjs/common';
import { PaymentController } from './payment.controller';
import { PaymentService } from './payment.service';
import { BookingService } from '../booking/booking.service';
import { VerifyPaymentDto } from './dto/payment.dto';

describe('Payment & Refund Lifecycle (idempotency, checkout recovery, stale price, Razorpay refund)', () => {
  const prevEnv = { ...process.env };

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.RAZORPAY_KEY_ID = 'rzp_test_id';
    process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret_123456';
  });

  afterAll(() => {
    process.env = prevEnv;
  });

  it('reuses open order on double-tap when price matches and supersedes when price changes', async () => {
    const prisma: any = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk-1',
          customerId: 'cust-1',
          status: 'accepted',
          paymentStatus: 'pending',
          totalAmount: 1000,
          activityName: 'Coffee',
        }),
      },
      customerRazorpayOrder: {
        findFirst: jest.fn().mockResolvedValue({
          orderId: 'order_existing_1',
          amount: 1000,
          currency: 'INR',
          receipt: 'bk_1',
          description: 'Booking: Coffee',
          status: 'created',
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn(),
      },
    };

    const service = new PaymentService(prisma);
    const reused = await service.createOrder('cust-1', 'bk-1');
    expect(reused.orderId).toBe('order_existing_1');
    expect(reused.reused).toBe(true);
    expect(reused.checkoutPath).toContain('/payments/checkout/order_existing_1?token=');
    expect(prisma.customerRazorpayOrder.create).not.toHaveBeenCalled();

    // Now price changed to 1200 -> existing order at 1000 must be superseded and new order created
    prisma.customerBooking.findFirst.mockResolvedValue({
      id: 'bk-1',
      customerId: 'cust-1',
      status: 'accepted',
      paymentStatus: 'pending',
      totalAmount: 1200,
      activityName: 'Coffee',
    });
    const rzpOrdersCreate = jest.fn().mockResolvedValue({ id: 'order_fresh_1200' });
    jest.spyOn(service as any, 'getRazorpayClient').mockReturnValue({ orders: { create: rzpOrdersCreate } });

    const created = await service.createOrder('cust-1', 'bk-1');
    expect(prisma.customerRazorpayOrder.updateMany).toHaveBeenCalledWith({
      where: { customerId: 'cust-1', bookingId: 'bk-1', status: 'created' },
      data: { status: 'failed' },
    });
    expect(created.orderId).toBe('order_fresh_1200');
    expect(created.reused).toBe(false);
    expect(created.amount).toBe(120000);
  });

  it('rejects forged checkout tokens and verifies valid hosted checkout token end-to-end', async () => {
    const tx: any = {
      customerRazorpayOrder: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn() },
      customerBooking: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      customerTransaction: { create: jest.fn() },
    };
    const prisma: any = {
      customerRazorpayOrder: {
        findFirst: jest.fn().mockResolvedValue({
          orderId: 'order_live_1',
          bookingId: 'bk-1',
          customerId: 'cust-1',
          amount: 1000,
          currency: 'INR',
          status: 'created',
        }),
        findUnique: jest.fn().mockResolvedValue({
          orderId: 'order_live_1',
          bookingId: 'bk-1',
          customerId: 'cust-1',
          amount: 1000,
          currency: 'INR',
          status: 'created',
        }),
      },
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({ status: 'confirmed', paymentStatus: 'completed' }),
      },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const companionClient: any = {
      syncBookingToAdmin: jest.fn().mockResolvedValue({ success: true }),
      syncBookingPaymentStatus: jest.fn().mockResolvedValue(true),
    };
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        id: 'pay_rzp_1',
        order_id: 'order_live_1',
        amount: 100000,
        currency: 'INR',
        status: 'captured',
        captured: true,
      }),
    } as Response);

    const service = new PaymentService(prisma, companionClient);
    await expect(
      service.verifyHostedCheckout('order_live_1', 'tampered-token', {
        razorpay_order_id: 'order_live_1',
        razorpay_payment_id: 'pay_rzp_1',
        razorpay_signature: 'a'.repeat(64),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    const token = service.createCheckoutSessionToken('order_live_1', 'cust-1');
    const sig = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET!)
      .update('order_live_1|pay_rzp_1')
      .digest('hex');

    const verified = await service.verifyHostedCheckout('order_live_1', token, {
      razorpay_order_id: 'order_live_1',
      razorpay_payment_id: 'pay_rzp_1',
      razorpay_signature: sig,
    });
    expect(verified).toMatchObject({ bookingStatus: 'confirmed', paymentId: 'pay_rzp_1' });
    expect(companionClient.syncBookingToAdmin).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: 'bk-1', status: 'confirmed', paymentStatus: 'completed' }),
    );
    expect(companionClient.syncBookingPaymentStatus).toHaveBeenCalledWith('bk-1', 'paid');
    fetchSpy.mockRestore();
  });

  it('executes real Razorpay refund on paid booking cancellation and refuses to cancel if provider refund fails', async () => {
    const futureDate = new Date(Date.now() + 72 * 3600 * 1000);
    const tx: any = {
      customerBooking: { update: jest.fn(async ({ data }: any) => ({ id: 'bk-paid', customerId: 'cust-1', bookingRef: 'CB-7H4K9M2P', baseRate: 800, baseTotal: 800, platformFee: 80, taxAmount: 120, totalAmount: 1000, date: futureDate, time: '14:00', durationHours: 1, ...data })) },
      customerSession: { updateMany: jest.fn() },
      customerWallet: { upsert: jest.fn() },
      customerTransaction: { create: jest.fn() },
    };
    const prisma: any = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk-paid',
          bookingRef: 'CB-7H4K9M2P',
          customerId: 'cust-1',
          companionId: 'comp-1',
          companionName: 'QA Buddy',
          status: 'confirmed',
          paymentStatus: 'completed',
          totalAmount: 1000,
          date: futureDate,
          time: '14:00',
          durationHours: 1,
          baseTotal: 800,
          platformFee: 80,
          taxAmount: 120,
          venueName: 'Cafe',
        }),
      },
      customerRazorpayOrder: {
        findFirst: jest.fn().mockResolvedValue({
          orderId: 'order_rzp_paid',
          paymentId: 'pay_rzp_paid',
          status: 'paid',
        }),
      },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const companionClient: any = {
      syncBookingToAdmin: jest.fn().mockResolvedValue({ success: true }),
      cancelBookingRequest: jest.fn().mockResolvedValue(true),
      syncBookingPaymentStatus: jest.fn().mockResolvedValue(true),
    };

    const bookingService = new BookingService(prisma, companionClient);

    // Provider error -> fail closed, do NOT mark cancelled or refunded
    const fetchFail = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 502,
      json: async () => ({}),
    } as Response);
    await expect(
      bookingService.cancelBooking('cust-1', 'bk-paid', { reason: 'Change of plans' } as any),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    fetchFail.mockRestore();

    // Provider returns refund id -> cancel + record Razorpay refund without inflating wallet
    const fetchOk = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: 'rfnd_rzp_999' }),
    } as Response);
    const res = await bookingService.cancelBooking('cust-1', 'bk-paid', { reason: 'Change of plans' } as any);
    expect(res.cancellationSummary.refundAmount).toBe(1000);
    expect(tx.customerWallet.upsert).not.toHaveBeenCalled();
    expect(tx.customerTransaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          paymentSource: 'Razorpay',
          referenceId: 'rfnd_rzp_999',
        }),
      }),
    );
    fetchOk.mockRestore();
  });

  it('validates VerifyPaymentDto simulated signatures in non-production and rejects forged signatures', async () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    const meta = { type: 'body' as const, metatype: VerifyPaymentDto };

    await expect(
      pipe.transform(
        {
          razorpay_order_id: 'order_sim_123456',
          razorpay_payment_id: 'pay_sim_123456',
          razorpay_signature: 'simulated_signature',
        },
        meta,
      ),
    ).resolves.toMatchObject({
      razorpay_order_id: 'order_sim_123456',
      razorpay_signature: 'simulated_signature',
    });

    await expect(
      pipe.transform(
        {
          razorpay_order_id: 'order_live_123',
          razorpay_payment_id: 'pay_live_123',
          razorpay_signature: 'not-a-valid-hex-signature',
        },
        meta,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('blocks simulated signatures and direct confirmation bypasses when NODE_ENV is production', async () => {
    process.env.NODE_ENV = 'production';
    const prisma: any = {
      customerBooking: { findFirst: jest.fn() },
      customerRazorpayOrder: { findUnique: jest.fn() },
    };
    const service = new PaymentService(prisma);

    await expect(service.confirmBookingPayment('cust-1', 'bk-1')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.verifyPayment('cust-1', {
        razorpay_order_id: 'order_sim_123',
        razorpay_payment_id: 'pay_sim_123',
        razorpay_signature: 'simulated_signature',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.customerBooking.findFirst).not.toHaveBeenCalled();
    expect(prisma.customerRazorpayOrder.findUnique).not.toHaveBeenCalled();
  });

  it('sends raw text/html response from PaymentController.renderCheckout without JSON wrapping', async () => {
    const html = '<!doctype html><html><body>Checkout</body></html>';
    const paymentService = { renderHostedCheckoutHtml: jest.fn().mockResolvedValue(html) };
    const controller = new PaymentController(paymentService as unknown as PaymentService);
    const send = jest.fn().mockReturnValue('sent');
    const type = jest.fn().mockReturnValue({ send });

    const out = await controller.renderCheckout('order_1', 'tok_1', { type } as any);
    expect(paymentService.renderHostedCheckoutHtml).toHaveBeenCalledWith('order_1', 'tok_1');
    expect(type).toHaveBeenCalledWith('text/html; charset=utf-8');
    expect(send).toHaveBeenCalledWith(html);
    expect(out).toBe('sent');
  });
});
