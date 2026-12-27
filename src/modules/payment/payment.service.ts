import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
  ForbiddenException,
  Logger,
  ServiceUnavailableException,
  Optional,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';
import { bookingPaymentWindow } from '../booking/booking-policy.util';
import { CompanionClientService } from '../companion-client/companion-client.service';
import { SessionExtensionService } from '../session/session-extension.service';
import type { CustomerRazorpayOrder, Prisma } from '@prisma/client';
import * as crypto from 'crypto';
import Razorpay from 'razorpay';
import {
  lookupAndSafelyIssueRazorpayRefund,
  resolveRefundPolicyVersion,
  toPaise,
} from './refund-policy.util';

export const TEST_MODE_BANNER = 'TEST MODE – NO REAL CHARGE';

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
  method?: unknown;
  error_code?: unknown;
  error_description?: unknown;
};

type ProviderOrder = { id: string };

const PROVIDER_CREATE_TIMEOUT_MS = 12000;
const SANDBOX_TEST_PREFILL = Object.freeze({
  name: 'KoBuddy Sandbox',
  contact: '+919000090000',
  email: 'sandbox-qa@example.com',
});

function normalizeE164Phone(phone?: string | null): string | undefined {
  if (!phone) return undefined;
  const trimmed = String(phone).trim();
  const digits = trimmed.replace(/\D+/g, '');
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  if (trimmed.startsWith('+') && digits.length >= 8 && digits.length <= 15) {
    return `+${digits}`;
  }
  return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : undefined;
}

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
  timeoutMs = PROVIDER_CREATE_TIMEOUT_MS,
): Promise<ProviderOrder> {
  let timer: NodeJS.Timeout | undefined;
  const response = await Promise.race([
    create(params),
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new ServiceUnavailableException(
              'Payment provider timed out while creating order. Check payment status before retrying.',
            ),
          ),
        timeoutMs,
      );
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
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
  private readonly createOrderLocks = new Map<string, Promise<any>>();
  private readonly createExtensionOrderLocks = new Map<string, Promise<any>>();
  private refundReconcileRunning = false;

  constructor(
    private prisma: PrismaService,
    @Optional() private readonly companionClient?: CompanionClientService,
    @Optional()
    @Inject(forwardRef(() => SessionExtensionService))
    private readonly sessionExtensionService?: SessionExtensionService,
  ) {}

  private getGatewayMode(): {
    keyId: string;
    keySecret: string;
    isTestMode: boolean;
    mode: 'test' | 'live';
  } {
    const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
    const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
    if (!keyId || !keySecret) {
      throw new ServiceUnavailableException(
        'Payment gateway is not configured. Configure Razorpay Test Mode credentials on the backend.',
      );
    }
    const isLiveKey = keyId.startsWith('rzp_live_');
    const isTestKey = keyId.startsWith('rzp_test_');
    const allowLive =
      process.env.ALLOW_LIVE_PAYMENTS === 'true' &&
      process.env.NODE_ENV === 'production';

    if (isLiveKey && !allowLive) {
      throw new ServiceUnavailableException(
        'Live Razorpay keys are blocked in Test Mode. Use rzp_test_ credentials.',
      );
    }
    if (!isTestKey && !isLiveKey && process.env.NODE_ENV === 'production') {
      throw new ServiceUnavailableException(
        'Invalid Razorpay key prefix configured on the backend.',
      );
    }
    const isTestMode = isTestKey || !isLiveKey;
    return {
      keyId,
      keySecret,
      isTestMode,
      mode: isTestMode ? 'test' : 'live',
    };
  }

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
      throw new BadRequestException(
        'Checkout session expired. Return to the app and retry payment.',
      );
    }
    const expectedSig = crypto
      .createHmac('sha256', this.getCheckoutTokenSecret())
      .update(`${tokOrderId}|${tokCustomerId}|${expStr}`)
      .digest('hex');
    if (
      !/^[a-f0-9]{64}$/i.test(providedSig) ||
      providedSig.length !== expectedSig.length ||
      !crypto.timingSafeEqual(
        Buffer.from(providedSig, 'hex'),
        Buffer.from(expectedSig, 'hex'),
      )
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

  private rejectBypassPayload(orderId: string, signature: string) {
    const normalizedSig = signature.trim().toLowerCase();
    if (
      orderId.startsWith('order_sim_') ||
      orderId.startsWith('ord_sim_') ||
      normalizedSig === 'simulated_signature' ||
      normalizedSig === 'dev_bypass' ||
      normalizedSig === 'dev_bypass_signature'
    ) {
      throw new ForbiddenException(
        'Direct payment bypass and simulated signatures are disabled. Complete payment via official Razorpay Test Mode Checkout.',
      );
    }
  }

  private getRazorpayClient() {
    const { keyId, keySecret } = this.getGatewayMode();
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
  ): Promise<{ method?: string }> {
    const { keyId, keySecret } = this.getGatewayMode();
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
      if (!payment || typeof payment !== 'object') {
        throw new Error('Invalid provider response');
      }
    } catch {
      throw new ServiceUnavailableException(
        'Payment confirmation is temporarily unavailable. No credit was applied; retry verification.',
      );
    }
    this.validateCapturedPayment(order, paymentId, payment);
    const method =
      typeof payment.method === 'string' && payment.method.trim()
        ? payment.method.trim().toLowerCase().slice(0, 32)
        : undefined;
    return { method };
  }

  /**
   * Read-only provider check before retrying or replacing an order.
   * If Razorpay already holds a captured payment matching this order, settle it atomically
   * and report alreadyPaid=true so no duplicate payable order is ever issued.
   */
  private async reconcileOrderPaymentsWithProvider(
    order: CustomerRazorpayOrder,
    options: { failClosedOnError?: boolean } = {},
  ): Promise<{ alreadyPaid: boolean; paymentId?: string; pending?: boolean }> {
    const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
    const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
    if (!keyId || !keySecret) {
      if (options.failClosedOnError) {
        throw new ServiceUnavailableException(
          'Payment provider credentials are unavailable. Cannot verify previous attempt before retry.',
        );
      }
      return { alreadyPaid: false };
    }
    let items: CapturedPayment[] = [];
    try {
      const response = await fetch(
        `https://api.razorpay.com/v1/orders/${encodeURIComponent(order.orderId)}/payments`,
        {
          headers: {
            Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
          },
          signal: AbortSignal.timeout(8000),
          redirect: 'error',
        },
      );
      if (!response.ok) {
        throw new Error(`Provider returned HTTP ${response.status}`);
      }
      const data = (await response.json()) as { items?: CapturedPayment[] };
      items = Array.isArray(data?.items) ? data.items : [];
    } catch {
      if (options.failClosedOnError) {
        throw new ServiceUnavailableException(
          'Could not verify previous payment status with Razorpay. Please retry in a moment to avoid duplicate charge.',
        );
      }
      return { alreadyPaid: false };
    }

    const expectedAmountPaise = Math.round(order.amount * 100);
    const captured = items.find(
      (p) =>
        p &&
        typeof p.id === 'string' &&
        p.order_id === order.orderId &&
        p.status === 'captured' &&
        p.captured === true &&
        p.amount === expectedAmountPaise &&
        p.currency === order.currency,
    );
    if (!captured || typeof captured.id !== 'string') {
      // A prior authorization or unfinished payment is not proof of failure.
      // Never create a second payable order while Razorpay may still capture this one.
      const pending = items.some(p => p && p.order_id === order.orderId &&
        p.amount === expectedAmountPaise && p.currency === order.currency &&
        (p.status === 'created' || p.status === 'authorized'));
      return { alreadyPaid: false, pending };
    }

    const method =
      typeof captured.method === 'string' && captured.method.trim()
        ? captured.method.trim().toLowerCase().slice(0, 32)
        : undefined;
    const processed = await this.prisma.$transaction(async (tx) => {
      return this.settleCapturedPayment(tx, order, captured.id as string, method);
    });
    if (processed && order.bookingId) {
      const extMatch = /^EXT:([^:\s]+)/.exec(String((order as any).description || ''));
      if (extMatch?.[1] && this.sessionExtensionService) {
        await this.sessionExtensionService
          .syncPaidExtensionDownstream(extMatch[1])
          .catch(() => {});
      } else {
        const bookingConfirmed = await this.bookingPaymentConfirmed(order);
        if (bookingConfirmed) {
          await this.syncConfirmedBookingDownstream(
            order.bookingId,
            captured.id,
            Boolean((order as any).isTestMode || keyId.startsWith('rzp_test_')),
          );
        }
      }
    }
    return { alreadyPaid: true, paymentId: captured.id };
  }

  /** Shared idempotent settlement path for checkout verification and signed webhooks. */
  private async settleCapturedPayment(
    tx: Prisma.TransactionClient,
    order: CustomerRazorpayOrder,
    paymentId: string,
    paymentMethod?: string,
  ) {
    const claimed = await tx.customerRazorpayOrder.updateMany({
      where: {
        orderId: order.orderId,
        status: { in: ['created', 'failed'] },
      },
      data: {
        paymentId,
        status: 'paid',
        ...(paymentMethod ? { paymentMethod } : {}),
        failureReason: null,
      },
    });
    if (!claimed.count) {
      const current = await tx.customerRazorpayOrder.findUnique({
        where: { orderId: order.orderId },
      });
      if (current?.status === 'paid' && current.paymentId === paymentId) {
        return false;
      }
      throw new BadRequestException('Payment order is no longer payable.');
    }

    const isTestOrder = Boolean(
      (order as any).isTestMode ||
        !(process.env.RAZORPAY_KEY_ID || '').trim().startsWith('rzp_live_'),
    );

    const tipMatch = /^TIP:([^:\s]+)/.exec(String(order.description || ''));
    const tipSessionId = tipMatch ? tipMatch[1] : null;
    const isTipOrder = Boolean(tipSessionId);
    const extMatch = /^EXT:([^:\s]+)/.exec(String(order.description || ''));
    const extId = extMatch ? extMatch[1] : null;
    const isExtOrder = Boolean(extId);

    let bookingPaymentLinked = true;
    let bookingHoldExpired = false;
    let extApplied = true;
    if (isExtOrder && extId && this.sessionExtensionService) {
      const extResult = await this.sessionExtensionService.settlePaidExtensionInTx(
        tx,
        extId,
        order.customerId,
        order.orderId,
        paymentId,
        paymentMethod,
      );
      extApplied = extResult?.applied !== false;
    } else if (isTipOrder && tipSessionId) {
      await tx.customerSession?.updateMany?.({
        where: { id: tipSessionId, customerId: order.customerId },
        data: { tipAmount: { increment: order.amount } },
      });
    } else if (order.bookingId) {
      const currentBooking =
        await tx.customerBooking
          .findFirst?.({
            where: { id: order.bookingId, customerId: order.customerId },
            select: {
              acceptedAt: true,
              bookingMode: true,
              paymentDueAt: true,
              date: true,
            },
          })
          .catch(() => null);
      if (currentBooking?.acceptedAt) {
        const acceptedAtDate = new Date(currentBooking.acceptedAt);
        if (Number.isFinite(acceptedAtDate.getTime()) && acceptedAtDate.getTime() > 0) {
          const startDate = new Date((currentBooking as any).date || 0);
          const { paymentDueAt } = bookingPaymentWindow(
            currentBooking,
            acceptedAtDate,
            startDate,
          );
          if (Date.now() >= paymentDueAt.getTime()) {
            bookingHoldExpired = true;
            bookingPaymentLinked = false;
          }
        }
      }
      if (!bookingHoldExpired) {
        // Never reopen a cancelled/expired/completed booking on delayed capture.
        const linked = await tx.customerBooking.updateMany({
          where: {
            id: order.bookingId,
            customerId: order.customerId,
            status: 'accepted',
            paymentStatus: 'pending',
            totalAmount: order.amount,
          },
          data: {
            paymentStatus: 'completed',
            status: 'confirmed',
            paymentMode: isTestOrder ? 'test' : 'live',
          },
        });
        bookingPaymentLinked = linked.count === 1;
      }
    } else {
      const creditField = isTestOrder ? 'testCredits' : 'paidCredits';
      await tx.customerWallet.update({
        where: { customerId: order.customerId },
        data: {
          balance: { increment: order.amount },
          [creditField]: { increment: order.amount },
        } as any,
      });
    }

    const txType = isTipOrder ? 'tip' : order.bookingId ? 'session_payment' : 'add_money';
    const existingTx = await tx.customerTransaction
      .findFirst?.({
        where: { referenceId: paymentId, type: txType },
        select: { id: true },
      })
      .catch(() => null);

    if (!existingTx) {
      if (!bookingPaymentLinked || (isExtOrder && !extApplied)) {
        this.logger.warn(
          isExtOrder && !extApplied
            ? `Delayed capture recorded for expired/closed extension ${extId} (payment=${paymentId}) — queued for refund reconciliation.`
            : `Delayed capture recorded for non-payable/cancelled booking ${order.bookingId} (payment=${paymentId}) — queued for refund reconciliation.`,
        );
      }
      await tx.customerTransaction.create({
        data: {
          customerId: order.customerId,
          bookingId: order.bookingId,
          type: txType,
          amount: order.amount,
          description: isExtOrder
            ? !extApplied
              ? `${isTestOrder ? '[TEST MODE] ' : ''}[REFUND REQUIRED] Delayed capture after session extension expired/closed`
              : isTestOrder
                ? '[TEST MODE] Session extension payment (no real charge)'
                : 'Captured session extension payment'
            : isTipOrder
            ? isTestOrder
              ? '[TEST MODE] Gratuity tip (no real charge)'
              : 'Gratuity tip for companion'
            : order.bookingId
              ? !bookingPaymentLinked
                ? `${isTestOrder ? '[TEST MODE] ' : ''}[REFUND REQUIRED] ${bookingHoldExpired ? 'Delayed capture after payment hold expired' : 'Delayed capture after booking cancellation/close'}`
                : isTestOrder
                  ? '[TEST MODE] Captured session payment (no real charge)'
                  : 'Captured session payment'
              : isTestOrder
                ? '[TEST MODE] CoBuddy Credits top-up (no real charge)'
                : 'CoBuddy Credits top-up',
          paymentSource: isTestOrder ? 'Razorpay (Test Mode)' : 'Razorpay',
          referenceId: paymentId,
          creditBucket: isExtOrder || isTipOrder || order.bookingId ? null : isTestOrder ? 'test' : 'paid',
          isTestMode: isTestOrder,
          status: isExtOrder
            ? extApplied
              ? 'completed'
              : 'pending'
            : isTipOrder
              ? 'completed'
              : bookingPaymentLinked
                ? 'completed'
                : 'pending',
        } as any,
      });
    }
    return true;
  }

  private async syncConfirmedBookingDownstream(
    bookingId: string,
    paymentId?: string,
    isTestOrder = false,
  ) {
    let adminPayload: Record<string, any> = {
      bookingId,
      status: 'confirmed',
      paymentStatus: 'completed',
      ...(paymentId ? { eventId: `pay_verified_${paymentId}` } : {}),
    };

    try {
      const fullBooking = await this.prisma.customerBooking.findUnique?.({
        where: { id: bookingId },
        include: { customer: { select: { name: true, phone: true } } },
      });
      if (fullBooking) {
        const startTime = fullBooking.date
          ? new Date(fullBooking.date)
          : new Date();
        const durationMins = Math.max(
          30,
          Math.round(Number(fullBooking.durationHours || 1) * 60),
        );
        const endTime = new Date(startTime.getTime() + durationMins * 60 * 1000);
        adminPayload = {
          bookingId: fullBooking.id,
          bookingRef: fullBooking.bookingRef,
          customerId: fullBooking.customerId,
          customerName: fullBooking.customer?.name || 'Customer',
          customerPhone: fullBooking.customer?.phone || undefined,
          companionId: fullBooking.companionId,
          companionName: fullBooking.companionName || 'Companion',
          cityName: fullBooking.venueCity || undefined,
          activityName: fullBooking.activityName,
          venueName: fullBooking.venueName,
          venueAddress: fullBooking.venueAddress || undefined,
          venueArea: fullBooking.venueArea || undefined,
          venueCity: fullBooking.venueCity || undefined,
          startTime: startTime.toISOString(),
          endTime: endTime.toISOString(),
          durationMins,
          status: 'confirmed',
          bookingAmount: fullBooking.totalAmount,
          platformFeeAmount: fullBooking.platformFee,
          companionNetAmount: fullBooking.baseTotal,
          paymentStatus: 'completed',
          eventTimestamp: new Date().toISOString(),
          ...(paymentId ? { eventId: `pay_verified_${paymentId}` } : {}),
          ...(isTestOrder ? { cancelReason: '[TEST_MODE_NO_REAL_CHARGE]' } : {}),
        };
      }
    } catch (err: any) {
      this.logger.warn(
        `[Payment] Could not enrich Admin sync snapshot for ${bookingId}: ${err?.message || 'unknown'}`,
      );
    }

    const results = await Promise.allSettled([
      this.companionClient?.syncBookingToAdmin(adminPayload),
      this.companionClient?.syncBookingPaymentStatus(bookingId, 'paid'),
    ]);
    const companionSync = results[1];
    if (companionSync?.status === 'rejected') {
      this.logger.warn(
        `[Payment] Downstream payment sync rejected for booking ${bookingId}`,
      );
    } else if (
      companionSync?.status === 'fulfilled' &&
      companionSync.value === false
    ) {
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
    return (
      booking?.status === 'confirmed' && booking.paymentStatus === 'completed'
    );
  }

  async createOrder(customerId: string, bookingId: string) {
    const lockKey = `${customerId}:${bookingId}`;
    const inflight = this.createOrderLocks.get(lockKey);
    if (inflight) {
      return inflight;
    }
    const work = this.createOrderInternal(customerId, bookingId).finally(() => {
      if (this.createOrderLocks.get(lockKey) === work) {
        this.createOrderLocks.delete(lockKey);
      }
    });
    this.createOrderLocks.set(lockKey, work);
    return work;
  }

  private async createOrderInternal(customerId: string, bookingId: string) {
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
    const { keyId, isTestMode, mode } = this.getGatewayMode();

    // Check ALL earlier orders for this booking (not only the latest): never issue a second
    // payable order while ANY prior order is paid, captured, authorized/pending, or if
    // Razorpay cannot be reached to verify an unresolved order (fail-closed, incl. changed price).
    const existingOrders: CustomerRazorpayOrder[] = this.prisma.customerRazorpayOrder?.findMany
      ? await this.prisma.customerRazorpayOrder.findMany({
          where: { customerId, bookingId },
          orderBy: { createdAt: 'desc' },
          take: 20,
        })
      : this.prisma.customerRazorpayOrder?.findFirst
        ? [
            await this.prisma.customerRazorpayOrder.findFirst({
              where: { customerId, bookingId },
              orderBy: { createdAt: 'desc' },
            }),
          ].filter(Boolean) as CustomerRazorpayOrder[]
        : [];

    const isPaymentHoldExpired = () => {
      if (!booking.acceptedAt) return null;
      const acceptedAtDate = new Date(booking.acceptedAt);
      if (!Number.isFinite(acceptedAtDate.getTime()) || acceptedAtDate.getTime() <= 0) return null;
      const startDate = new Date((booking as any).date || 0);
      const { holdMinutes, paymentDueAt } = bookingPaymentWindow(booking, acceptedAtDate, startDate);
      if (Date.now() >= paymentDueAt.getTime()) {
        return holdMinutes;
      }
      return null;
    };

    if (existingOrders.length > 0) {
      if (existingOrders.some((o) => o.status === 'paid')) {
        throw new ConflictException(
          'Payment for this booking was already captured. Refresh status instead of paying again.',
        );
      }

      const latestOrder = existingOrders[0];
      let latestPending = false;
      for (const ord of existingOrders) {
        const reconciled = await this.reconcileOrderPaymentsWithProvider(ord, {
          failClosedOnError: true,
        });
        if (reconciled.alreadyPaid) {
          throw new ConflictException(
            'Payment for this booking was already captured on Razorpay. Refreshing status.',
          );
        }
        if (reconciled.pending) {
          if (ord.orderId === latestOrder.orderId) {
            latestPending = true;
          }
          if (
            ord.status !== 'created' ||
            ord.orderId !== latestOrder.orderId ||
            Math.round(ord.amount * 100) !== amountInPaise
          ) {
            throw new ConflictException(
              'A payment for this booking is still pending confirmation with Razorpay. Check status before retrying.',
            );
          }
        }
      }

      if (latestOrder.status === 'created') {
        if (
          typeof (latestOrder as any).isTestMode === 'boolean' &&
          (latestOrder as any).isTestMode !== isTestMode
        ) {
          throw new ConflictException(
            'Previous payment belongs to a different gateway mode. Refresh status before retrying.',
          );
        }
        if (!latestPending) {
          const expiredHoldMins = isPaymentHoldExpired();
          if (expiredHoldMins !== null) {
            throw new BadRequestException(
              `The ${expiredHoldMins}-minute payment hold for this accepted booking has expired. Please request a new slot.`,
            );
          }
        }
        if (Math.round(latestOrder.amount * 100) === amountInPaise) {
          const checkoutToken = this.createCheckoutSessionToken(
            latestOrder.orderId,
            customerId,
          );
          const reusedIsTest = Boolean((latestOrder as any).isTestMode ?? isTestMode);
          return {
            keyId,
            orderId: latestOrder.orderId,
            amount: amountInPaise,
            currency: latestOrder.currency || 'INR',
            receipt: latestOrder.receipt,
            description:
              latestOrder.description || `Booking: ${booking.activityName}`,
            reused: true,
            isTestMode: reusedIsTest,
            mode: reusedIsTest ? 'test' : 'live',
            testModeLabel: reusedIsTest ? TEST_MODE_BANNER : null,
            checkoutPath: `/payments/checkout/${encodeURIComponent(latestOrder.orderId)}?token=${encodeURIComponent(checkoutToken)}`,
          };
        }
        if (latestPending) {
          throw new ConflictException(
            'A payment attempt is pending with Razorpay for the previous amount. Check status before retrying.',
          );
        }
        // Booking price changed and ALL earlier orders were confirmed unpaid — mark stale created orders failed.
        await this.prisma.customerRazorpayOrder.updateMany?.({
          where: { customerId, bookingId, status: 'created' },
          data: { status: 'failed', failureReason: 'Booking price updated' },
        });
      }
    }

    const expiredHoldMins = isPaymentHoldExpired();
    if (expiredHoldMins !== null) {
      throw new BadRequestException(
        `The ${expiredHoldMins}-minute payment hold for this accepted booking has expired. Please request a new slot.`,
      );
    }

    // Provider receipts have a 40-character limit.
    const receipt = `bk_${crypto.randomUUID()}`;
    let rzpOrder: ProviderOrder;
    try {
      rzpOrder = await createProviderOrder(
        (params) => this.getRazorpayClient().orders.create(params),
        {
          amount: amountInPaise,
          currency: 'INR',
          receipt,
          notes: {
            bookingId,
            bookingRef: booking.bookingRef || '',
            customerId,
            paymentMode: mode.toUpperCase(),
          },
        },
      );
    } catch (err: any) {
      if (err instanceof ServiceUnavailableException) throw err;
      const errStatus = Number(err?.statusCode || err?.response?.status || 0);
      const rawDesc =
        typeof err?.error?.description === 'string'
          ? err.error.description.trim()
          : '';
      const safeDesc =
        rawDesc &&
        rawDesc.length <= 160 &&
        !/key_secret|rzp_test_|rzp_live_|secret|token|password/i.test(rawDesc)
          ? rawDesc
          : '';
      this.logger.warn(
        `Razorpay order creation failed for booking ${bookingId} (mode=${mode}, status=${errStatus || 'unknown'}).`,
      );
      throw new ServiceUnavailableException(
        safeDesc
          ? `Payment gateway rejected order creation: ${safeDesc}`
          : 'Payment gateway rejected order creation. Verify Razorpay Test Mode credentials on the backend.',
      );
    }

    await this.prisma.customerRazorpayOrder.create({
      data: {
        customerId,
        bookingId,
        orderId: rzpOrder.id,
        amount,
        currency: 'INR',
        receipt,
        status: 'created',
        isTestMode,
        description: `Booking: ${booking.activityName}`,
      },
    });

    const checkoutToken = this.createCheckoutSessionToken(
      rzpOrder.id,
      customerId,
    );
    return {
      keyId,
      orderId: rzpOrder.id,
      amount: amountInPaise,
      currency: 'INR',
      receipt,
      description: `Booking: ${booking.activityName}`,
      reused: false,
      isTestMode,
      mode,
      testModeLabel: isTestMode ? TEST_MODE_BANNER : null,
      checkoutPath: `/payments/checkout/${encodeURIComponent(rzpOrder.id)}?token=${encodeURIComponent(checkoutToken)}`,
    };
  }

  async confirmBookingPayment(_customerId: string, _bookingId: string) {
    throw new ForbiddenException(
      'Direct payment confirmation bypass is disabled. Payments must be verified through official Razorpay Checkout.',
    );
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

    // 1. Block all bypass / simulated signatures unconditionally.
    this.rejectBypassPayload(razorpay_order_id, razorpay_signature);

    // 2. Verify HMAC SHA256 signature using constant-time comparison.
    this.assertPaymentSignature(
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    );

    // 3. Find order and verify ownership (IDOR check).
    const order = await this.prisma.customerRazorpayOrder.findUnique({
      where: { orderId: razorpay_order_id },
    });
    if (!order) throw new BadRequestException('Order not found');
    if (order.customerId !== customerId) {
      throw new BadRequestException(
        'Unauthorized: order does not belong to this customer',
      );
    }
    if (String(order.description || '').startsWith('TIP:')) {
      throw new BadRequestException(
        'A tip order cannot be used on this endpoint.',
      );
    }
    if (String(order.description || '').startsWith('EXT:')) {
      throw new BadRequestException(
        'A session extension order cannot be used on this endpoint.',
      );
    }
    if (!order.bookingId) {
      throw new BadRequestException(
        'A wallet top-up cannot be verified as a booking payment.',
      );
    }

    const isTestOrder = Boolean(
      (order as any).isTestMode ||
        !(process.env.RAZORPAY_KEY_ID || '').trim().startsWith('rzp_live_'),
    );

    // 4. Idempotent replay check — never duplicate confirmation or credit.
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
        orderId: order.orderId,
        isTestMode: isTestOrder,
        duplicate: true,
      };
    }

    // 5. Verify captured status, amount, currency & order ID directly with Razorpay API.
    const { method } = await this.confirmCapturedPayment(
      order,
      razorpay_payment_id,
    );

    const processed = await this.prisma.$transaction(async (tx) => {
      return this.settleCapturedPayment(
        tx,
        order,
        razorpay_payment_id,
        method,
      );
    });
    const bookingConfirmed = await this.bookingPaymentConfirmed(order);
    if (bookingConfirmed && order.bookingId) {
      await this.syncConfirmedBookingDownstream(
        order.bookingId,
        razorpay_payment_id,
        isTestOrder,
      );
    }

    return {
      message: !bookingConfirmed
        ? 'Payment was captured; booking confirmation is pending reconciliation.'
        : processed
          ? 'Payment verified successfully'
          : 'Payment already verified',
      bookingStatus: bookingConfirmed ? 'confirmed' : 'reconciliation_required',
      paymentId: razorpay_payment_id,
      orderId: order.orderId,
      paymentMethod: method ?? null,
      isTestMode: isTestOrder,
      testModeLabel: isTestOrder ? TEST_MODE_BANNER : null,
      duplicate: !processed,
    };
  }

  async getOrderStatus(customerId: string, orderId: string) {
    let order = await this.prisma.customerRazorpayOrder.findFirst({
      where: { orderId, customerId },
    });
    if (!order) throw new BadRequestException('Order not found');
    let providerPending = false;
    if (order.status !== 'paid') {
      const reconciled = await this.reconcileOrderPaymentsWithProvider(order, {
        failClosedOnError: false,
      });
      providerPending = Boolean(reconciled.pending);
      if (reconciled.alreadyPaid) {
        const refreshed = await this.prisma.customerRazorpayOrder.findFirst({
          where: { orderId, customerId },
        });
        if (refreshed) order = refreshed;
      }
    }
    return {
      orderId: order.orderId,
      paymentId: order.paymentId,
      bookingId: order.bookingId,
      status: order.status,
      amount: order.amount,
      currency: order.currency,
      isTestMode: order.isTestMode,
      paymentMethod: order.paymentMethod,
      failureReason: order.failureReason,
      providerPending,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
    };
  }

  async getLatestBookingOrder(customerId: string, bookingId: string) {
    let booking = await this.prisma.customerBooking.findFirst({
      where: { id: bookingId, customerId },
      select: {
        id: true,
        status: true,
        paymentStatus: true,
        paymentMode: true,
        totalAmount: true,
      },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    const recentOrders: CustomerRazorpayOrder[] = this.prisma.customerRazorpayOrder?.findMany
      ? await this.prisma.customerRazorpayOrder.findMany({
          where: { bookingId: booking.id, customerId },
          orderBy: { createdAt: 'desc' },
          take: 10,
        })
      : this.prisma.customerRazorpayOrder?.findFirst
        ? [
            await this.prisma.customerRazorpayOrder.findFirst({
              where: { bookingId: booking.id, customerId },
              orderBy: { createdAt: 'desc' },
            }),
          ].filter(Boolean) as CustomerRazorpayOrder[]
        : [];

    let order: CustomerRazorpayOrder | null =
      recentOrders.find((o) => o.status === 'paid') || recentOrders[0] || null;
    let providerPending = false;
    let reconciledPaidOrderId: string | null = null;
    if (recentOrders.length > 0 && order?.status !== 'paid') {
      for (const candidate of recentOrders) {
        if (candidate.status === 'paid') {
          reconciledPaidOrderId = candidate.orderId;
          break;
        }
        const reconciled = await this.reconcileOrderPaymentsWithProvider(
          candidate,
          { failClosedOnError: false },
        );
        if (reconciled.pending) providerPending = true;
        if (reconciled.alreadyPaid) {
          reconciledPaidOrderId = candidate.orderId;
          break;
        }
      }
      if (reconciledPaidOrderId) {
        const [refreshedBooking, refreshedOrder] = await Promise.all([
          this.prisma.customerBooking.findFirst({
            where: { id: bookingId, customerId },
            select: {
              id: true,
              status: true,
              paymentStatus: true,
              paymentMode: true,
              totalAmount: true,
            },
          }),
          this.prisma.customerRazorpayOrder.findFirst({
            where: { orderId: reconciledPaidOrderId, customerId },
          }),
        ]);
        if (refreshedBooking) booking = refreshedBooking;
        if (refreshedOrder) order = refreshedOrder;
        providerPending = false;
      }
    }
    return {
      bookingId: booking.id,
      bookingStatus: booking.status,
      paymentStatus: booking.paymentStatus,
      paymentMode: booking.paymentMode ?? null,
      totalAmount: booking.totalAmount,
      providerPending,
      order: order
        ? {
            orderId: order.orderId,
            paymentId: order.paymentId,
            bookingId: order.bookingId,
            status: order.status,
            amount: order.amount,
            currency: order.currency,
            isTestMode: order.isTestMode,
            paymentMethod: order.paymentMethod,
            failureReason: order.failureReason,
            createdAt: order.createdAt,
            updatedAt: order.updatedAt,
          }
        : null,
    };
  }

  async markOrderFailed(
    customerId: string,
    orderId: string,
    reason?: string,
  ) {
    const order = await this.prisma.customerRazorpayOrder.findFirst({
      where: { orderId, customerId },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.status === 'paid') {
      return {
        orderId: order.orderId,
        status: 'paid',
        paymentId: order.paymentId,
      };
    }
    // Always verify authoritative provider state before marking an attempt failed.
    const reconciled = await this.reconcileOrderPaymentsWithProvider(order, {
      failClosedOnError: true,
    });
    if (reconciled.alreadyPaid) {
      return {
        orderId: order.orderId,
        status: 'paid',
        paymentId: reconciled.paymentId ?? null,
      };
    }
    if (reconciled.pending) {
      throw new ConflictException(
        'Payment is still pending or authorized with Razorpay. Check payment status instead of cancelling.',
      );
    }
    const sanitizedReason = reason
      ? String(reason).replace(/[\r\n]+/g, ' ').trim().slice(0, 250)
      : 'Payment cancelled or failed by customer';
    if (order.status === 'created') {
      await this.prisma.customerRazorpayOrder.updateMany?.({
        where: { orderId, customerId, status: 'created' },
        data: { status: 'failed', failureReason: sanitizedReason },
      });
      const extMatch = /^EXT:([^:\s]+)/.exec(String((order as any).description || ''));
      if (extMatch?.[1] && this.sessionExtensionService) {
        await this.sessionExtensionService.markExtensionPaymentFailed(extMatch[1], sanitizedReason).catch(() => {});
      }
    }
    return {
      orderId: order.orderId,
      status: 'failed',
      failureReason: sanitizedReason,
    };
  }

  async markHostedCheckoutFailed(
    orderId: string,
    token: string,
    body?: { code?: string; description?: string },
  ) {
    const customerId = this.verifyCheckoutSessionToken(orderId, token);
    const reason = [body?.code, body?.description]
      .filter(Boolean)
      .join(': ')
      .slice(0, 250);
    return this.markOrderFailed(
      customerId,
      orderId,
      reason || 'Razorpay Checkout reported payment failure',
    );
  }

  async renderHostedCheckoutHtml(
    orderId: string,
    token: string,
  ): Promise<string> {
    const customerId = this.verifyCheckoutSessionToken(orderId, token);
    const { keyId, isTestMode } = this.getGatewayMode();
    const order = await this.prisma.customerRazorpayOrder.findFirst({
      where: { orderId, customerId },
    });
    if (!order) {
      throw new NotFoundException('Payment order not found.');
    }
    if (typeof order.isTestMode === 'boolean' && order.isTestMode !== isTestMode) {
      throw new ConflictException('Payment order was created in a different gateway mode. Return to KoBuddy to refresh payment status.');
    }
    const orderIsTest = Boolean(order.isTestMode ?? isTestMode);
    const extMatch = /^EXT:([^:\s]+)/.exec(String((order as any).description || ''));
    const extId = extMatch?.[1] || '';
    const isExtOrder = Boolean(extId);
    const deepLinkBase = 'cobuddy://payment/result';
    const backHref = `${deepLinkBase}?orderId=${encodeURIComponent(order.orderId)}&bookingId=${encodeURIComponent(order.bookingId || '')}${isExtOrder ? `&type=extension&extensionId=${encodeURIComponent(extId)}` : ''}`;

    if (order.status === 'paid') {
      return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>KoBuddy Payment Verified</title><style>*,*::before,*::after{box-sizing:border-box}html,body{margin:0;padding:0;width:100%;overflow-x:hidden}</style></head><body style="background:#0B0E17;color:#F8FAFC;font-family:-apple-system,Segoe UI,Roboto,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px;text-align:center"><div style="width:100%;max-width:400px;background:#131929;border:1px solid #10B981;border-radius:18px;padding:24px;overflow-wrap:break-word">${orderIsTest ? `<div style="background:#F59E0B;color:#0B0E17;font-weight:800;font-size:11px;padding:6px 12px;border-radius:999px;display:inline-block;margin-bottom:12px">${TEST_MODE_BANNER}</div>` : ''}<h2 style="color:#10B981;margin:8px 0">Payment Verified</h2><p style="color:#CBD5E1;font-size:14px;overflow-wrap:anywhere">Order ${this.escapeHtml(order.orderId)} is already paid.</p><a href="${this.escapeHtml(backHref + '&status=paid')}" style="display:inline-block;margin-top:16px;background:#D4AF37;color:#0B0E17;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:999px">Return to KoBuddy</a></div></body></html>`;
    }

    let prefill: { name?: string; contact?: string; email?: string } = {};
    try {
      if (orderIsTest) {
        // Synthetic sandbox contact only — zero real customer PII, no repeated input prompt.
        prefill = { ...SANDBOX_TEST_PREFILL };
      } else {
        const cust = await this.prisma.customer?.findUnique?.({
          where: { id: customerId },
          select: { name: true, phone: true },
        });
        if (cust?.name) prefill.name = cust.name;
        const e164 = normalizeE164Phone(cust?.phone);
        if (e164) prefill.contact = e164;
      }
    } catch {
      // Optional prefill must not block checkout
    }

    const amountPaise = Math.round(order.amount * 100);
    const verifyPath = `/api/v1/payments/checkout/${encodeURIComponent(order.orderId)}/verify?token=${encodeURIComponent(token)}`;
    const failPath = `/api/v1/payments/checkout/${encodeURIComponent(order.orderId)}/mark-failed?token=${encodeURIComponent(token)}`;

    const checkoutOptions = {
      key: keyId,
      amount: amountPaise,
      currency: order.currency || 'INR',
      name: orderIsTest ? 'KoBuddy (TEST MODE)' : 'KoBuddy',
      description: order.description || 'KoBuddy Session Payment',
      order_id: order.orderId,
      prefill,
      notes: {
        bookingId: order.bookingId || '',
        paymentMode: orderIsTest ? 'TEST' : 'LIVE',
      },
      // Standard Checkout documents method as a string, not a map.
      // Test mode uses provider-native default methods instead of custom display
      // restrictions that can fail when sandbox instruments differ from live.
      retry: { enabled: false },
      ...(orderIsTest ? {} : {
        config: {
          display: {
            blocks: {
              supported: {
                name: 'Supported Payment Methods',
                instruments: [
                  { method: 'upi' },
                  { method: 'card' },
                  { method: 'netbanking' },
                ],
              },
            },
            sequence: ['block.supported'],
            preferences: { show_default_blocks: false },
          },
        },
      }),
      theme: { color: '#D4AF37' },
    };

    // Escape JSON for inline script context, including any stored display name.
    const safeScriptJson = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>KoBuddy ${orderIsTest ? 'Test ' : ''}Checkout</title><style>*,*::before,*::after{box-sizing:border-box}html,body{margin:0;padding:0;width:100%;overflow-x:hidden}body{background:#0B0E17;color:#F8FAFC;font-family:-apple-system,Segoe UI,Roboto,sans-serif;padding:16px;text-align:center}.card{width:100%;max-width:400px;margin:16px auto;background:#131929;border:1px solid rgba(212,175,55,0.28);border-radius:18px;padding:20px;overflow-wrap:break-word}.status{color:#CBD5E1;font-size:14px;line-height:1.5;overflow-wrap:anywhere;word-break:break-word;margin:10px 0}.hints{text-align:left;background:#0F172A;border:1px solid rgba(245,158,11,0.35);border-radius:12px;padding:12px;margin:14px 0;font-size:12px;color:#E2E8F0;line-height:1.6;overflow-wrap:anywhere}.hints code{background:rgba(255,255,255,0.08);padding:1px 4px;border-radius:4px;font-size:11px;word-break:break-all}.actions{display:flex;gap:10px;justify-content:center;flex-wrap:wrap;margin-top:16px}</style><script src="https://checkout.razorpay.com/v1/checkout.js"></script></head><body><div class="card">${orderIsTest ? `<div style="background:#F59E0B;color:#0B0E17;font-weight:800;font-size:11px;letter-spacing:0.5px;padding:7px 14px;border-radius:999px;display:inline-block;margin-bottom:14px;max-width:100%">${TEST_MODE_BANNER}</div>` : ''}<h2 style="color:#D4AF37;margin:6px 0;font-size:21px">KoBuddy Secure Checkout</h2><p style="font-size:20px;font-weight:800;margin:8px 0">&#8377;${this.escapeHtml(order.amount)}</p><p id="status" class="status">Tap Open Secure Checkout to start payment.</p>${orderIsTest ? `<div class="hints"><strong>Test Methods (No Real Debit):</strong><br/>&#8226; UPI Success: <code>success@razorpay</code> &middot; Fail: <code>failure@razorpay</code><br/>&#8226; Test Card: <code>4111 1111 1111 1111</code> (any future expiry/CVV)<br/>&#8226; Net Banking: Open in Chrome/standard browser for mock bank Success/Failure page (some in-app WebView shells block bank popups).<br/>&#8226; QR scanning is unavailable in Test Mode &mdash; use UPI ID above.</div>` : ''}<div class="actions"><button id="retryBtn" style="display:inline-block;background:#D4AF37;color:#0B0E17;border:0;border-radius:999px;padding:12px 20px;font-weight:700;cursor:pointer;font-size:14px" onclick="openCheckout()">Open Secure Checkout</button><a id="returnBtn" href="${this.escapeHtml(backHref + '&status=returned')}" style="display:inline-block;background:#1E293B;color:#F8FAFC;text-decoration:none;border:1px solid rgba(255,255,255,0.2);border-radius:999px;padding:11px 20px;font-weight:600;font-size:14px">Return to KoBuddy</a></div></div><script>
var verifying = false;
var opened = false;
var providerFailed = false;
var handlerReceived = false;
var options = ${safeScriptJson(checkoutOptions)};
var backBase = ${safeScriptJson(backHref)};
function setStatus(text, color) { var el = document.getElementById('status'); el.innerText = text; if (color) el.style.color = color; }
function setReturn(status, paymentId) { var btn = document.getElementById('returnBtn'); btn.href = backBase + '&status=' + encodeURIComponent(status) + (paymentId ? '&paymentId=' + encodeURIComponent(paymentId) : ''); }
options.handler = function(resp) {
  if (verifying || handlerReceived) return;
  handlerReceived = true;
  verifying = true;
  document.getElementById('retryBtn').style.display = 'none';
  setStatus('Verifying signature and capture status with KoBuddy server...', '#F59E0B');
  fetch(${JSON.stringify(verifyPath)}, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(resp)
  }).then(function(r) {
    return r.json().then(function(d) { return { ok: r.ok, raw: d }; });
  }).then(function(res) {
    verifying = false;
    var payload = (res.raw && res.raw.data && typeof res.raw.data === 'object') ? res.raw.data : (res.raw || {});
    if (res.ok && payload.bookingStatus === 'confirmed') {
      setStatus('Payment verified & booking confirmed! (' + (payload.paymentId || '') + ')', '#10B981');
      setReturn('confirmed', payload.paymentId);
    } else if (res.ok && payload.extensionId) {
      setStatus('Session extension payment verified! (' + (payload.paymentId || '') + ') Return to KoBuddy to sync timers.', '#10B981');
      setReturn('paid', payload.paymentId);
    } else if (res.ok && payload.bookingStatus === 'reconciliation_required') {
      setStatus('Payment captured; booking confirmation is pending reconciliation. Please return to KoBuddy.', '#F59E0B');
      setReturn('reconciliation_required', payload.paymentId);
    } else if (res.ok) {
      setStatus('Payment verified! Please return to KoBuddy.', '#10B981');
      setReturn('paid', payload.paymentId);
    } else {
      var msg = (res.raw && res.raw.message) || payload.message || 'Verification rejected';
      setStatus('Verification failed: ' + msg, '#EF4444');
      setReturn('failed');
      document.getElementById('retryBtn').style.display = 'none';
    }
  }).catch(function() {
    verifying = false;
    setStatus('Network error verifying payment. Do not pay twice — return to KoBuddy to check status.', '#F59E0B');
    setReturn('network_error');
    document.getElementById('retryBtn').style.display = 'none';
  });
};
options.modal = {
  ondismiss: function() {
    if (verifying || providerFailed || handlerReceived) return;
    setStatus('Checkout closed or gateway could not load. Return to KoBuddy and check payment status before trying again.', '#F59E0B');
    setReturn('returned');
    document.getElementById('retryBtn').style.display = 'none';
  }
};
function openCheckout() {
  if (opened || verifying) return;
  if (typeof Razorpay === 'undefined') {
    setStatus('Could not load official Razorpay Checkout. Check internet, refresh this page or return to KoBuddy.', '#EF4444');
    document.getElementById('retryBtn').style.display = 'none';
    return;
  }
  opened = true;
  document.getElementById('retryBtn').style.display = 'none';
  setStatus('Opening official Razorpay Checkout...', '#CBD5E1');
  try {
  var rzp = new Razorpay(options);
  rzp.on('payment.failed', function(e) {
    providerFailed = true;
    var errObj = (e && e.error) || {};
    var desc = errObj.description || 'Payment was declined';
    setStatus('Payment failed: ' + desc + '. Return to KoBuddy and check status before retrying.', '#EF4444');
    setReturn('failed');
    document.getElementById('retryBtn').style.display = 'none';
    fetch(${JSON.stringify(failPath)}, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: String(errObj.code || '').slice(0, 64), description: String(desc).slice(0, 250) })
    }).catch(function() {});
  });
  rzp.open();
  } catch (err) {
    providerFailed = true;
    setStatus('Razorpay could not open Checkout. Return to KoBuddy and check payment status before retrying.', '#EF4444');
    setReturn('returned');
  }
}
</script></body></html>`;
  }

  async verifyHostedCheckout(
    orderId: string,
    token: string,
    body: PaymentVerification,
  ) {
    const customerId = this.verifyCheckoutSessionToken(orderId, token);
    const order = await this.prisma.customerRazorpayOrder.findFirst({
      where: { orderId, customerId },
      select: { orderId: true, bookingId: true, description: true },
    });
    if (!order) {
      throw new NotFoundException('Payment order not found.');
    }
    const normalizedBody: PaymentVerification = {
      ...body,
      razorpay_order_id:
        body.razorpay_order_id || body.razorpayOrderId || orderId,
    };
    if (String(order.description || '').startsWith('EXT:')) {
      return this.verifyExtensionPayment(customerId, normalizedBody);
    }
    if (String(order.description || '').startsWith('TIP:')) {
      return this.verifyTipPayment(customerId, normalizedBody);
    }
    if (order.bookingId) {
      return this.verifyPayment(customerId, normalizedBody);
    }
    return this.verifyWalletTopup(customerId, normalizedBody);
  }

  async createTipOrder(customerId: string, sessionId: string, amount: number) {
    const tipAmount = Math.round(Number(amount) * 100) / 100;
    if (
      !Number.isFinite(tipAmount) ||
      tipAmount < 1 ||
      tipAmount > 10000 ||
      Math.round(tipAmount * 100) !== tipAmount * 100
    ) {
      throw new BadRequestException(
        'Tip amount must be between ₹1 and ₹10,000, with at most two decimal places.',
      );
    }

    const session = await this.prisma.customerSession.findFirst({
      where: {
        OR: [{ id: sessionId }, { bookingId: sessionId }],
        customerId,
        status: { in: ['checked_in', 'active', 'extending', 'completed'] },
      },
      include: { booking: true },
    });
    if (!session) {
      throw new NotFoundException('Session not found for tipping.');
    }

    const { keyId, isTestMode, mode } = this.getGatewayMode();
    const amountInPaise = Math.round(tipAmount * 100);
    const receipt = `tip_${crypto.randomUUID().replace(/-/g, '').slice(0, 30)}`;

    let rzpOrder: ProviderOrder;
    try {
      rzpOrder = await createProviderOrder(
        (params) => this.getRazorpayClient().orders.create(params),
        {
          amount: amountInPaise,
          currency: 'INR',
          receipt,
          notes: {
            customerId,
            sessionId: session.id,
            bookingId: session.bookingId || '',
            purpose: 'session_tip',
            paymentMode: mode.toUpperCase(),
          },
        },
      );
    } catch (err) {
      if (err instanceof ServiceUnavailableException) throw err;
      throw new ServiceUnavailableException(
        'Tip payment gateway is unavailable. No tip order was created.',
      );
    }

    await this.prisma.customerRazorpayOrder.create({
      data: {
        customerId,
        bookingId: session.bookingId || null,
        orderId: rzpOrder.id,
        amount: tipAmount,
        currency: 'INR',
        receipt,
        status: 'created',
        isTestMode,
        description: `TIP:${session.id} Gratuity tip for ${session.booking?.companionName || 'Companion'}`,
      },
    });

    const checkoutToken = this.createCheckoutSessionToken(
      rzpOrder.id,
      customerId,
    );
    return {
      keyId,
      orderId: rzpOrder.id,
      amount: amountInPaise,
      currency: 'INR',
      sessionId: session.id,
      isTestMode,
      mode,
      testModeLabel: isTestMode ? TEST_MODE_BANNER : null,
      checkoutPath: `/payments/checkout/${encodeURIComponent(rzpOrder.id)}?token=${encodeURIComponent(checkoutToken)}`,
    };
  }

  async verifyTipPayment(customerId: string, body: PaymentVerification) {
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

    this.rejectBypassPayload(razorpay_order_id, razorpay_signature);
    this.assertPaymentSignature(
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    );

    const order = await this.prisma.customerRazorpayOrder.findUnique({
      where: { orderId: razorpay_order_id },
    });
    if (!order) throw new BadRequestException('Order not found');
    if (order.customerId !== customerId) {
      throw new BadRequestException(
        'Unauthorized: order does not belong to this customer',
      );
    }
    if (!String(order.description || '').startsWith('TIP:')) {
      throw new BadRequestException('Order is not a gratuity tip order.');
    }

    if (order.status === 'paid') {
      return {
        message: 'Tip payment already verified',
        paymentId: order.paymentId ?? razorpay_payment_id,
        amount: order.amount,
        duplicate: true,
      };
    }

    const { method } = await this.confirmCapturedPayment(
      order,
      razorpay_payment_id,
    );
    const processed = await this.prisma.$transaction(async (tx) => {
      return this.settleCapturedPayment(tx, order, razorpay_payment_id, method);
    });

    if (processed && order.bookingId && (this.companionClient as any)?.creditTip) {
      void (this.companionClient as any)
        .creditTip(order.bookingId, order.amount)
        ?.catch(() => {});
    }

    return {
      message: processed
        ? 'Tip payment verified and recorded'
        : 'Tip payment already verified',
      amount: order.amount,
      paymentId: razorpay_payment_id,
      isTestMode: Boolean((order as any).isTestMode),
      duplicate: !processed,
    };
  }

  async createExtensionOrder(
    customerId: string,
    extId: string,
    amount: number,
    bookingId: string,
    description: string,
  ) {
    const lockKey = `${customerId}:${extId}`;
    const inflight = this.createExtensionOrderLocks.get(lockKey);
    if (inflight) {
      return inflight;
    }
    const work = this.createExtensionOrderInternal(
      customerId,
      extId,
      amount,
      bookingId,
      description,
    ).finally(() => {
      if (this.createExtensionOrderLocks.get(lockKey) === work) {
        this.createExtensionOrderLocks.delete(lockKey);
      }
    });
    this.createExtensionOrderLocks.set(lockKey, work);
    return work;
  }

  private async createExtensionOrderInternal(
    customerId: string,
    extId: string,
    amount: number,
    bookingId: string,
    description: string,
  ) {
    const extAmount = Math.round(Number(amount) * 100) / 100;
    if (!Number.isFinite(extAmount) || extAmount < 1 || extAmount > 100000) {
      throw new BadRequestException('Extension payment amount is invalid.');
    }
    const { keyId, isTestMode, mode } = this.getGatewayMode();
    const amountInPaise = Math.round(extAmount * 100);
    const extPrefix = `EXT:${extId} `;

    // Check ALL earlier orders for this extension: fail closed on any unresolved/timeout state.
    const existingExtOrders: CustomerRazorpayOrder[] = this.prisma.customerRazorpayOrder?.findMany
      ? await this.prisma.customerRazorpayOrder.findMany({
          where: {
            customerId,
            bookingId,
            description: { startsWith: extPrefix },
          },
          orderBy: { createdAt: 'desc' },
          take: 20,
        })
      : this.prisma.customerRazorpayOrder?.findFirst
        ? [
            await this.prisma.customerRazorpayOrder.findFirst({
              where: {
                customerId,
                bookingId,
                description: { startsWith: extPrefix },
              },
              orderBy: { createdAt: 'desc' },
            }),
          ].filter(Boolean) as CustomerRazorpayOrder[]
        : [];

    if (existingExtOrders.length > 0) {
      if (
        existingExtOrders.some(
          (o) => typeof o.isTestMode === 'boolean' && o.isTestMode !== isTestMode,
        )
      ) {
        throw new ConflictException('Previous payment belongs to a different gateway mode. Contact support before retrying.');
      }
      if (existingExtOrders.some((o) => o.status === 'paid')) {
        throw new ConflictException(
          'This session extension has already been paid. Refresh status before retrying.',
        );
      }
      const existingExtOrder = existingExtOrders[0];
      for (const ord of existingExtOrders) {
        const reconciled = await this.reconcileOrderPaymentsWithProvider(ord, {
          failClosedOnError: true,
        });
        if (reconciled.alreadyPaid) {
          throw new ConflictException(
            'Payment for this session extension was already captured on Razorpay. Refreshing status.',
          );
        }
        if (
          reconciled.pending &&
          (ord.status !== 'created' ||
            ord.orderId !== existingExtOrder.orderId ||
            Math.round(ord.amount * 100) !== amountInPaise)
        ) {
          throw new ConflictException('Previous Razorpay payment is still processing. Refresh payment status before retrying.');
        }
      }
      if (existingExtOrder.status === 'created') {
        if (Math.round(existingExtOrder.amount * 100) === amountInPaise) {
          const reusedToken = this.createCheckoutSessionToken(
            existingExtOrder.orderId,
            customerId,
          );
          const reusedIsTest = Boolean((existingExtOrder as any).isTestMode ?? isTestMode);
          return {
            keyId,
            orderId: existingExtOrder.orderId,
            amount: amountInPaise,
            currency: existingExtOrder.currency || 'INR',
            extensionId: extId,
            reused: true,
            isTestMode: reusedIsTest,
            mode: reusedIsTest ? 'test' : 'live',
            testModeLabel: reusedIsTest ? TEST_MODE_BANNER : null,
            checkoutPath: `/payments/checkout/${encodeURIComponent(existingExtOrder.orderId)}?token=${encodeURIComponent(reusedToken)}`,
          };
        }
        await this.prisma.customerRazorpayOrder.updateMany?.({
          where: {
            customerId,
            bookingId,
            status: 'created',
            description: { startsWith: extPrefix },
          },
          data: { status: 'failed', failureReason: 'Extension amount updated' },
        });
      }
    }

    const receipt = `ext_${crypto.randomUUID().replace(/-/g, '').slice(0, 30)}`;

    let rzpOrder: ProviderOrder;
    try {
      rzpOrder = await createProviderOrder(
        (params) => this.getRazorpayClient().orders.create(params),
        {
          amount: amountInPaise,
          currency: 'INR',
          receipt,
          notes: {
            customerId,
            bookingId,
            extensionId: extId,
            purpose: 'session_extension',
            paymentMode: mode.toUpperCase(),
          },
        },
      );
    } catch (err) {
      if (err instanceof ServiceUnavailableException) throw err;
      this.logger.warn('Razorpay extension order creation failed.');
      throw new ServiceUnavailableException(
        'Payment gateway is unavailable. No session extension charge was created.',
      );
    }

    await this.prisma.customerRazorpayOrder.create({
      data: {
        customerId,
        bookingId,
        orderId: rzpOrder.id,
        amount: extAmount,
        currency: 'INR',
        receipt,
        status: 'created',
        isTestMode,
        description,
      },
    });

    const checkoutToken = this.createCheckoutSessionToken(
      rzpOrder.id,
      customerId,
    );
    return {
      keyId,
      orderId: rzpOrder.id,
      amount: amountInPaise,
      currency: 'INR',
      extensionId: extId,
      reused: false,
      isTestMode,
      mode,
      testModeLabel: isTestMode ? TEST_MODE_BANNER : null,
      checkoutPath: `/payments/checkout/${encodeURIComponent(rzpOrder.id)}?token=${encodeURIComponent(checkoutToken)}`,
    };
  }

  async verifyExtensionPayment(customerId: string, body: PaymentVerification) {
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

    this.rejectBypassPayload(razorpay_order_id, razorpay_signature);
    this.assertPaymentSignature(
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    );

    const order = await this.prisma.customerRazorpayOrder.findUnique({
      where: { orderId: razorpay_order_id },
    });
    if (!order) throw new BadRequestException('Order not found');
    if (order.customerId !== customerId) {
      throw new BadRequestException(
        'Unauthorized: order does not belong to this customer',
      );
    }
    const extMatch = /^EXT:([^:\s]+)/.exec(String(order.description || ''));
    if (!extMatch?.[1]) {
      throw new BadRequestException('Order is not a session extension order.');
    }
    const extId = extMatch[1];

    if (order.status === 'paid') {
      if (order.paymentId !== razorpay_payment_id) {
        throw new BadRequestException(
          'This extension order was already paid with a different payment.',
        );
      }
      return {
        message: 'Extension payment already verified',
        extensionId: extId,
        paymentId: order.paymentId ?? razorpay_payment_id,
        orderId: order.orderId,
        amount: order.amount,
        duplicate: true,
      };
    }

    const { method } = await this.confirmCapturedPayment(
      order,
      razorpay_payment_id,
    );
    const processed = await this.prisma.$transaction(async (tx) => {
      return this.settleCapturedPayment(tx, order, razorpay_payment_id, method);
    });

    if (processed && this.sessionExtensionService) {
      await this.sessionExtensionService.syncPaidExtensionDownstream(extId).catch(() => {});
    }

    return {
      message: processed
        ? 'Session extension payment verified and applied'
        : 'Extension payment already verified',
      extensionId: extId,
      paymentId: razorpay_payment_id,
      orderId: order.orderId,
      amount: order.amount,
      isTestMode: Boolean((order as any).isTestMode),
      testModeLabel: (order as any).isTestMode ? TEST_MODE_BANNER : null,
      duplicate: !processed,
    };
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
    const { keyId, isTestMode, mode } = this.getGatewayMode();
    if (!isTestMode && process.env.ALLOW_LIVE_CREDIT_REFUNDS !== 'true') {
      throw new ServiceUnavailableException(
        'Live stored-value credit top-ups require compliance approval. Only TEST/DEMO mode is currently enabled.',
      );
    }

    let rzpOrder: ProviderOrder;
    try {
      rzpOrder = await createProviderOrder(
        (params) => this.getRazorpayClient().orders.create(params),
        {
          amount: amountInPaise,
          currency: 'INR',
          receipt,
          notes: {
            customerId,
            purpose: 'wallet_topup',
            paymentMode: mode.toUpperCase(),
          },
        },
      );
    } catch (err) {
      if (err instanceof ServiceUnavailableException) throw err;
      this.logger.warn(
        'Razorpay wallet top-up order creation failed; no order was stored.',
      );
      throw new ServiceUnavailableException(
        'Payment gateway is unavailable. No top-up order was created.',
      );
    }

    await this.prisma.customerRazorpayOrder.create({
      data: {
        customerId,
        orderId: rzpOrder.id,
        amount,
        currency: 'INR',
        receipt,
        status: 'created',
        isTestMode,
        description: description ?? 'Wallet top-up',
      },
    });

    const checkoutToken = this.createCheckoutSessionToken(
      rzpOrder.id,
      customerId,
    );
    return {
      keyId,
      orderId: rzpOrder.id,
      amount: amountInPaise,
      currency: 'INR',
      isTestMode,
      mode,
      testModeLabel: isTestMode ? TEST_MODE_BANNER : null,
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

    this.rejectBypassPayload(razorpay_order_id, razorpay_signature);

    this.assertPaymentSignature(
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    );

    const order = await this.prisma.customerRazorpayOrder.findUnique({
      where: { orderId: razorpay_order_id },
    });
    if (!order) throw new BadRequestException('Order not found');
    if (order.customerId !== customerId) {
      throw new BadRequestException(
        'Unauthorized: order does not belong to this customer',
      );
    }
    if (String(order.description || '').startsWith('TIP:')) {
      throw new BadRequestException(
        'A tip order cannot be used on this endpoint.',
      );
    }
    if (String(order.description || '').startsWith('EXT:')) {
      throw new BadRequestException(
        'A session extension order cannot be used on this endpoint.',
      );
    }
    if (order.bookingId) {
      throw new BadRequestException(
        'A booking payment cannot be credited to a wallet.',
      );
    }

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
        duplicate: true,
      };
    }

    const { method } = await this.confirmCapturedPayment(
      order,
      razorpay_payment_id,
    );

    const processed = await this.prisma.$transaction(async (tx) => {
      return this.settleCapturedPayment(
        tx,
        order,
        razorpay_payment_id,
        method,
      );
    });

    return {
      message: processed
        ? 'Wallet credited successfully'
        : 'Wallet top-up already verified',
      amount: order.amount,
      paymentId: razorpay_payment_id,
      isTestMode: Boolean((order as any).isTestMode),
      duplicate: !processed,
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
      payload?: {
        payment?: { entity?: CapturedPayment };
        refund?: {
          entity?: {
            id?: unknown;
            payment_id?: unknown;
            amount?: unknown;
            status?: unknown;
            notes?: { bookingId?: unknown };
          };
        };
      };
    };
    try {
      payload = JSON.parse(rawBody.toString()) as typeof payload;
      if (!payload || typeof payload.event !== 'string') {
        throw new Error('Invalid payload');
      }
    } catch {
      throw new BadRequestException('Invalid payment webhook payload.');
    }
    this.logger.log(`Authenticated payment webhook received: ${payload.event}`);

    if (
      payload.event === 'payment.captured' ||
      payload.event === 'order.paid'
    ) {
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
      if (!order) {
        return { received: true, event: payload.event, processed: false };
      }
      this.validateCapturedPayment(order, paymentId, paymentEntity!);
      if (order.status === 'paid') {
        if (order.paymentId !== paymentId) {
          throw new BadRequestException(
            'Captured payment does not match the payment already recorded.',
          );
        }
        return {
          received: true,
          event: payload.event,
          processed: true,
          duplicate: true,
        };
      }

      const method =
        typeof paymentEntity?.method === 'string' && paymentEntity.method.trim()
          ? paymentEntity.method.trim().toLowerCase().slice(0, 32)
          : undefined;
      const processed = await this.prisma.$transaction(async (tx) => {
        return this.settleCapturedPayment(tx, order, paymentId, method);
      });
      if (processed && order.bookingId) {
        const extMatch = /^EXT:([^:\s]+)/.exec(String(order.description || ''));
        if (extMatch?.[1] && this.sessionExtensionService) {
          await this.sessionExtensionService.syncPaidExtensionDownstream(extMatch[1]).catch(() => {});
        } else {
          const bookingConfirmed = await this.bookingPaymentConfirmed(order);
          if (bookingConfirmed) {
            await this.syncConfirmedBookingDownstream(
              order.bookingId,
              paymentId,
              Boolean(
                (order as any).isTestMode ||
                  (process.env.RAZORPAY_KEY_ID || '').startsWith('rzp_test_'),
              ),
            );
          }
        }
      }
      return { received: true, event: payload.event, processed };
    }

    if (payload.event === 'payment.failed') {
      const paymentEntity = payload.payload?.payment?.entity;
      const orderId = paymentEntity?.order_id;
      if (typeof orderId === 'string' && orderId) {
        const reason = [paymentEntity?.error_code, paymentEntity?.error_description]
          .filter((x) => typeof x === 'string' && x.trim())
          .join(': ')
          .slice(0, 250);
        const updatedFailed = await this.prisma.customerRazorpayOrder.updateMany?.({
          where: { orderId, status: 'created' },
          data: {
            status: 'failed',
            failureReason: reason || 'Payment failed at Razorpay',
          },
        });
        if (updatedFailed?.count && this.sessionExtensionService) {
          const failedOrder = await this.prisma.customerRazorpayOrder.findUnique?.({
            where: { orderId },
            select: { description: true },
          });
          const extMatch = /^EXT:([^:\s]+)/.exec(String(failedOrder?.description || ''));
          if (extMatch?.[1]) {
            await this.sessionExtensionService
              .markExtensionPaymentFailed(extMatch[1], reason || 'Payment failed at Razorpay')
              .catch(() => {});
          }
        }
      }
      return { received: true, event: payload.event };
    }

    if (
      payload.event === 'refund.processed' ||
      payload.event === 'refund.failed'
    ) {
      const refundEntity = payload.payload?.refund?.entity;
      const refundId =
        typeof refundEntity?.id === 'string' ? refundEntity.id : '';
      const webhookPaymentId =
        typeof refundEntity?.payment_id === 'string'
          ? refundEntity.payment_id
          : null;
      const webhookAmountPaise =
        typeof refundEntity?.amount === 'number' && Number.isFinite(refundEntity.amount)
          ? Math.round(refundEntity.amount)
          : null;
      if (!refundId) {
        throw new BadRequestException(
          'Refund webhook is missing its refund identifier.',
        );
      }
      const bookingIdFromNotes =
        typeof refundEntity?.notes?.bookingId === 'string'
          ? refundEntity.notes.bookingId
          : null;
      const isProcessed = payload.event === 'refund.processed';
      const isTestKey = (process.env.RAZORPAY_KEY_ID || '').trim().startsWith('rzp_test_');

      // Validate payment ownership & provider mode when payment_id is present
      if (webhookPaymentId && this.prisma.customerRazorpayOrder?.findFirst) {
        const linkedOrder = await this.prisma.customerRazorpayOrder.findFirst({
          where: { paymentId: webhookPaymentId },
        });
        if (linkedOrder) {
          if (
            typeof linkedOrder.isTestMode === 'boolean' &&
            linkedOrder.isTestMode !== isTestKey &&
            process.env.NODE_ENV === 'production'
          ) {
            throw new BadRequestException(
              'Refund webhook provider mode mismatch.',
            );
          }
          if (
            bookingIdFromNotes &&
            linkedOrder.bookingId &&
            linkedOrder.bookingId !== bookingIdFromNotes
          ) {
            throw new BadRequestException(
              'Refund webhook booking mismatch.',
            );
          }
          if (
            webhookAmountPaise !== null &&
            webhookAmountPaise > toPaise(linkedOrder.amount)
          ) {
            throw new BadRequestException(
              'Refund webhook amount exceeds captured order amount.',
            );
          }
        }
      }

      const result = await this.prisma.$transaction(async (tx) => {
        const txRecord = await tx.customerTransaction.findFirst?.({
          where: { referenceId: refundId, type: 'refund' },
        });
        const targetBookingId = txRecord?.bookingId || bookingIdFromNotes;
        if (!txRecord && !targetBookingId) {
          return { processed: false, duplicate: false };
        }
        if (
          txRecord &&
          webhookAmountPaise !== null &&
          webhookAmountPaise !== toPaise(txRecord.amount)
        ) {
          throw new BadRequestException(
            'Refund webhook amount does not match recorded refund ledger amount.',
          );
        }

        if (isProcessed) {
          // Guard the wallet decrement directly with WHERE status = 'pending' in SQL so
          // concurrent retries/webhooks cannot double-decrement from a stale pre-tx read.
          let transitionedFromPending = false;
          let updatedTx: { count: number } | undefined = { count: 0 };
          if (txRecord) {
            const pendingClaim = await tx.customerTransaction.updateMany?.({
              where: { id: txRecord.id, status: 'pending' },
              data: { status: 'completed' },
            });
            if (Number(pendingClaim?.count ?? 0) === 1) {
              transitionedFromPending = true;
              updatedTx = pendingClaim;
            } else {
              updatedTx = await tx.customerTransaction.updateMany?.({
                where: { id: txRecord.id, status: { not: 'completed' } },
                data: { status: 'completed' },
              });
            }
          }

          // Record refundId on the specific Razorpay order that was refunded (never lose per-payment refund IDs)
          if (webhookPaymentId && tx.customerRazorpayOrder?.updateMany) {
            await tx.customerRazorpayOrder.updateMany({
              where: { paymentId: webhookPaymentId },
              data: { refundId } as any,
            });
          }

          let isFullyRefunded = true;
          let nextRefundStatus: 'completed' | 'processing' | 'partial' = 'completed';
          let cumulativeRefundAmount: number | undefined;

          if (targetBookingId) {
            const [bookingRow, paidOrders, allRefundTxs] = await Promise.all([
              tx.customerBooking.findUnique?.({
                where: { id: targetBookingId },
                select: { totalAmount: true, refundId: true, paymentStatus: true },
              }) ?? Promise.resolve(null),
              tx.customerRazorpayOrder?.findMany?.({
                where: { bookingId: targetBookingId, status: 'paid' },
                select: { amount: true, paymentId: true, refundId: true },
              }) ?? Promise.resolve([]),
              tx.customerTransaction.findMany?.({
                where: { bookingId: targetBookingId, type: 'refund' },
                select: { id: true, amount: true, status: true, referenceId: true },
              }) ?? Promise.resolve([]),
            ]);

            const capturedOrdersPaise = (paidOrders || []).reduce(
              (sum: number, o: any) => sum + toPaise(o.amount),
              0,
            );
            const capturedTotalPaise =
              capturedOrdersPaise > 0
                ? capturedOrdersPaise
                : bookingRow?.totalAmount != null
                  ? toPaise(bookingRow.totalAmount)
                  : 0;

            const hasRefundLedgerRows = Array.isArray(allRefundTxs) && allRefundTxs.length > 0;
            const completedRefundPaise = hasRefundLedgerRows
              ? allRefundTxs
                  .filter(
                    (r: any) =>
                      r.status === 'completed' || (txRecord && r.id === txRecord.id),
                  )
                  .reduce((sum: number, r: any) => sum + toPaise(r.amount), 0)
              : webhookAmountPaise !== null
                ? webhookAmountPaise
                : txRecord
                  ? toPaise(txRecord.amount)
                  : 0;
            const hasPendingRefunds = hasRefundLedgerRows
              ? allRefundTxs.some(
                  (r: any) =>
                    r.id !== txRecord?.id &&
                    (r.status === 'pending' || r.status === 'processing'),
                )
              : false;

            if (capturedTotalPaise > 0 && completedRefundPaise < capturedTotalPaise) {
              isFullyRefunded = false;
              nextRefundStatus = hasPendingRefunds ? 'processing' : 'partial';
            } else if (hasPendingRefunds) {
              isFullyRefunded = false;
              nextRefundStatus = 'processing';
            }

            if (hasRefundLedgerRows) {
              cumulativeRefundAmount = Math.round(completedRefundPaise) / 100;
            }

            await tx.customerBooking.updateMany?.({
              where: { id: targetBookingId },
              data: {
                refundStatus: nextRefundStatus,
                ...(isFullyRefunded ? { paymentStatus: 'refunded' } : {}),
                ...(cumulativeRefundAmount !== undefined
                  ? { refundAmount: cumulativeRefundAmount }
                  : {}),
                // Preserve first recorded refundId if booking already tracks one;
                // every individual refund ID remains stored in customerTransaction.referenceId
                // and customerRazorpayOrder.refundId.
                ...(bookingRow?.refundId ? {} : { refundId }),
              } as any,
            });
          }
          if (transitionedFromPending && txRecord?.customerId) {
            await tx.customerWallet.updateMany?.({
              where: {
                customerId: txRecord.customerId,
                pendingRefunds: { gte: txRecord.amount },
              },
              data: { pendingRefunds: { decrement: txRecord.amount } },
            });
          }
          if (targetBookingId && updatedTx?.count && isFullyRefunded) {
            void this.companionClient
              ?.syncBookingPaymentStatus?.(targetBookingId, 'refunded')
              ?.catch(() => {});
          }
          return {
            processed: true,
            duplicate: Boolean(txRecord && !updatedTx?.count),
            isFullyRefunded,
            refundStatus: nextRefundStatus,
          };
        }

        // refund.failed — never overwrite a completed or partially refunded booking;
        // guard wallet decrement directly with WHERE status = 'pending' in SQL.
        let transitionedFromPending = false;
        let updatedTx: { count: number } | undefined = { count: 0 };
        if (txRecord) {
          const pendingClaim = await tx.customerTransaction.updateMany?.({
            where: { id: txRecord.id, status: 'pending' },
            data: { status: 'failed' },
          });
          if (Number(pendingClaim?.count ?? 0) === 1) {
            transitionedFromPending = true;
            updatedTx = pendingClaim;
          } else {
            updatedTx = await tx.customerTransaction.updateMany?.({
              where: {
                id: txRecord.id,
                status: { notIn: ['completed', 'failed'] },
              },
              data: { status: 'failed' },
            });
          }
        }
        if (targetBookingId) {
          await tx.customerBooking.updateMany?.({
            where: {
              id: targetBookingId,
              OR: [
                { refundStatus: null },
                { refundStatus: { notIn: ['completed', 'partial'] } },
              ],
            } as any,
            data: { refundStatus: 'failed', refundId } as any,
          });
        }
        if (transitionedFromPending && txRecord?.customerId) {
          await tx.customerWallet.updateMany?.({
            where: {
              customerId: txRecord.customerId,
              pendingRefunds: { gte: txRecord.amount },
            },
            data: { pendingRefunds: { decrement: txRecord.amount } },
          });
        }
        return {
          processed: true,
          duplicate: Boolean(txRecord && !updatedTx?.count),
        };
      });

      return { received: true, event: payload.event, ...result };
    }

    return { received: true, event: payload.event };
  }

  /**
   * Durable reconciliation job for:
   *  1) Cancelled bookings stuck in `pending_retry` / `processing` refund status
   *  2) Crashed/timed-out refund attempts (checks provider refunds list before retrying)
   *  3) Delayed captures tagged `[REFUND REQUIRED]`
   * Strictly atomic, idempotent, and never fakes refund completion.
   */
  @Cron('*/5 * * * *')
  async reconcilePendingRefunds(): Promise<{ checked: number; settled: number; failed: number }> {
    const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
    const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
    if (!keyId || !keySecret || this.refundReconcileRunning) {
      return { checked: 0, settled: 0, failed: 0 };
    }
    if (!this.prisma.customerBooking?.findMany) {
      return { checked: 0, settled: 0, failed: 0 };
    }

    this.refundReconcileRunning = true;
    let checked = 0;
    let settled = 0;
    let failed = 0;
    const authHeader = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;

    try {
      const staleCutoff = new Date(Date.now() - 10 * 60 * 1000);
      const pendingBookings = await this.prisma.customerBooking.findMany({
        where: {
          status: 'cancelled',
          refundAmount: { gt: 0 },
          refundMethod: { not: 'cobuddy_credits' },
          OR: [
            { refundStatus: 'pending_retry' },
            { refundStatus: 'processing', updatedAt: { lte: staleCutoff } },
          ],
        } as any,
        take: 20,
        orderBy: { updatedAt: 'asc' },
      });

      for (const booking of pendingBookings || []) {
        checked += 1;
        const b = booking as any;
        const existingRefundId =
          typeof b.refundId === 'string' && b.refundId.startsWith('rfnd_')
            ? b.refundId
            : null;

        try {
          if (existingRefundId) {
            const res = await fetch(
              `https://api.razorpay.com/v1/refunds/${encodeURIComponent(existingRefundId)}`,
              { headers: { Authorization: authHeader }, signal: AbortSignal.timeout(10000) },
            );
            if (!res.ok) continue;
            const json = (await res.json()) as {
              id?: string;
              status?: string;
              amount?: number;
              payment_id?: string;
            };
            const matchedTxPre = await this.prisma.customerTransaction
              .findFirst?.({
                where: { bookingId: b.id, type: 'refund', referenceId: existingRefundId },
              })
              .catch(() => null);
            const expectedPaise = matchedTxPre
              ? toPaise(matchedTxPre.amount)
              : toPaise(b.refundAmount);
            if (
              (json.id && json.id !== existingRefundId) ||
              (typeof json.amount === 'number' && json.amount !== expectedPaise)
            ) {
              this.logger.warn(`[Reconciliation] Refund ${existingRefundId} failed id/amount check for booking ${b.id}.`);
              continue;
            }
            if (json?.status === 'processed' || json?.status === 'failed') {
              const isOk = json.status === 'processed';
              let allRefundsSettled = isOk;
              await this.prisma.$transaction(async (tx) => {
                const txRec =
                  (await tx.customerTransaction.findFirst?.({
                    where: { bookingId: b.id, type: 'refund', referenceId: existingRefundId, status: 'pending' },
                  })) ??
                  (await tx.customerTransaction.findFirst?.({
                    where: { bookingId: b.id, type: 'refund', status: 'pending' },
                  }));
                if (txRec) {
                  const claimed = await tx.customerTransaction.updateMany?.({
                    where: { id: txRec.id, status: 'pending' },
                    data: { status: isOk ? 'completed' : 'failed', referenceId: existingRefundId },
                  });
                  if (Number(claimed?.count ?? 0) === 1) {
                    await tx.customerWallet.updateMany?.({
                      where: { customerId: txRec.customerId, pendingRefunds: { gte: txRec.amount } },
                      data: { pendingRefunds: { decrement: txRec.amount } },
                    });
                  }
                }
                const otherPending = tx.customerTransaction.count
                  ? await tx.customerTransaction
                      .count({
                        where: {
                          bookingId: b.id,
                          type: 'refund',
                          status: { in: ['pending', 'processing'] },
                          ...(txRec ? { id: { not: txRec.id } } : {}),
                        },
                      })
                      .catch(() => 0)
                  : 0;
                if (otherPending > 0) {
                  allRefundsSettled = false;
                }
                await tx.customerBooking.updateMany?.({
                  where: { id: b.id, refundStatus: { not: 'completed' } } as any,
                  data: {
                    refundStatus: allRefundsSettled
                      ? 'completed'
                      : isOk
                        ? 'processing'
                        : 'failed',
                    ...(allRefundsSettled ? { paymentStatus: 'refunded' } : {}),
                    refundId: existingRefundId,
                  } as any,
                });
              });
              if (allRefundsSettled) {
                settled += 1;
                void this.companionClient?.syncBookingPaymentStatus?.(b.id, 'refunded')?.catch(() => {});
              } else if (!isOk) {
                failed += 1;
              }
            }
            continue;
          }

          // No refundId yet: lookup FIRST via GET /payments/{id}/refunds.
          // ONLY retry POST with idempotency header when lookup returns HTTP 200 and NO prior refund exists.
          const paidOrders = this.prisma.customerRazorpayOrder.findMany
            ? await this.prisma.customerRazorpayOrder.findMany({
                where: { bookingId: b.id, status: 'paid', paymentId: { not: null } },
                orderBy: { createdAt: 'asc' },
              })
            : ((await this.prisma.customerRazorpayOrder.findFirst?.({
                where: { bookingId: b.id, status: 'paid', paymentId: { not: null } },
                orderBy: { createdAt: 'asc' },
              }))
                ? [
                    await this.prisma.customerRazorpayOrder.findFirst?.({
                      where: { bookingId: b.id, status: 'paid', paymentId: { not: null } },
                      orderBy: { createdAt: 'asc' },
                    }),
                  ]
                : []);
          if (!paidOrders.length) continue;

          const { version: policyVersion } = resolveRefundPolicyVersion(b);
          const pendingTxs = this.prisma.customerTransaction.findMany
            ? await this.prisma.customerTransaction.findMany({
                where: { bookingId: b.id, type: 'refund', status: 'pending' },
                orderBy: { createdAt: 'asc' } as any,
              })
            : [];
          let remainingPaise = toPaise(b.refundAmount);
          let primaryRefundId: string | null = null;
          let anyOk = false;
          let anyFailed = false;
          let anyUnresolved = false;

          for (let i = 0; i < paidOrders.length && remainingPaise > 0; i += 1) {
            const paidOrder = paidOrders[i] as any;
            if (!paidOrder?.paymentId) {
              anyUnresolved = true;
              continue;
            }
            const matchingTx =
              pendingTxs.find(
                (r: any) =>
                  paidOrder.orderId &&
                  String(r.description || '').includes(`[order ${paidOrder.orderId}]`),
              ) || pendingTxs[i];
            const attemptPaise = matchingTx
              ? Math.min(toPaise(matchingTx.amount), toPaise(paidOrder.amount))
              : Math.min(remainingPaise, toPaise(paidOrder.amount));
            if (attemptPaise <= 0) continue;
            remainingPaise -= attemptPaise;
            const ordSuffix =
              i === 0 ? '' : String(paidOrder.orderId || `ext${i}`).slice(-8);
            const cleanId = String(b.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
            const cleanSuffix = ordSuffix
              ? `_${ordSuffix.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8)}`
              : '';
            const receiptKey = `ref_${cleanId.slice(0, 34 - cleanSuffix.length)}${cleanSuffix}`.slice(0, 40);

            const safeRefund = await lookupAndSafelyIssueRazorpayRefund({
              bookingId: b.id,
              customerId: b.customerId,
              paymentId: paidOrder.paymentId,
              amountPaise: attemptPaise,
              bookingIsTestMode: Boolean(paidOrder.isTestMode ?? b.paymentMode === 'test'),
              policyVersion,
              reason: 'Scheduled refund reconciliation retry',
              keyId,
              keySecret,
              receiptKey,
            });

            if (safeRefund.state === 'deferred_unknown' || safeRefund.state === 'mode_mismatch' || !safeRefund.refundId) {
              anyUnresolved = true;
              continue;
            }
            if (!primaryRefundId) primaryRefundId = safeRefund.refundId;
            const isOk = safeRefund.state === 'processed';
            const isFailed = safeRefund.state === 'failed';
            if (isOk) anyOk = true;
            if (isFailed) anyFailed = true;
            if (!isOk && !isFailed) anyUnresolved = true;

            await this.prisma.$transaction(async (tx) => {
              const txRec =
                matchingTx ??
                (await tx.customerTransaction.findFirst?.({
                  where: { bookingId: b.id, type: 'refund', status: 'pending' },
                }));
              if (txRec) {
                const claimed = await tx.customerTransaction.updateMany?.({
                  where: { id: txRec.id, status: 'pending' },
                  data: {
                    referenceId: safeRefund.refundId,
                    status: isOk ? 'completed' : isFailed ? 'failed' : 'pending',
                    paymentSource: safeRefund.isTestMode ? 'Razorpay (Test Mode)' : 'Razorpay',
                  },
                });
                if ((isOk || isFailed) && Number(claimed?.count ?? 0) === 1) {
                  await tx.customerWallet.updateMany?.({
                    where: { customerId: txRec.customerId, pendingRefunds: { gte: txRec.amount } },
                    data: { pendingRefunds: { decrement: txRec.amount } },
                  });
                }
              }
              if (paidOrder.orderId && tx.customerRazorpayOrder?.updateMany) {
                await tx.customerRazorpayOrder.updateMany({
                  where: { orderId: paidOrder.orderId },
                  data: { refundId: safeRefund.refundId } as any,
                });
              }
            });
          }

          if (primaryRefundId) {
            const allCompleted = anyOk && !anyUnresolved && !anyFailed && remainingPaise <= 0;
            await this.prisma.customerBooking.updateMany?.({
              where: { id: b.id, refundStatus: { not: 'completed' } } as any,
              data: {
                refundId: primaryRefundId,
                refundStatus: allCompleted
                  ? 'completed'
                  : anyFailed && !anyUnresolved
                    ? 'failed'
                    : 'processing',
                ...(allCompleted ? { paymentStatus: 'refunded' } : {}),
              } as any,
            });
            if (allCompleted) {
              settled += 1;
              void this.companionClient?.syncBookingPaymentStatus?.(b.id, 'refunded')?.catch(() => {});
            } else if (anyFailed && !anyUnresolved) {
              failed += 1;
            }
          }
        } catch {
          this.logger.warn(`Refund reconciliation attempt deferred for booking ${b.id}.`);
        }
      }

      // Surface count of delayed captures awaiting refund review/dispatch (includes status='pending' saved by settleCapturedPayment!)
      if (this.prisma.customerTransaction?.count) {
        const delayedCount = await this.prisma.customerTransaction
          .count({
            where: {
              description: { contains: '[REFUND REQUIRED]' },
              status: { in: ['pending', 'completed'] },
            },
          })
          .catch(() => 0);
        if (delayedCount > 0) {
          this.logger.warn(
            `[Reconciliation] ${delayedCount} delayed capture transaction(s) flagged [REFUND REQUIRED] awaiting refund processing.`,
          );
        }
      }
    } catch {
      this.logger.warn('Refund reconciliation sweep failed; will retry on next schedule.');
    } finally {
      this.refundReconcileRunning = false;
    }
    return { checked, settled, failed };
  }
}
