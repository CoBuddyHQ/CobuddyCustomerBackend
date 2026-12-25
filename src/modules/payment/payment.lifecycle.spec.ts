import * as crypto from 'crypto';
import * as vm from 'node:vm';
import {
  BadRequestException,
  ConflictException,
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

    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ items: [] }),
    } as Response);
    const service = new PaymentService(prisma);
    try {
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
        data: { status: 'failed', failureReason: 'Booking price updated' },
      });
      expect(created.orderId).toBe('order_fresh_1200');
      expect(created.reused).toBe(false);
      expect(created.amount).toBe(120000);
      expect(created.isTestMode).toBe(true);
      expect(created.testModeLabel).toBe('TEST MODE – NO REAL CHARGE');
    } finally {
      fetchSpy.mockRestore();
    }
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
    expect(verified).toMatchObject({ bookingStatus: 'confirmed', paymentId: 'pay_rzp_1', isTestMode: true });
    expect(companionClient.syncBookingToAdmin).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: 'bk-1',
        status: 'confirmed',
        paymentStatus: 'completed',
        eventId: 'pay_verified_pay_rzp_1',
      }),
    );
    expect(companionClient.syncBookingPaymentStatus).toHaveBeenCalledWith('bk-1', 'paid');
    fetchSpy.mockRestore();
  });

  it('allows retry-after-failure to settle once, rejects duplicate different paymentId, and handles duplicate callback idempotently', async () => {
    const tx: any = {
      customerRazorpayOrder: {
        updateMany: jest.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 }),
        findUnique: jest.fn().mockResolvedValue({ orderId: 'order_retry_1', status: 'paid', paymentId: 'pay_retry_ok' }),
      },
      customerBooking: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      customerTransaction: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() },
    };
    const prisma: any = {
      customerRazorpayOrder: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({
            orderId: 'order_retry_1',
            bookingId: 'bk-r1',
            customerId: 'cust-1',
            amount: 500,
            currency: 'INR',
            isTestMode: true,
            status: 'failed',
          })
          .mockResolvedValueOnce({
            orderId: 'order_retry_1',
            bookingId: 'bk-r1',
            customerId: 'cust-1',
            amount: 500,
            currency: 'INR',
            isTestMode: true,
            status: 'paid',
            paymentId: 'pay_retry_ok',
          })
          .mockResolvedValueOnce({
            orderId: 'order_retry_1',
            bookingId: 'bk-r1',
            customerId: 'cust-1',
            amount: 500,
            currency: 'INR',
            isTestMode: true,
            status: 'paid',
            paymentId: 'pay_retry_ok',
          }),
      },
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({ status: 'confirmed', paymentStatus: 'completed' }),
      },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        id: 'pay_retry_ok',
        order_id: 'order_retry_1',
        amount: 50000,
        currency: 'INR',
        status: 'captured',
        captured: true,
        method: 'upi',
      }),
    } as Response);

    const service = new PaymentService(prisma);
    const sigOk = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET!)
      .update('order_retry_1|pay_retry_ok')
      .digest('hex');

    // First valid capture after previous failure -> settles & tags test mode
    const settled = await service.verifyPayment('cust-1', {
      razorpay_order_id: 'order_retry_1',
      razorpay_payment_id: 'pay_retry_ok',
      razorpay_signature: sigOk,
    });
    expect(settled).toMatchObject({ bookingStatus: 'confirmed', paymentMethod: 'upi', duplicate: false, isTestMode: true });
    expect(tx.customerBooking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ paymentMode: 'test', status: 'confirmed', paymentStatus: 'completed' }),
      }),
    );

    // Duplicate callback with same paymentId -> idempotent, no extra transaction
    const replay = await service.verifyPayment('cust-1', {
      razorpay_order_id: 'order_retry_1',
      razorpay_payment_id: 'pay_retry_ok',
      razorpay_signature: sigOk,
    });
    expect(replay).toMatchObject({ message: 'Payment already verified', duplicate: true });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);

    // Replay with DIFFERENT paymentId -> rejected
    const sigOther = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET!)
      .update('order_retry_1|pay_other')
      .digest('hex');
    await expect(
      service.verifyPayment('cust-1', {
        razorpay_order_id: 'order_retry_1',
        razorpay_payment_id: 'pay_other',
        razorpay_signature: sigOther,
      }),
    ).rejects.toThrow('different payment');
    fetchSpy.mockRestore();
  });

  it('records payment.failed webhook without downgrading paid orders and blocks rzp_live_ keys in Test Mode', async () => {
    process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_test_123';
    const prisma: any = {
      customerRazorpayOrder: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customerBooking: { findFirst: jest.fn() },
    };
    const service = new PaymentService(prisma);
    const body = JSON.stringify({
      event: 'payment.failed',
      payload: { payment: { entity: { order_id: 'order_fail_1', error_code: 'BAD_REQUEST_ERROR', error_description: 'Payment declined' } } },
    });
    const sig = crypto.createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(body).digest('hex');
    await expect(service.handleWebhook(sig, body)).resolves.toEqual({ received: true, event: 'payment.failed' });
    expect(prisma.customerRazorpayOrder.updateMany).toHaveBeenCalledWith({
      where: { orderId: 'order_fail_1', status: 'created' },
      data: { status: 'failed', failureReason: 'BAD_REQUEST_ERROR: Payment declined' },
    });

    process.env.RAZORPAY_KEY_ID = 'rzp_live_blocked';
    prisma.customerBooking.findFirst.mockResolvedValue({
      id: 'bk-1',
      customerId: 'cust-1',
      status: 'accepted',
      paymentStatus: 'pending',
      totalAmount: 500,
    });
    await expect(service.createOrder('cust-1', 'bk-1')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('renders official hosted Razorpay Test Checkout HTML with TEST MODE label, UPI/Card/NetBanking, and ResponseInterceptor unwrap', async () => {
    const prisma: any = {
      customerRazorpayOrder: {
        findFirst: jest.fn().mockResolvedValue({
          orderId: 'order_html_1',
          bookingId: 'bk-1',
          customerId: 'cust-1',
          amount: 1000,
          currency: 'INR',
          isTestMode: true,
          status: 'created',
          description: 'Coffee session',
        }),
      },
      customer: { findUnique: jest.fn().mockResolvedValue({ name: 'QA User', phone: '9999999999' }) },
    };
    const service = new PaymentService(prisma);
    const token = service.createCheckoutSessionToken('order_html_1', 'cust-1');
    const html = await service.renderHostedCheckoutHtml('order_html_1', token);
    expect(html).toContain('TEST MODE – NO REAL CHARGE');
    expect(html).toContain('https://checkout.razorpay.com/v1/checkout.js');
    expect(html).toContain('success@razorpay');
    expect(html).toContain('Net Banking');
    expect(html).toContain('mark-failed');
    expect(html).toContain('cobuddy://payment/result');
    expect(html).toContain('res.raw.data');
  });

  it('executes real Razorpay refund on paid booking cancellation and refuses to cancel if provider refund fails', async () => {
    const futureDate = new Date(Date.now() + 72 * 3600 * 1000);
    const bookingRecord = {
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
      refundStatus: null,
    };
    const tx = {
      customerBooking: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          ...bookingRecord,
          status: 'cancelled',
          refundStatus: 'processing',
          refundId: 'rfnd_rzp_999',
        }),
        update: jest.fn().mockResolvedValue({ ...bookingRecord, status: 'cancelled' }),
      },
      customerSession: { updateMany: jest.fn() },
      customerWallet: { upsert: jest.fn(), updateMany: jest.fn() },
      customerTransaction: { create: jest.fn() },
    };
    const prisma: any = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue(bookingRecord),
      },
      customerRazorpayOrder: {
        findMany: jest.fn().mockResolvedValue([
          {
            orderId: 'order_rzp_paid',
            paymentId: 'pay_rzp_paid',
            amount: 1000,
            isTestMode: true,
            status: 'paid',
            createdAt: new Date(1000),
          },
        ]),
      },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const companionClient: any = {
      syncBookingToAdmin: jest.fn().mockResolvedValue({ success: true }),
      cancelBookingRequest: jest.fn().mockResolvedValue(true),
      syncBookingPaymentStatus: jest.fn().mockResolvedValue(true),
    };

    const bookingService = new BookingService(prisma, companionClient);

    // Provider lookup error -> record cancelled + refundStatus pending_retry (NO POST, NO fake refund ID or refunded status)
    const fetchFail = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 502,
      json: async () => ({}),
    } as Response);
    const pendingRes = await bookingService.cancelBooking('cust-1', 'bk-paid', { reason: 'Change of plans' } as any);
    expect(pendingRes.cancellationSummary.refundStatus).toBe('pending_retry');
    expect(pendingRes.cancellationSummary.refundId).toBeNull();
    expect(pendingRes.cancellationSummary.refundRetryable).toBe(true);
    expect(fetchFail).toHaveBeenCalledTimes(1);
    expect(tx.customerWallet.upsert).not.toHaveBeenCalled();
    tx.customerTransaction.create.mockClear();
    fetchFail.mockRestore();

    // Provider lookup empty + POST returns refund id -> cancel + record Razorpay refund without inflating wallet
    const fetchOk = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ items: [] }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 'rfnd_rzp_999', status: 'pending', amount: 100000, payment_id: 'pay_rzp_paid', currency: 'INR' }),
      } as Response);
    const res = await bookingService.cancelBooking('cust-1', 'bk-paid', { reason: 'Change of plans' } as any);
    expect(res.cancellationSummary.refundAmount).toBe(1000);
    expect(tx.customerWallet.upsert).not.toHaveBeenCalled();
    expect(tx.customerTransaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          paymentSource: 'Razorpay (Test Mode)',
          referenceId: 'rfnd_rzp_999',
          status: 'pending',
          isTestMode: true,
        }),
      }),
    );
    fetchOk.mockRestore();
  });

  it('rejects simulated_signature and forged signatures unconditionally in VerifyPaymentDto', async () => {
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
    ).rejects.toBeInstanceOf(BadRequestException);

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

  it('blocks direct confirmation bypasses and simulated signatures even in development/test', async () => {
    process.env.NODE_ENV = 'development';
    process.env.ALLOW_SIMULATED_PAYMENTS = 'true';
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

  it('reuses open extension order on retry and blocks creating a second order once paid', async () => {
    const prisma: any = {
      customerRazorpayOrder: {
        findFirst: jest.fn().mockResolvedValue({
          orderId: 'order_ext_open_1',
          bookingId: 'bk-1',
          customerId: 'cust-1',
          amount: 665,
          currency: 'INR',
          status: 'created',
          isTestMode: true,
          description: 'EXT:ext-1 Session extension (+30 min)',
        }),
        create: jest.fn(),
        updateMany: jest.fn(),
      },
    };
    const service = new PaymentService(prisma);
    const check = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce({ok: true, json: async () => ({items: []})} as any);
    const reused = await service.createExtensionOrder(
      'cust-1',
      'ext-1',
      665,
      'bk-1',
      'EXT:ext-1 Session extension (+30 min)',
    );
    expect(reused.orderId).toBe('order_ext_open_1');
    expect(reused.reused).toBe(true);
    check.mockRestore();
    expect(reused.checkoutPath).toContain('/payments/checkout/order_ext_open_1?token=');
    expect(prisma.customerRazorpayOrder.create).not.toHaveBeenCalled();

    prisma.customerRazorpayOrder.findFirst.mockResolvedValue({
      orderId: 'order_ext_paid_1',
      bookingId: 'bk-1',
      customerId: 'cust-1',
      amount: 665,
      currency: 'INR',
      status: 'paid',
      description: 'EXT:ext-1 Session extension (+30 min)',
    });
    await expect(
      service.createExtensionOrder('cust-1', 'ext-1', 665, 'bk-1', 'EXT:ext-1 Session extension (+30 min)'),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('flags delayed extension capture as REFUND REQUIRED and renders extension checkout return link', async () => {
    const order = {
      orderId: 'order_ext_late_1',
      bookingId: 'bk-1',
      customerId: 'cust-1',
      amount: 665,
      currency: 'INR',
      status: 'created',
      isTestMode: true,
      description: 'EXT:ext-99 Session extension (+30 min)',
    };
    const tx: any = {
      customerRazorpayOrder: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn() },
      customerTransaction: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() },
    };
    const prisma: any = {
      customerRazorpayOrder: {
        findFirst: jest.fn().mockResolvedValue(order),
      },
      customer: { findUnique: jest.fn().mockResolvedValue({ name: 'Priyanka', phone: '+919999999999' }) },
    };
    const extService: any = {
      settlePaidExtensionInTx: jest.fn().mockResolvedValue({ applied: false, extensionId: 'ext-99', bookingId: 'bk-1' }),
    };
    const service = new PaymentService(prisma, undefined, extService);

    const processed = await (service as any).settleCapturedPayment(tx, order, 'pay_late_99', 'upi');
    expect(processed).toBe(true);
    expect(tx.customerTransaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'pending',
          description: expect.stringContaining('[REFUND REQUIRED] Delayed capture after session extension expired/closed'),
        }),
      }),
    );

    const token = (service as any).createCheckoutSessionToken('order_ext_late_1', 'cust-1');
    const html = await service.renderHostedCheckoutHtml('order_ext_late_1', token);
    expect(html).toContain('type=extension&amp;extensionId=ext-99');
    expect(html).toContain('Session extension payment verified!');
    expect(html).toContain('Chrome/standard browser');
  });

  it('checks Razorpay provider payments before replacing a failed extension order (prevents duplicate charge)', async () => {
    const failedOrder = {
      orderId: 'order_ext_failed_1',
      bookingId: 'bk-1',
      customerId: 'cust-1',
      amount: 665,
      currency: 'INR',
      status: 'failed',
      isTestMode: true,
      description: 'EXT:ext-77 Session extension (+30 min)',
    };
    const tx: any = {
      customerRazorpayOrder: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn() },
      customerTransaction: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() },
    };
    const prisma: any = {
      customerRazorpayOrder: {
        findFirst: jest.fn().mockResolvedValue(failedOrder),
        create: jest.fn(),
        updateMany: jest.fn(),
      },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const extService: any = {
      settlePaidExtensionInTx: jest.fn().mockResolvedValue({ applied: true, extensionId: 'ext-77', bookingId: 'bk-1' }),
      syncPaidExtensionDownstream: jest.fn().mockResolvedValue(undefined),
    };
    const service = new PaymentService(prisma, undefined, extService);

    // 1. Provider unreachable -> fail closed with ServiceUnavailableException (no blind replacement order)
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('network down'));
    await expect(
      service.createExtensionOrder('cust-1', 'ext-77', 665, 'bk-1', 'EXT:ext-77 Session extension (+30 min)'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.customerRazorpayOrder.create).not.toHaveBeenCalled();

    // 2. Provider already captured -> settle atomically & throw ConflictException (no second order)
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        items: [
          {
            id: 'pay_ext_cap_77',
            order_id: 'order_ext_failed_1',
            status: 'captured',
            captured: true,
            amount: 66500,
            currency: 'INR',
            method: 'netbanking',
          },
        ],
      }),
    } as any);
    await expect(
      service.createExtensionOrder('cust-1', 'ext-77', 665, 'bk-1', 'EXT:ext-77 Session extension (+30 min)'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(extService.settlePaidExtensionInTx).toHaveBeenCalledWith(
      tx,
      'ext-77',
      'cust-1',
      'order_ext_failed_1',
      'pay_ext_cap_77',
      'netbanking',
    );
    expect(prisma.customerRazorpayOrder.create).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
  it('opens test checkout only on explicit tap, guards double open, and returns to app on provider failure', async () => {
    const order = {
      orderId: 'order_ext_ui_1', bookingId: 'bk-1', customerId: 'cust-1',
      amount: 1994, currency: 'INR', status: 'created', isTestMode: true,
      description: 'EXT:ext-1 Session extension',
    };
    const prisma: any = {
      customerRazorpayOrder: {findFirst: jest.fn().mockResolvedValue(order)},
      customer: {findUnique: jest.fn().mockResolvedValue({name: 'Private Name', phone: '9999999999'})},
    };
    const service = new PaymentService(prisma);
    const token = service.createCheckoutSessionToken(order.orderId, order.customerId);
    const html = await service.renderHostedCheckoutHtml(order.orderId, token);
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(script).toBeTruthy();
    expect(html).toContain('Open Secure Checkout');
    expect(html).not.toContain('9999999999');
    expect(prisma.customer.findUnique).not.toHaveBeenCalled();
    const elements: Record<string, any> = {status: {style: {}, innerText: ''}, retryBtn: {style: {}}, returnBtn: {href: ''}};
    const handlers: Record<string, Function> = {};
    const open = jest.fn();
    const Razorpay = jest.fn(function(this: any) {
      this.on = (name: string, handler: Function) => {handlers[name] = handler;};
      this.open = open;
    });
    const fetch = jest.fn().mockResolvedValue({ok: true});
    const context = vm.createContext({document: {getElementById: (id: string) => elements[id]}, Razorpay, fetch});
    vm.runInContext(script as string, context);
    expect(open).not.toHaveBeenCalled();
    expect(context.options.method).toBeUndefined();
    expect(context.options.config).toBeUndefined();
    expect(context.options.retry.enabled).toBe(false);
    expect(context.options.amount).toBe(199400);
    context.openCheckout();
    context.openCheckout();
    expect(open).toHaveBeenCalledTimes(1);
    handlers['payment.failed']({error: {code: 'BAD_REQUEST_ERROR', description: 'Provider test error'}});
    context.options.modal.ondismiss();
    expect(elements.status.innerText).toContain('Provider test error');
    expect(elements.retryBtn.style.display).toBe('none');
    expect(elements.returnBtn.href).toContain('status=failed');
    context.openCheckout();
    expect(open).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toContain('/mark-failed?token=');
  });

  it('does not replace a failed extension order while a provider payment is authorized or created', async () => {
    const order = {
      orderId: 'order_pending_1', bookingId: 'bk-1', customerId: 'cust-1',
      amount: 1994, currency: 'INR', status: 'failed', isTestMode: true,
      description: 'EXT:ext-1 Session extension',
    };
    const prisma: any = {customerRazorpayOrder: {findFirst: jest.fn().mockResolvedValue(order), create: jest.fn()}};
    const service = new PaymentService(prisma);
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true, json: async () => ({items: [{id: 'pay_pending', order_id: order.orderId, amount: 199400, currency: 'INR', status: 'authorized', captured: false}]}),
    } as any);
    try {
      await expect(service.createExtensionOrder('cust-1', 'ext-1', 1994, 'bk-1', order.description)).rejects.toThrow(/still processing/);
      expect(prisma.customerRazorpayOrder.create).not.toHaveBeenCalled();
    } finally { fetchSpy.mockRestore(); }
  });

  it('does not open a test order with a mismatched live-mode record', async () => {
    const prisma: any = {customerRazorpayOrder: {findFirst: jest.fn().mockResolvedValue({
      orderId: 'order_wrong_mode', bookingId: 'bk-1', customerId: 'cust-1', amount: 1000, currency: 'INR',
      status: 'created', isTestMode: false,
    })}};
    const service = new PaymentService(prisma);
    const token = service.createCheckoutSessionToken('order_wrong_mode', 'cust-1');
    await expect(service.renderHostedCheckoutHtml('order_wrong_mode', token)).rejects.toBeInstanceOf(ConflictException);
  });

  it('rejects extra bookingId and amount fields in VerifyPaymentDto under strict ValidationPipe', async () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    let errBooking: any;
    try {
      await pipe.transform(
        {
          razorpay_order_id: 'order_UGKzCwZTiQdLc8',
          razorpay_payment_id: 'pay_UGKzSgyW2IGPCZ',
          razorpay_signature: 'a'.repeat(64),
          bookingId: 'c4c72ea8-026d-40d6-afbc-20af08ad443b',
        },
        { type: 'body', metatype: VerifyPaymentDto },
      );
    } catch (e) {
      errBooking = e;
    }
    expect(errBooking).toBeInstanceOf(BadRequestException);
    expect(JSON.stringify(errBooking.getResponse())).toContain('property bookingId should not exist');

    let errAmount: any;
    try {
      await pipe.transform(
        {
          razorpay_order_id: 'order_topup_1',
          razorpay_payment_id: 'pay_topup_1',
          razorpay_signature: 'a'.repeat(64),
          amount: 500,
        },
        { type: 'body', metatype: VerifyPaymentDto },
      );
    } catch (e) {
      errAmount = e;
    }
    expect(errAmount).toBeInstanceOf(BadRequestException);
    expect(JSON.stringify(errAmount.getResponse())).toContain('property amount should not exist');
  });

  it('prevents minting a second booking order when latest failed order is captured or authorized on Razorpay', async () => {
    const failedOrder = {
      orderId: 'order_UGKH8h9IHg2QJN',
      bookingId: 'bk-dup-1',
      customerId: 'cust-1',
      amount: 1329,
      currency: 'INR',
      status: 'failed',
      isTestMode: true,
    };
    const tx: any = {
      customerRazorpayOrder: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn() },
      customerBooking: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      customerTransaction: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() },
    };
    const prisma: any = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk-dup-1',
          customerId: 'cust-1',
          status: 'accepted',
          paymentStatus: 'pending',
          totalAmount: 1329,
          activityName: 'Coffee',
        }),
      },
      customerRazorpayOrder: {
        findFirst: jest.fn().mockResolvedValue(failedOrder),
        create: jest.fn(),
      },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const service = new PaymentService(prisma);

    // Case 1: Razorpay shows payment captured (e.g., after HTTP 400 on verify) -> settle once & block 2nd order
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        items: [
          {
            id: 'pay_UGKyfeXdrD0ijG',
            order_id: failedOrder.orderId,
            amount: 132900,
            currency: 'INR',
            status: 'captured',
            captured: true,
            method: 'upi',
          },
        ],
      }),
    } as any);
    try {
      await expect(service.createOrder('cust-1', 'bk-dup-1')).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.customerRazorpayOrder.create).not.toHaveBeenCalled();
      expect(tx.customerBooking.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'confirmed', paymentStatus: 'completed' }),
        }),
      );

      // Case 2: Razorpay shows authorized/pending -> block 2nd order without settling
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          items: [
            {
              id: 'pay_auth_1',
              order_id: failedOrder.orderId,
              amount: 132900,
              currency: 'INR',
              status: 'authorized',
              captured: false,
            },
          ],
        }),
      } as any);
      await expect(service.createOrder('cust-1', 'bk-dup-1')).rejects.toThrow(/still pending confirmation/i);
      expect(prisma.customerRazorpayOrder.create).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('reconciles captured order on getLatestBookingOrder/getOrderStatus and guards markOrderFailed against captured/pending attempts', async () => {
    const staleOrder = {
      orderId: 'order_UGKzCwZTiQdLc8',
      paymentId: null,
      bookingId: 'bk-rec-1',
      customerId: 'cust-1',
      amount: 1329,
      currency: 'INR',
      status: 'created',
      isTestMode: true,
    };
    const paidOrder = { ...staleOrder, status: 'paid', paymentId: 'pay_UGKzSgyW2IGPCZ', paymentMethod: 'upi' };
    const tx: any = {
      customerRazorpayOrder: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn() },
      customerBooking: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      customerTransaction: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() },
    };
    const prisma: any = {
      customerBooking: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({ id: 'bk-rec-1', status: 'accepted', paymentStatus: 'pending', totalAmount: 1329 })
          .mockResolvedValueOnce({ status: 'confirmed', paymentStatus: 'completed' })
          .mockResolvedValueOnce({ id: 'bk-rec-1', status: 'confirmed', paymentStatus: 'completed', paymentMode: 'test', totalAmount: 1329 }),
      },
      customerRazorpayOrder: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(staleOrder) // getLatestBookingOrder initial
          .mockResolvedValueOnce(paidOrder)  // getLatestBookingOrder refresh
          .mockResolvedValueOnce(staleOrder) // getOrderStatus initial
          .mockResolvedValueOnce(paidOrder)  // getOrderStatus refresh
          .mockResolvedValueOnce(staleOrder) // markOrderFailed captured check
          .mockResolvedValueOnce(staleOrder) // markOrderFailed pending check
          .mockResolvedValueOnce(staleOrder), // markOrderFailed confirmed unpaid
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const service = new PaymentService(prisma);
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    try {
      // 1. getLatestBookingOrder reconciles captured order once -> returns confirmed/paid
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          items: [
            {
              id: 'pay_UGKzSgyW2IGPCZ',
              order_id: staleOrder.orderId,
              amount: 132900,
              currency: 'INR',
              status: 'captured',
              captured: true,
              method: 'upi',
            },
          ],
        }),
      } as any);
      const latest = await service.getLatestBookingOrder('cust-1', 'bk-rec-1');
      expect(latest.bookingStatus).toBe('confirmed');
      expect(latest.paymentStatus).toBe('completed');
      expect(latest.order?.status).toBe('paid');
      expect(latest.order?.paymentId).toBe('pay_UGKzSgyW2IGPCZ');
      expect(latest.providerPending).toBe(false);

      // 2. getOrderStatus reconciles captured order -> returns paid
      prisma.customerBooking.findFirst.mockResolvedValueOnce({ status: 'confirmed', paymentStatus: 'completed' });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          items: [
            {
              id: 'pay_UGKzSgyW2IGPCZ',
              order_id: staleOrder.orderId,
              amount: 132900,
              currency: 'INR',
              status: 'captured',
              captured: true,
              method: 'upi',
            },
          ],
        }),
      } as any);
      const ordStatus = await service.getOrderStatus('cust-1', staleOrder.orderId);
      expect(ordStatus.status).toBe('paid');
      expect(ordStatus.paymentId).toBe('pay_UGKzSgyW2IGPCZ');

      // 3. markOrderFailed returns paid when captured on Razorpay
      prisma.customerBooking.findFirst.mockResolvedValueOnce({ status: 'confirmed', paymentStatus: 'completed' });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          items: [
            {
              id: 'pay_UGKzSgyW2IGPCZ',
              order_id: staleOrder.orderId,
              amount: 132900,
              currency: 'INR',
              status: 'captured',
              captured: true,
            },
          ],
        }),
      } as any);
      const markCap = await service.markOrderFailed('cust-1', staleOrder.orderId, 'Cancelled');
      expect(markCap).toEqual({ orderId: staleOrder.orderId, status: 'paid', paymentId: 'pay_UGKzSgyW2IGPCZ' });
      expect(prisma.customerRazorpayOrder.updateMany).not.toHaveBeenCalled();

      // 4. markOrderFailed throws ConflictException when authorized/pending
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          items: [
            {
              id: 'pay_pending_2',
              order_id: staleOrder.orderId,
              amount: 132900,
              currency: 'INR',
              status: 'authorized',
              captured: false,
            },
          ],
        }),
      } as any);
      await expect(service.markOrderFailed('cust-1', staleOrder.orderId, 'Cancelled')).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(prisma.customerRazorpayOrder.updateMany).not.toHaveBeenCalled();

      // 5. markOrderFailed marks failed only when Razorpay confirms no captured/pending payment
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ items: [] }),
      } as any);
      const marked = await service.markOrderFailed('cust-1', staleOrder.orderId, 'Cancelled');
      expect(marked).toMatchObject({ orderId: staleOrder.orderId, status: 'failed' });
      expect(prisma.customerRazorpayOrder.updateMany).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('scans ALL earlier orders on createOrder (including changed price) and fails closed on provider HTTP timeout', async () => {
    const newerFailed = {
      orderId: 'order_newer_failed',
      bookingId: 'bk-multi-1',
      customerId: 'cust-1',
      amount: 1596,
      currency: 'INR',
      status: 'failed',
      isTestMode: true,
    };
    const olderUnresolved = {
      orderId: 'order_older_cap',
      bookingId: 'bk-multi-1',
      customerId: 'cust-1',
      amount: 1329, // Changed price!
      currency: 'INR',
      status: 'created',
      isTestMode: true,
    };
    const tx: any = {
      customerRazorpayOrder: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn() },
      customerBooking: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      customerTransaction: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() },
    };
    const prisma: any = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk-multi-1',
          customerId: 'cust-1',
          status: 'accepted',
          paymentStatus: 'pending',
          totalAmount: 1596,
          activityName: 'Coffee',
        }),
      },
      customerRazorpayOrder: {
        findMany: jest.fn().mockResolvedValue([newerFailed, olderUnresolved]),
        create: jest.fn(),
        updateMany: jest.fn(),
      },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const service = new PaymentService(prisma);
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    try {
      // 1. Newer failed order has no payments, but OLDER order is captured -> blocks 3rd order & settles
      fetchSpy
        .mockResolvedValueOnce({ ok: true, json: async () => ({ items: [] }) } as any)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            items: [
              {
                id: 'pay_older_cap_1',
                order_id: olderUnresolved.orderId,
                amount: 132900,
                currency: 'INR',
                status: 'captured',
                captured: true,
                method: 'upi',
              },
            ],
          }),
        } as any);
      await expect(service.createOrder('cust-1', 'bk-multi-1')).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.customerRazorpayOrder.create).not.toHaveBeenCalled();

      // 2. Provider HTTP timeout on ANY earlier order -> fail closed (ServiceUnavailableException), no replacement order
      fetchSpy
        .mockResolvedValueOnce({ ok: true, json: async () => ({ items: [] }) } as any)
        .mockRejectedValueOnce(new Error('timeout'));
      await expect(service.createOrder('cust-1', 'bk-multi-1')).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(prisma.customerRazorpayOrder.create).not.toHaveBeenCalled();
      expect(prisma.customerRazorpayOrder.updateMany).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('uses synthetic sandbox prefill on hosted Test Mode HTML without querying customer PII', async () => {
    const order = {
      orderId: 'order_prefill_test',
      bookingId: 'bk-1',
      customerId: 'cust-1',
      amount: 1596,
      currency: 'INR',
      status: 'created',
      isTestMode: true,
    };
    const prisma: any = {
      customerRazorpayOrder: { findFirst: jest.fn().mockResolvedValue(order) },
      customer: { findUnique: jest.fn().mockResolvedValue({ name: 'Private', phone: '+918435892398', email: 'priv@example.com' }) },
    };
    const service = new PaymentService(prisma);
    const token = service.createCheckoutSessionToken(order.orderId, order.customerId);
    const html = await service.renderHostedCheckoutHtml(order.orderId, token);
    expect(prisma.customer.findUnique).not.toHaveBeenCalled();
    expect(html).toContain('+919000090000');
    expect(html).toContain('sandbox-qa@example.com');
    expect(html).not.toContain('8435892398');
    expect(html).not.toContain('priv@example.com');
  });

  it('reconcilePendingRefunds retries safely when lookup returns HTTP 200 empty, defers on error, and counts pending [REFUND REQUIRED]', async () => {
    const pendingBooking = {
      id: 'bk-rretry-1',
      customerId: 'cust-1',
      status: 'cancelled',
      paymentStatus: 'completed',
      paymentMode: 'test',
      refundMethod: 'original_payment',
      refundStatus: 'pending_retry',
      refundAmount: 2394,
      refundId: null,
    };
    const tx: any = {
      customerBooking: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      customerTransaction: {
        findFirst: jest.fn().mockResolvedValue({ id: 'tx-r1', customerId: 'cust-1', amount: 2394, status: 'pending' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customerWallet: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const prisma: any = {
      customerBooking: { findMany: jest.fn().mockResolvedValue([pendingBooking]) },
      customerRazorpayOrder: {
        findFirst: jest.fn().mockResolvedValue({
          orderId: 'order_r1',
          paymentId: 'pay_r1',
          amount: 3192,
          isTestMode: true,
        }),
      },
      customerTransaction: { count: jest.fn().mockResolvedValue(2) },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const companionClient: any = { syncBookingPaymentStatus: jest.fn().mockResolvedValue(true) };
    const service = new PaymentService(prisma, companionClient);
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    try {
      // Case 1: Lookup returns HTTP 500 -> MUST defer without calling POST refund
      fetchSpy.mockResolvedValueOnce({ ok: false, status: 500 } as any);
      const resDeferred = await service.reconcilePendingRefunds();
      expect(resDeferred).toEqual({ checked: 1, settled: 0, failed: 0 });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(tx.customerBooking.updateMany).not.toHaveBeenCalled();

      // Case 2: Lookup returns HTTP 200 empty -> safely POSTs with idempotency header & settles processed refund atomically
      fetchSpy.mockReset();
      fetchSpy
        .mockResolvedValueOnce({ ok: true, json: async () => ({ items: [] }) } as any)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            id: 'rfnd_auto_1',
            status: 'processed',
            amount: 239400,
            payment_id: 'pay_r1',
            currency: 'INR',
          }),
        } as any);
      const resOk = await service.reconcilePendingRefunds();
      expect(resOk).toEqual({ checked: 1, settled: 1, failed: 0 });
      expect(fetchSpy).toHaveBeenNthCalledWith(
        2,
        'https://api.razorpay.com/v1/payments/pay_r1/refund',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'X-Razorpay-Idempotency': expect.stringMatching(/^idem_ref_/) }),
        }),
      );
      expect(tx.customerWallet.updateMany).toHaveBeenCalledWith({
        where: { customerId: 'cust-1', pendingRefunds: { gte: 2394 } },
        data: { pendingRefunds: { decrement: 2394 } },
      });
      expect(companionClient.syncBookingPaymentStatus).toHaveBeenCalledWith('bk-rretry-1', 'refunded');
      expect(prisma.customerTransaction.count).toHaveBeenCalledWith({
        where: {
          description: { contains: '[REFUND REQUIRED]' },
          status: { in: ['pending', 'completed'] },
        },
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('rejects refund.processed webhooks with mismatched refund amount against ledger', async () => {
    process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_test_refund';
    const tx: any = {
      customerTransaction: {
        findFirst: jest.fn().mockResolvedValue({ id: 'tx-rf', bookingId: 'bk-rf', customerId: 'cust-1', amount: 2394, status: 'pending' }),
        updateMany: jest.fn(),
      },
      customerBooking: { updateMany: jest.fn() },
      customerWallet: { updateMany: jest.fn() },
    };
    const prisma: any = {
      customerRazorpayOrder: {
        findFirst: jest.fn().mockResolvedValue({ orderId: 'o-rf', bookingId: 'bk-rf', amount: 3192, isTestMode: true }),
      },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const rawBody = JSON.stringify({
      event: 'refund.processed',
      payload: {
        refund: {
          entity: { id: 'rfnd_bad_amt', payment_id: 'pay_rf', amount: 100000, notes: { bookingId: 'bk-rf' } },
        },
      },
    });
    const sig = crypto.createHmac('sha256', 'whsec_test_refund').update(rawBody).digest('hex');
    const service = new PaymentService(prisma);
    await expect(service.handleWebhook(sig, rawBody)).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.customerBooking.updateMany).not.toHaveBeenCalled();
  });

  it('keeps booking paymentStatus intact and marks refundStatus=partial on partial refund webhook', async () => {
    process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_test_partial';
    const tx: any = {
      customerTransaction: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'tx-rf-part',
          bookingId: 'bk-part',
          customerId: 'cust-1',
          amount: 2394,
          status: 'pending',
        }),
        findMany: jest.fn().mockResolvedValue([
          { id: 'tx-rf-part', amount: 2394, status: 'completed', referenceId: 'rfnd_part_1' },
        ]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customerBooking: {
        findUnique: jest.fn().mockResolvedValue({
          totalAmount: 3192,
          refundId: null,
          paymentStatus: 'completed',
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customerRazorpayOrder: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customerWallet: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const prisma: any = {
      customerRazorpayOrder: {
        findFirst: jest.fn().mockResolvedValue({ orderId: 'o-part', bookingId: 'bk-part', amount: 3192, isTestMode: true }),
      },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const companionClient = { syncBookingPaymentStatus: jest.fn().mockResolvedValue(undefined) };
    const rawBody = JSON.stringify({
      event: 'refund.processed',
      payload: {
        refund: {
          entity: { id: 'rfnd_part_1', payment_id: 'pay_part_1', amount: 239400, notes: { bookingId: 'bk-part' } },
        },
      },
    });
    const sig = crypto.createHmac('sha256', 'whsec_test_partial').update(rawBody).digest('hex');
    const service = new PaymentService(prisma, companionClient as any);
    const res = await service.handleWebhook(sig, rawBody);

    expect(res).toMatchObject({ received: true, isFullyRefunded: false, refundStatus: 'partial' });
    expect(tx.customerRazorpayOrder.updateMany).toHaveBeenCalledWith({
      where: { paymentId: 'pay_part_1' },
      data: { refundId: 'rfnd_part_1' },
    });
    const bookingPatch = tx.customerBooking.updateMany.mock.calls[0][0].data;
    expect(bookingPatch.refundStatus).toBe('partial');
    expect(bookingPatch.paymentStatus).toBeUndefined();
    expect(bookingPatch.refundAmount).toBe(2394);
    expect(companionClient.syncBookingPaymentStatus).not.toHaveBeenCalled();
  });

});
