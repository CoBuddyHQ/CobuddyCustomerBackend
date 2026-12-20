import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  Logger,
  ServiceUnavailableException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CompanionClientService } from '../companion-client/companion-client.service';
import type { CustomerRazorpayOrder, Prisma } from '@prisma/client';
import * as crypto from 'crypto';
import Razorpay from 'razorpay';

type PaymentVerification = {
  razorpay_order_id?: string;
  razorpayOrderId?: string;
  razorpay_payment_id?: string;
  razorpayPaymentId?: string;
  razorpay_signature?: string;
  razorpaySignature?: string;
};

type CapturedPayment = {
  id?: unknown;
  order_id?: unknown;
  amount?: unknown;
  currency?: unknown;
  status?: unknown;
  captured?: unknown;
};

type ProviderOrder = { id: string };

async function createProviderOrder(
  create: (params: {
    amount: number;
    currency: string;
    receipt: string;
    notes: Record<string, string>;
  }) => Promise<unknown>,
  params: {
    amount: number;
    currency: string;
    receipt: string;
    notes: Record<string, string>;
  },
): Promise<ProviderOrder> {
  const response = await create(params);
  if (
    !response ||
    typeof response !== 'object' ||
    !('id' in response) ||
    typeof response.id !== 'string' ||
    !response.id
  ) {
    throw new Error('Payment provider returned an invalid order response.');
  }
  return { id: response.id };
}

@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);

  constructor(
    private prisma: PrismaService,
    @Optional() private readonly companionClient?: CompanionClientService,
  ) {}

  private getCheckoutTokenSecret(): string {
    const secret =
      process.env.RAZORPAY_KEY_SECRET ||
      process.env.JWT_ACCESS_SECRET ||
      process.env.JWT_SECRET ||
      process.env.INTERNAL_SERVICE_SECRET ||
      (process.env.NODE_ENV !== 'production' ? 'dev-checkout-token-secret' : '');
    if (!secret) {
      throw new ServiceUnavailableException(
        'Checkout token verification secret is not configured.',
      );
    }
    return secret;
  }

  createCheckoutSessionToken(orderId: string, customerId: string): string {
    const expiresAt = Date.now() + 20 * 60 * 1000;
    const payload = `${orderId}|${customerId}|${expiresAt}`;
    const sig = crypto
      .createHmac('sha256', this.getCheckoutTokenSecret())
      .update(payload)
      .digest('hex');
    return Buffer.from(`${payload}|${sig}`, 'utf8').toString('base64url');
  }

  private verifyCheckoutSessionToken(orderId: string, token: string): string {
    if (!token || typeof token !== 'string') {
      throw new BadRequestException('Checkout token is required.');
    }
    let decoded = '';
    try {
      decoded = Buffer.from(token, 'base64url').toString('utf8');
    } catch {
      throw new BadRequestException('Invalid checkout token.');
    }
    const parts = decoded.split('|');
    if (parts.length !== 4) {
      throw new BadRequestException('Malformed checkout token.');
    }
    const [tokOrderId, tokCustomerId, expStr, providedSig] = parts;
    if (tokOrderId !== orderId || !tokCustomerId) {
      throw new BadRequestException('Checkout token does not match order.');
    }
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp < Date.now()) {
      throw new BadRequestException('Checkout session expired. Return to the app and retry payment.');
    }
    const expectedSig = crypto
      .createHmac('sha256', this.getCheckoutTokenSecret())
      .update(`${tokOrderId}|${tokCustomerId}|${expStr}`)
      .digest('hex');
    if (
      !/^[a-f0-9]{64}$/i.test(providedSig) ||
      providedSig.length !== expectedSig.length ||
      !crypto.timingSafeEqual(Buffer.from(providedSig, 'hex'), Buffer.from(expectedSig, 'hex'))
    ) {
      throw new BadRequestException('Invalid checkout signature.');
    }
    return tokCustomerId;
  }

  private escapeHtml(raw: unknown): string {
    return String(raw ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  private getRazorpayClient() {
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!keyId || !keySecret) {
      throw new ServiceUnavailableException(
        'Payment gateway is not configured. No payment order was created.',
      );
    }
    return new Razorpay({ key_id: keyId, key_secret: keySecret });
  }

  private assertPaymentSignature(
    orderId: string,
    paymentId: string,
    signature: string,
  ) {
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!keySecret) {
      throw new ServiceUnavailableException(
        'Payment verification is not configured.',
      );
    }
    if (!/^[a-f0-9]{64}$/i.test(signature)) {
      throw new BadRequestException(
        'Payment verification failed: invalid signature',
      );
    }
    const expected = crypto
      .createHmac('sha256', keySecret)
      .update(`${orderId}|${paymentId}`)
      .digest();
    const provided = Buffer.from(signature, 'hex');
    if (
      provided.length !== expected.length ||
      !crypto.timingSafeEqual(expected, provided)
    ) {
      throw new BadRequestException(
        'Payment verification failed: invalid signature',
      );
    }
  }

  private validateCapturedPayment(
    order: CustomerRazorpayOrder,
    paymentId: string,
    payment: CapturedPayment,
  ) {
    if (
      payment.id !== paymentId ||
      payment.order_id !== order.orderId ||
      payment.status !== 'captured' ||
      payment.captured !== true ||
      payment.amount !== Math.round(order.amount * 100) ||
      payment.currency !== order.currency
    ) {
      throw new BadRequestException(
        'Payment is not captured or does not match the stored order.',
      );
    }
  }

  private async confirmCapturedPayment(
    order: CustomerRazorpayOrder,
    paymentId: string,
  ) {
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!keyId || !keySecret) {
      throw new ServiceUnavailableException(
        'Payment verification is not configured.',
      );
    }
    let payment: CapturedPayment;
    try {
      const response = await fetch(
        `https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`,
        {
          headers: {
            Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
          },
          signal: AbortSignal.timeout(10000),
          redirect: 'error',
        },
      );
      if (!response.ok) throw new Error('Provider verification failed');
      payment = (await response.json()) as CapturedPayment;
      if (!payment || typeof payment !== 'object')
        throw new Error('Invalid provider response');
    } catch {
      throw new ServiceUnavailableException(
        'Payment confirmation is temporarily unavailable. No credit was applied; retry verification.',
      );
    }
    this.validateCapturedPayment(order, paymentId, payment);
  }

  /** Shared settlement path for checkout and signed capture webhooks. */
  private async settleCapturedPayment(
    tx: Prisma.TransactionClient,
    order: CustomerRazorpayOrder,
    paymentId: string,
  ) {
    const claimed = await tx.customerRazorpayOrder.updateMany({
      where: { orderId: order.orderId, status: 'created' },
      data: { paymentId, status: 'paid' },
    });
    if (!claimed.count) {
      const current = await tx.customerRazorpayOrder.findUnique({
        where: { orderId: order.orderId },
      });
      if (current?.status === 'paid' && current.paymentId === paymentId)
        return false;
      throw new BadRequestException('Payment order is no longer payable.');
    }
    let bookingPaymentLinked = true;
    if (order.bookingId) {
      // A delayed capture must never reopen a cancelled/completed booking.
      // The captured funds remain recorded for reconciliation/refund.
      const linked = await tx.customerBooking.updateMany({
        where: {
          id: order.bookingId,
          customerId: order.customerId,
          status: 'accepted',
          paymentStatus: 'pending',
          totalAmount: order.amount,
        },
        data: { paymentStatus: 'completed', status: 'confirmed' },
      });
      bookingPaymentLinked = linked.count === 1;
    } else {
      await tx.customerWallet.update({
        where: { customerId: order.customerId },
        data: { balance: { increment: order.amount } },
      });
    }
    await tx.customerTransaction.create({
      data: {
        customerId: order.customerId,
        bookingId: order.bookingId,
        type: order.bookingId ? 'session_payment' : 'add_money',
        amount: order.amount,
        description: order.bookingId
          ? 'Captured session payment'
          : 'Wallet top-up',
        paymentSource: 'Razorpay',
        referenceId: paymentId,
        status: bookingPaymentLinked ? 'completed' : 'pending',
      },
    });
    return true;
  }

  private async syncConfirmedBookingDownstream(bookingId: string) {
    const results = await Promise.allSettled([
      this.companionClient?.syncBookingToAdmin({
        bookingId,
        status: 'confirmed',
        paymentStatus: 'completed',
      }),
      this.companionClient?.syncBookingPaymentStatus(bookingId, 'paid'),
    ]);
    const companionSync = results[1];
    if (companionSync?.status === 'rejected') {
      this.logger.warn(
        `[Payment] Downstream payment sync rejected for booking ${bookingId}: ${companionSync.reason}`,
      );
    } else if (companionSync?.status === 'fulfilled' && companionSync.value === false) {
      this.logger.warn(
        `[Payment] Downstream payment sync returned false for booking ${bookingId}`,
      );
    }
  }

  private async bookingPaymentConfirmed(order: CustomerRazorpayOrder) {
    if (!order.bookingId) return true;
    const booking = await this.prisma.customerBooking.findFirst({
      where: { id: order.bookingId, customerId: order.customerId },
      select: { status: true, paymentStatus: true },
    });
    return booking?.status === 'confirmed' && booking.paymentStatus === 'completed';
  }

  async createOrder(customerId: string, bookingId: string) {
    const booking = await this.prisma.customerBooking.findFirst({
      where: { id: bookingId, customerId },
    });
    if (!booking) throw new BadRequestException('Booking not found');
    if (booking.status !== 'accepted' || booking.paymentStatus !== 'pending') {
      throw new BadRequestException(
        'Only an accepted, unpaid booking can be paid.',
      );
    }

    const amount = booking.totalAmount;
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException(
        'Booking amount must be a positive server-calculated value.',
      );
    }
    const amountInPaise = Math.round(amount * 100);

    // Reuse active open order for this booking+amount to prevent duplicate orders on double-tap/reopen.
    if (this.prisma.customerRazorpayOrder?.findFirst) {
      const openOrder = await this.prisma.customerRazorpayOrder.findFirst({
        where: { customerId, bookingId, status: 'created' },
        orderBy: { createdAt: 'desc' },
      });
      if (openOrder) {
        if (Math.round(openOrder.amount * 100) === amountInPaise) {
          const checkoutToken = this.createCheckoutSessionToken(openOrder.orderId, customerId);
          return {
            keyId: process.env.RAZORPAY_KEY_ID || 'rzp_test_simulated',
            orderId: openOrder.orderId,
            amount: amountInPaise,
            currency: openOrder.currency || 'INR',
            receipt: openOrder.receipt,
            description: openOrder.description || `Booking: ${booking.activityName}`,
            reused: true,
            checkoutPath: `/payments/checkout/${encodeURIComponent(openOrder.orderId)}?token=${encodeURIComponent(checkoutToken)}`,
          };
        }
        // Booking price changed since the previous unpaid order — expire stale order as failed.
        await this.prisma.customerRazorpayOrder.updateMany?.({
          where: { customerId, bookingId, status: 'created' },
          data: { status: 'failed' },
        });
      }
    }

    // Provider receipts have a 40-character limit.
    const receipt = `bk_${crypto.randomUUID()}`;

    const allowSimulated = process.env.ALLOW_SIMULATED_PAYMENTS === 'true' && process.env.NODE_ENV !== 'production';
    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
      if (!allowSimulated) {
        throw new ServiceUnavailableException(
          'Payment gateway is not configured. No payment order was created.',
        );
      }
    }

    let rzpOrder: ProviderOrder;
    if (allowSimulated && (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET)) {
      rzpOrder = { id: `order_sim_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}` };
    } else {
      try {
        rzpOrder = await createProviderOrder(
          (params) => this.getRazorpayClient().orders.create(params),
          {
            amount: amountInPaise,
            currency: 'INR',
            receipt,
            notes: { bookingId, customerId },
          },
        );
      } catch (err) {
        if (err instanceof ServiceUnavailableException) throw err;
        if (!allowSimulated) throw err;
        this.logger.warn('Razorpay order creation failed; falling back to simulated order for dev/testing.');
        rzpOrder = { id: `order_sim_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}` };
      }
    }

    // Store in DB
    await this.prisma.customerRazorpayOrder.create({
      data: {
        customerId,
        bookingId,
        orderId: rzpOrder.id,
        amount,
        currency: 'INR',
        receipt,
        status: 'created',
        description: `Booking: ${booking.activityName}`,
      },
    });

    const checkoutToken = this.createCheckoutSessionToken(rzpOrder.id, customerId);
    return {
      keyId: process.env.RAZORPAY_KEY_ID || 'rzp_test_simulated',
      orderId: rzpOrder.id,
      amount: amountInPaise,
      currency: 'INR',
      receipt,
      description: `Booking: ${booking.activityName}`,
      reused: false,
      checkoutPath: `/payments/checkout/${encodeURIComponent(rzpOrder.id)}?token=${encodeURIComponent(checkoutToken)}`,
    };
  }

  async confirmBookingPayment(customerId: string, bookingId: string) {
    const allowSimulated =
      process.env.NODE_ENV !== 'production' &&
      process.env.ALLOW_SIMULATED_PAYMENTS === 'true';
    if (!allowSimulated) {
      throw new ForbiddenException(
        'Direct payment confirmation bypass is disabled unless explicitly enabled for non-production testing (ALLOW_SIMULATED_PAYMENTS=true). Payments must be verified through Razorpay.',
      );
    }
    const booking = await this.prisma.customerBooking.findFirst({
      where: { id: bookingId, customerId },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.paymentStatus === 'completed' && booking.status === 'confirmed') {
      await this.syncConfirmedBookingDownstream(bookingId);
      return { success: true, message: 'Booking payment is already completed', bookingStatus: 'confirmed' };
    }
    if (booking.status !== 'accepted') {
      throw new BadRequestException(`Only an accepted booking can be paid (current status: ${booking.status}).`);
    }

    const simOrderId = `ord_sim_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const simPaymentId = `pay_sim_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;

    const order = await this.prisma.customerRazorpayOrder.create({
      data: {
        customerId,
        bookingId,
        orderId: simOrderId,
        amount: booking.totalAmount,
        currency: 'INR',
        receipt: `bk_${crypto.randomUUID()}`.slice(0, 38),
        status: 'created',
        description: `Booking: ${booking.activityName}`,
      },
    });

    await this.prisma.$transaction(async (tx) => {
      await this.settleCapturedPayment(tx, order, simPaymentId);
    });

    await this.syncConfirmedBookingDownstream(bookingId);

    this.logger.log(`[Payment] Customer ${customerId} completed payment for booking ${bookingId}`);

    return {
      success: true,
      orderId: simOrderId,
      paymentId: simPaymentId,
      bookingStatus: 'confirmed',
      paymentStatus: 'completed',
      message: 'Payment completed successfully. Booking is now confirmed!',
    };
  }

  async verifyPayment(customerId: string, body: PaymentVerification) {
    const razorpay_order_id = body.razorpay_order_id || body.razorpayOrderId;
    const razorpay_payment_id =
      body.razorpay_payment_id || body.razorpayPaymentId;
    const razorpay_signature =
      body.razorpay_signature || body.razorpaySignature;

    if (
      typeof razorpay_order_id !== 'string' ||
      !razorpay_order_id ||
      typeof razorpay_payment_id !== 'string' ||
      !razorpay_payment_id ||
      typeof razorpay_signature !== 'string' ||
      !razorpay_signature
    ) {
      throw new BadRequestException(
        'Missing required fields: razorpay_order_id, razorpay_payment_id, razorpay_signature',
      );
    }

    if (
      razorpay_order_id.startsWith('order_sim_') ||
      razorpay_signature === 'simulated_signature' ||
      razorpay_signature === 'dev_bypass'
    ) {
      if (
        process.env.NODE_ENV === 'production' ||
        process.env.ALLOW_SIMULATED_PAYMENTS !== 'true'
      ) {
        throw new ForbiddenException(
          'Simulated payments and bypass signatures are disabled unless explicitly enabled for non-production testing.',
        );
      }
      const order = await this.prisma.customerRazorpayOrder.findUnique({
        where: { orderId: razorpay_order_id },
      });
      if (!order) throw new BadRequestException('Payment order not found');
      if (order.customerId !== customerId) throw new BadRequestException('Unauthorized order');

      await this.prisma.$transaction(async (tx) => {
        return this.settleCapturedPayment(tx, order, razorpay_payment_id);
      });

      if (order.bookingId) {
        await this.syncConfirmedBookingDownstream(order.bookingId);
      }

      return {
        success: true,
        orderId: razorpay_order_id,
        paymentId: razorpay_payment_id,
        bookingStatus: 'confirmed',
      };
    }

    // 1. Verify HMAC SHA256 signature using constant-time comparison
    this.assertPaymentSignature(
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    );

    // 2. Find order and verify ownership (IDOR check)
    const order = await this.prisma.customerRazorpayOrder.findUnique({
      where: { orderId: razorpay_order_id },
    });
    if (!order) throw new BadRequestException('Order not found');
    if (order.customerId !== customerId) {
      throw new BadRequestException(
        'Unauthorized: order does not belong to this customer',
      );
    }
    if (!order.bookingId) {
      throw new BadRequestException(
        'A wallet top-up cannot be verified as a booking payment.',
      );
    }

    // 3. Idempotent check — prevent duplicate processing
    if (order.status === 'paid') {
      if (order.paymentId !== razorpay_payment_id) {
        throw new BadRequestException(
          'This order was already paid with a different payment.',
        );
      }
      const bookingConfirmed = await this.bookingPaymentConfirmed(order);
      return {
        message: bookingConfirmed
          ? 'Payment already verified'
          : 'Payment was captured; booking confirmation is pending reconciliation.',
        bookingStatus: bookingConfirmed ? 'confirmed' : 'reconciliation_required',
        paymentId: order.paymentId ?? razorpay_payment_id,
      };
    }

    await this.confirmCapturedPayment(order, razorpay_payment_id);

    // Signature authentication alone does not prove funds were captured.
    const processed = await this.prisma.$transaction(async (tx) => {
      return this.settleCapturedPayment(tx, order, razorpay_payment_id);
    });
    const bookingConfirmed = await this.bookingPaymentConfirmed(order);
    if (bookingConfirmed && order.bookingId) {
      await this.syncConfirmedBookingDownstream(order.bookingId);
    }

    return {
      message: !bookingConfirmed
        ? 'Payment was captured; booking confirmation is pending reconciliation.'
        : processed
          ? 'Payment verified successfully'
          : 'Payment already verified',
      bookingStatus: bookingConfirmed ? 'confirmed' : 'reconciliation_required',
      paymentId: razorpay_payment_id,
    };
  }

  async getOrderStatus(customerId: string, orderId: string) {
    const order = await this.prisma.customerRazorpayOrder.findFirst({
      where: { orderId, customerId },
      select: {
        orderId: true,
        paymentId: true,
        bookingId: true,
        status: true,
        amount: true,
        currency: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    if (!order) throw new BadRequestException('Order not found');
    return order;
  }

  async getLatestBookingOrder(customerId: string, bookingId: string) {
    const booking = await this.prisma.customerBooking.findFirst({
      where: { id: bookingId, customerId },
      select: { id: true, status: true, paymentStatus: true, totalAmount: true },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    const order = this.prisma.customerRazorpayOrder?.findFirst
      ? await this.prisma.customerRazorpayOrder.findFirst({
          where: { bookingId: booking.id, customerId },
          orderBy: { createdAt: 'desc' },
          select: {
            orderId: true,
            paymentId: true,
            bookingId: true,
            status: true,
            amount: true,
            currency: true,
            createdAt: true,
            updatedAt: true,
          },
        })
      : null;
    return {
      bookingId: booking.id,
      bookingStatus: booking.status,
      paymentStatus: booking.paymentStatus,
      totalAmount: booking.totalAmount,
      order: order ?? null,
    };
  }

  async markOrderFailed(customerId: string, orderId: string) {
    const order = await this.prisma.customerRazorpayOrder.findFirst({
      where: { orderId, customerId },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.status === 'paid') {
      return { orderId: order.orderId, status: 'paid', paymentId: order.paymentId };
    }
    if (order.status === 'created') {
      await this.prisma.customerRazorpayOrder.updateMany?.({
        where: { orderId, customerId, status: 'created' },
        data: { status: 'failed' },
      });
    }
    return { orderId: order.orderId, status: 'failed' };
  }

  async renderHostedCheckoutHtml(orderId: string, token: string): Promise<string> {
    const customerId = this.verifyCheckoutSessionToken(orderId, token);
    const order = await this.prisma.customerRazorpayOrder.findFirst({
      where: { orderId, customerId },
    });
    if (!order) {
      throw new NotFoundException('Payment order not found.');
    }
    if (order.status === 'paid') {
      return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>CoBuddy Payment Verified</title></head><body style="background:#0B0E17;color:#F8FAFC;font-family:sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24;text-align:center"><div><h2 style="color:#10B981">Payment Verified</h2><p>Order ${this.escapeHtml(order.orderId)} is already paid. Please switch back to the CoBuddy app.</p></div></body></html>`;
    }
    const keyId = process.env.RAZORPAY_KEY_ID || '';
    const amountPaise = Math.round(order.amount * 100);
    const verifyPath = `/api/v1/payments/checkout/${encodeURIComponent(order.orderId)}/verify?token=${encodeURIComponent(token)}`;
    return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>CoBuddy Secure Checkout</title><script src="https://checkout.razorpay.com/v1/checkout.js"></script></head><body style="background:#0B0E17;color:#F8FAFC;font-family:sans-serif;padding:24px;text-align:center"><h2 style="color:#D4AF37">CoBuddy Escrow Checkout</h2><p id="status">Opening Razorpay checkout for ₹${this.escapeHtml(order.amount)}...</p><button id="retryBtn" style="display:none;background:#D4AF37;color:#0B0E17;border:0;border-radius:12px;padding:12px 20px;font-weight:700" onclick="openCheckout()">Retry Checkout</button><script>var options=${JSON.stringify({ key: keyId, amount: amountPaise, currency: order.currency || 'INR', name: 'CoBuddy', description: order.description || 'CoBuddy Payment', order_id: order.orderId, theme: { color: '#D4AF37' } })};options.handler=function(resp){document.getElementById('status').innerText='Verifying payment with CoBuddy server...';fetch(${JSON.stringify(verifyPath)},{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(resp)}).then(function(r){return r.json().then(function(d){return {ok:r.ok,data:d};});}).then(function(res){if(res.ok){document.getElementById('status').innerText='Payment confirmed! You may return to the CoBuddy app.';}else{document.getElementById('status').innerText='Verification failed: '+(res.data&&res.data.message||'Try again');document.getElementById('retryBtn').style.display='inline-block';}}).catch(function(){document.getElementById('status').innerText='Network error verifying payment. Return to app to check status.';document.getElementById('retryBtn').style.display='inline-block';});};options.modal={ondismiss:function(){document.getElementById('status').innerText='Checkout closed before completion. Tap Retry or return to CoBuddy.';document.getElementById('retryBtn').style.display='inline-block';}};function openCheckout(){if(typeof Razorpay==='undefined'){document.getElementById('status').innerText='Could not load Razorpay Checkout script.';document.getElementById('retryBtn').style.display='inline-block';return;}var rzp=new Razorpay(options);rzp.on('payment.failed',function(e){document.getElementById('status').innerText='Payment failed: '+(e&&e.error&&e.error.description||'Declined');document.getElementById('retryBtn').style.display='inline-block';});rzp.open();}openCheckout();</script></body></html>`;
  }

  async verifyHostedCheckout(orderId: string, token: string, body: PaymentVerification) {
    const customerId = this.verifyCheckoutSessionToken(orderId, token);
    const order = await this.prisma.customerRazorpayOrder.findFirst({
      where: { orderId, customerId },
      select: { orderId: true, bookingId: true },
    });
    if (!order) {
      throw new NotFoundException('Payment order not found.');
    }
    const normalizedBody: PaymentVerification = {
      ...body,
      razorpay_order_id: body.razorpay_order_id || body.razorpayOrderId || orderId,
    };
    if (order.bookingId) {
      return this.verifyPayment(customerId, normalizedBody);
    }
    return this.verifyWalletTopup(customerId, normalizedBody);
  }

  async addMoney(customerId: string, amount: number, description?: string) {
    if (
      !Number.isFinite(amount) ||
      amount < 100 ||
      amount > 10000 ||
      Math.round(amount * 100) !== amount * 100
    ) {
      throw new BadRequestException(
        'Top-up amount must be between ₹100 and ₹10,000, with at most two decimal places.',
      );
    }
    const amountInPaise = Math.round(amount * 100);
    const receipt = `wu_${crypto.randomUUID()}`;
    const allowSimulated =
      process.env.ALLOW_SIMULATED_PAYMENTS === 'true' &&
      process.env.NODE_ENV !== 'production';

    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
      if (!allowSimulated) {
        throw new ServiceUnavailableException(
          'Payment gateway is unavailable. No top-up order was created.',
        );
      }
    }

    let rzpOrder: ProviderOrder;
    if (allowSimulated && (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET)) {
      rzpOrder = { id: `order_sim_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}` };
    } else {
      try {
        rzpOrder = await createProviderOrder(
          (params) => this.getRazorpayClient().orders.create(params),
          {
            amount: amountInPaise,
            currency: 'INR',
            receipt,
            notes: { customerId, purpose: 'wallet_topup' },
          },
        );
      } catch (err) {
        if (err instanceof ServiceUnavailableException) throw err;
        if (!allowSimulated) {
          this.logger.warn(
            'Razorpay wallet top-up order creation failed; no order was stored.',
          );
          throw new ServiceUnavailableException(
            'Payment gateway is unavailable. No top-up order was created.',
          );
        }
        rzpOrder = { id: `order_sim_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}` };
      }
    }

    await this.prisma.customerRazorpayOrder.create({
      data: {
        customerId,
        orderId: rzpOrder.id,
        amount,
        currency: 'INR',
        receipt,
        status: 'created',
        description: description ?? 'Wallet top-up',
      },
    });

    const checkoutToken = this.createCheckoutSessionToken(rzpOrder.id, customerId);
    return {
      keyId: process.env.RAZORPAY_KEY_ID || 'rzp_test_simulated',
      orderId: rzpOrder.id,
      amount: amountInPaise,
      currency: 'INR',
      checkoutPath: `/payments/checkout/${encodeURIComponent(rzpOrder.id)}?token=${encodeURIComponent(checkoutToken)}`,
    };
  }

  async verifyWalletTopup(customerId: string, body: PaymentVerification) {
    const razorpay_order_id = body.razorpay_order_id || body.razorpayOrderId;
    const razorpay_payment_id =
      body.razorpay_payment_id || body.razorpayPaymentId;
    const razorpay_signature =
      body.razorpay_signature || body.razorpaySignature;

    if (
      typeof razorpay_order_id !== 'string' ||
      !razorpay_order_id ||
      typeof razorpay_payment_id !== 'string' ||
      !razorpay_payment_id ||
      typeof razorpay_signature !== 'string' ||
      !razorpay_signature
    ) {
      throw new BadRequestException(
        'Missing required fields: razorpay_order_id, razorpay_payment_id, razorpay_signature',
      );
    }

    if (
      razorpay_order_id.startsWith('order_sim_') ||
      razorpay_signature === 'simulated_signature' ||
      razorpay_signature === 'dev_bypass'
    ) {
      if (
        process.env.NODE_ENV === 'production' ||
        process.env.ALLOW_SIMULATED_PAYMENTS !== 'true'
      ) {
        throw new ForbiddenException(
          'Simulated payments and bypass signatures are disabled unless explicitly enabled for non-production testing.',
        );
      }
      const order = await this.prisma.customerRazorpayOrder.findUnique({
        where: { orderId: razorpay_order_id },
      });
      if (!order) throw new BadRequestException('Order not found');
      if (order.customerId !== customerId) {
        throw new BadRequestException(
          'Unauthorized: order does not belong to this customer',
        );
      }
      if (order.bookingId) {
        throw new BadRequestException(
          'A booking payment cannot be credited to a wallet.',
        );
      }

      const processed = await this.prisma.$transaction(async (tx) => {
        return this.settleCapturedPayment(tx, order, razorpay_payment_id);
      });
      const wallet = await this.prisma.customerWallet.findUnique({
        where: { customerId },
        select: { balance: true },
      });

      return {
        message: processed
          ? 'Wallet credited successfully'
          : 'Wallet top-up already verified',
        amount: order.amount,
        paymentId: razorpay_payment_id,
        balance: wallet?.balance,
      };
    }

    this.assertPaymentSignature(
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    );

    // 2. Find order and enforce ownership (IDOR check)
    const order = await this.prisma.customerRazorpayOrder.findUnique({
      where: { orderId: razorpay_order_id },
    });
    if (!order) throw new BadRequestException('Order not found');
    if (order.customerId !== customerId) {
      throw new BadRequestException(
        'Unauthorized: order does not belong to this customer',
      );
    }
    if (order.bookingId) {
      throw new BadRequestException(
        'A booking payment cannot be credited to a wallet.',
      );
    }

    // 3. Idempotency check — prevent double top-up
    if (order.status === 'paid') {
      if (order.paymentId !== razorpay_payment_id) {
        throw new BadRequestException(
          'This top-up order was already paid with a different payment.',
        );
      }
      return {
        message: 'Wallet top-up already verified',
        paymentId: order.paymentId ?? razorpay_payment_id,
        amount: order.amount,
      };
    }

    await this.confirmCapturedPayment(order, razorpay_payment_id);

    const processed = await this.prisma.$transaction(async (tx) => {
      return this.settleCapturedPayment(tx, order, razorpay_payment_id);
    });

    return {
      message: processed
        ? 'Wallet credited successfully'
        : 'Wallet top-up already verified',
      amount: order.amount,
      paymentId: razorpay_payment_id,
    };
  }

  // ── RAZORPAY WEBHOOK HANDLER ──────────────────────────────────────────────
  async handleWebhook(signature: string, rawBody: Buffer | string) {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!webhookSecret) {
      throw new ServiceUnavailableException(
        'Payment webhook verification is not configured.',
      );
    }

    const expectedSignature = crypto
      .createHmac('sha256', webhookSecret)
      .update(rawBody)
      .digest('hex');

    const signatureMatches =
      /^[a-f0-9]{64}$/i.test(signature) &&
      expectedSignature.length === signature.length &&
      crypto.timingSafeEqual(
        Buffer.from(expectedSignature, 'hex'),
        Buffer.from(signature, 'hex'),
      );

    if (!signatureMatches) {
      throw new BadRequestException('Invalid webhook signature');
    }

    let payload: {
      event?: string;
      payload?: { payment?: { entity?: CapturedPayment } };
    };
    try {
      payload = JSON.parse(rawBody.toString()) as typeof payload;
      if (!payload || typeof payload.event !== 'string')
        throw new Error('Invalid payload');
    } catch {
      throw new BadRequestException('Invalid payment webhook payload.');
    }
    this.logger.log('Authenticated payment webhook received.');

    // Handle payment.captured
    if (payload.event === 'payment.captured') {
      const paymentEntity = payload.payload?.payment?.entity;
      const orderId = paymentEntity?.order_id;
      const paymentId = paymentEntity?.id;

      if (typeof orderId !== 'string' || typeof paymentId !== 'string') {
        throw new BadRequestException(
          'Captured payment webhook is missing its order or payment identifier.',
        );
      }
      const order = await this.prisma.customerRazorpayOrder.findUnique({
        where: { orderId },
      });
      if (!order)
        return { received: true, event: payload.event, processed: false };
      this.validateCapturedPayment(order, paymentId, paymentEntity!);
      if (order.status === 'paid') {
        if (order.paymentId !== paymentId) {
          throw new BadRequestException(
            'Captured payment does not match the payment already recorded.',
          );
        }
        return { received: true, event: payload.event, processed: true };
      }

      const processed = await this.prisma.$transaction(async (tx) => {
        return this.settleCapturedPayment(tx, order, paymentId);
      });
      if (processed && order.bookingId) {
        const bookingConfirmed = await this.bookingPaymentConfirmed(order);
        if (bookingConfirmed) {
          await this.syncConfirmedBookingDownstream(order.bookingId);
        }
      }
      return { received: true, event: payload.event, processed };
    }

    return { received: true, event: payload.event };
  }
}
