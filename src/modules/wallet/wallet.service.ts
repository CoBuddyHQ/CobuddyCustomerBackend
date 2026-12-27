import * as crypto from 'crypto';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { bookingPaymentWindow } from '../booking/booking-policy.util';
import { CompanionClientService } from '../companion-client/companion-client.service';

@Injectable()
export class WalletService {
  constructor(
    private prisma: PrismaService,
    @Optional() private readonly companionClient?: CompanionClientService,
  ) {}

  async getBalance(customerId: string) {
    const [wallet, customer, bundle] = await Promise.all([
      this.prisma.customerWallet.findUnique({ where: { customerId } }),
      this.prisma.customer.findUnique({
        where: { id: customerId },
        select: { kycStatus: true },
      }),
      this.companionClient?.getMasterDataBundle?.().catch(() => null) ?? Promise.resolve(null),
    ]);
    if (!wallet) throw new NotFoundException('Wallet not found');

    const nonKycMax = Number(
      bundle?.systemConfig?.walletBalanceLimits?.nonKycMax ??
        bundle?.defaults?.nonKycMaxWalletBalance ??
        10000,
    );
    const kycVerifiedMax = bundle?.systemConfig?.walletBalanceLimits?.kycVerifiedMax ?? null;

    const isProd = process.env.NODE_ENV === 'production';
    const hasLiveCreditsApproved = process.env.ALLOW_LIVE_CREDIT_REFUNDS === 'true';
    const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
    const isTestGateway = Boolean(keyId) && !keyId.startsWith('rzp_live_');

    return {
      balance: wallet.balance,
      paidCredits: Number((wallet as any).paidCredits ?? 0),
      promoCredits: Number((wallet as any).promoCredits ?? 0),
      testCredits: Number((wallet as any).testCredits ?? 0),
      pendingRefunds: wallet.pendingRefunds,
      escrowHeld: wallet.escrowHeld,
      currency: wallet.currency,
      kycStatus: customer?.kycStatus ?? 'unverified',
      kycLimit: customer?.kycStatus !== 'verified' ? nonKycMax : kycVerifiedMax,
      creditsOnly: true,
      withdrawalsEnabled: false,
      addMoneyMode: isTestGateway && !isProd ? 'test' : isProd && hasLiveCreditsApproved ? 'live' : 'disabled',
      creditRefundMode: hasLiveCreditsApproved && isProd ? 'live' : !isProd ? 'demo' : 'disabled',
    };
  }

  async getTransactions(customerId: string, page = 1, limit = 20) {
    const skip = (page - 1) * limit;
    const [transactions, total] = await Promise.all([
      this.prisma.customerTransaction.findMany({
        where: { customerId },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.customerTransaction.count({ where: { customerId } }),
    ]);

    return {
      transactions: transactions.map(this.buildTransactionResponse),
      data: transactions.map(this.buildTransactionResponse),
      // Top-level for frontend: raw?.total ?? raw?.data?.length
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      // Nested for backwards compat
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async getTransaction(customerId: string, txId: string) {
    const tx = await this.prisma.customerTransaction.findFirst({
      where: { id: txId, customerId },
      include: { booking: true },
    });
    if (!tx) throw new NotFoundException('Transaction not found');
    return this.buildTransactionResponse(tx);
  }

  async getPaymentMethods(customerId: string) {
    return this.prisma.customerPaymentMethod.findMany({
      where: { customerId, isVerified: true },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
    });
  }

  private isSimulatedPaymentsEnabled(): boolean {
    return (
      process.env.ALLOW_SIMULATED_PAYMENTS === 'true' &&
      process.env.NODE_ENV !== 'production'
    );
  }

  async addPaymentMethod(customerId: string, data: {
    type: string;
    title: string;
    sub?: string;
    icon?: string;
    maskedNumber?: string;
    isDefault?: boolean;
  }) {
    const rawType = String(data?.type || '').trim().toLowerCase();
    if (rawType === 'bank_account') {
      throw new ForbiddenException(
        'Bank-account linking for withdrawals is disabled. CoBuddy Credits are booking-only and cannot be withdrawn.',
      );
    }
    if (!this.isSimulatedPaymentsEnabled()) {
      throw new ServiceUnavailableException(
        'Secure payment-method tokenization is not configured. No payment method was stored.',
      );
    }

    const type = rawType;
    if (!['upi', 'card', 'netbanking', 'wallet'].includes(type)) {
      throw new BadRequestException('Unsupported payment method type.');
    }

    const rawTitle = String(data?.title || '').trim();
    if (!rawTitle) {
      throw new BadRequestException('Payment method label is required.');
    }

    const rawSub = data?.sub ? String(data.sub).trim() : undefined;
    if (type === 'upi') {
      const upiId = rawSub || rawTitle;
      if (!/^[\w.\-]{2,}@[a-zA-Z]{2,}$/.test(upiId)) {
        throw new BadRequestException('Enter a valid UPI ID (e.g., name@okaxis).');
      }
    }

    const digits = String(data?.maskedNumber || '').replace(/\D/g, '');
    const maskedNumber =
      type === 'card'
        ? (digits.length >= 4 ? `•••• ${digits.slice(-4)}` : data?.maskedNumber || '•••• 0000')
        : data?.maskedNumber || rawSub || rawTitle;

    const icon =
      data?.icon ||
      (type === 'upi'
        ? 'cellphone-wireless'
        : type === 'bank_account'
          ? 'bank'
          : 'credit-card-outline');

    return this.prisma.$transaction(async (tx) => {
      if (data?.isDefault) {
        await tx.customerPaymentMethod.updateMany({
          where: { customerId },
          data: { isDefault: false },
        });
      }
      return tx.customerPaymentMethod.create({
        data: {
          customerId,
          type: type as any,
          title: rawTitle,
          sub: rawSub || maskedNumber,
          icon,
          maskedNumber,
          isDefault: Boolean(data?.isDefault),
          isVerified: true,
        },
      });
    });
  }

  async deletePaymentMethod(customerId: string, methodId: string) {
    const method = await this.prisma.customerPaymentMethod.findFirst({
      where: { id: methodId, customerId },
    });
    if (!method) throw new NotFoundException('Payment method not found');
    await this.prisma.customerPaymentMethod.delete({ where: { id: methodId } });
    return { message: 'Payment method removed' };
  }

  async setDefaultPaymentMethod(customerId: string, methodId: string) {
    return this.prisma.$transaction(async (tx) => {
      const method = await tx.customerPaymentMethod.findFirst({
        where: { id: methodId, customerId, isVerified: true },
        select: { id: true },
      });
      if (!method) throw new NotFoundException('Verified payment method not found');
      await tx.customerPaymentMethod.updateMany({
        where: { customerId },
        data: { isDefault: false },
      });
      await tx.customerPaymentMethod.updateMany({
        where: { id: method.id, customerId, isVerified: true },
        data: { isDefault: true },
      });
      return tx.customerPaymentMethod.findFirst({ where: { id: method.id, customerId } });
    });
  }

  async getBankAccounts(customerId: string) {
    return this.prisma.customerPaymentMethod.findMany({
      where: { customerId, type: 'bank_account', isVerified: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  async addBankAccount(_customerId: string, _data: { accName: string; accNumber: string; ifsc: string }) {
    throw new ForbiddenException(
      'Bank-account linking for customer withdrawals is permanently disabled. CoBuddy Credits are for eligible bookings only.',
    );
  }

  async deleteBankAccount(customerId: string, id: string) {
    const bank = await this.prisma.customerPaymentMethod.findFirst({
      where: { id, customerId, type: 'bank_account' },
    });
    if (!bank) throw new NotFoundException('Bank account not found');
    await this.prisma.customerPaymentMethod.delete({ where: { id } });
    return { message: 'Legacy bank account removed successfully' };
  }

  async getWithdrawalMethods(_customerId: string) {
    // Withdrawals are permanently disabled for customer credits.
    return [];
  }

  async withdrawMoney(_customerId: string, _data: { amount: number; methodId?: string; type?: string }) {
    throw new ForbiddenException(
      'Customer withdrawals are disabled in every environment. CoBuddy Credits can only be used for eligible CoBuddy bookings.',
    );
  }

  /**
   * Pays an eligible booking using isolated CoBuddy Credits buckets.
   * - Test credits can ONLY pay test/non-production bookings.
   * - Never mixes sandbox credits with live money.
   * - Atomic conditional update prevents double-spend / negative balances.
   */
  async payBookingWithCredits(
    customerId: string,
    bookingId: string,
    requestedBucket?: 'paid' | 'promo' | 'test',
  ) {
    const isProd = process.env.NODE_ENV === 'production';
    const result = await this.prisma.$transaction(async (tx) => {
      if (typeof (tx as any).$executeRaw === 'function') {
        await (tx as any).$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`wallet_pay:${bookingId}`}))`;
      }
      const booking = await tx.customerBooking.findFirst({
        where: { id: bookingId, customerId },
      });
      if (!booking) throw new NotFoundException('Booking not found');
      if (booking.paymentStatus === 'completed' || Number((booking as any).creditPaidAmount ?? 0) > 0) {
        throw new BadRequestException('Booking is already paid.');
      }
      if (booking.status !== 'accepted') {
        throw new BadRequestException(`Only an accepted booking can be paid (current status: ${booking.status}).`);
      }
      // Block wallet credit payment if a Razorpay order for this booking is already captured or in-flight.
      const existingProviderOrders = (await tx.customerRazorpayOrder?.findMany?.({
        where: {
          bookingId,
          customerId,
          status: { in: ['paid', 'created'] },
        },
        select: { orderId: true, status: true, description: true },
        take: 10,
      })) || [];
      const blockingOrder = existingProviderOrders.find(
        (ord: any) =>
          !/^(TIP|EXT):/.test(String(ord?.description || '')),
      );
      if (blockingOrder) {
        if (blockingOrder.status === 'paid') {
          throw new ConflictException(
            'Payment for this booking was already captured on Razorpay. Refresh status instead of paying with credits.',
          );
        }
        throw new ConflictException(
          'A Razorpay checkout order is still pending for this booking. Complete, cancel, or reconcile that order before paying with credits.',
        );
      }
      // Enforce authoritative paymentDueAt (10m Book Now / 15m Same-day / 30m Advance, capped for travel buffer).
      if (booking.acceptedAt) {
        const acceptedAtDate = new Date(booking.acceptedAt);
        const startDate = new Date(booking.date || 0);
        if (Number.isFinite(acceptedAtDate.getTime()) && acceptedAtDate.getTime() > 0) {
          const { holdMinutes, paymentDueAt } = bookingPaymentWindow(booking, acceptedAtDate, startDate);
          if (Date.now() >= paymentDueAt.getTime()) {
            throw new BadRequestException(
              `The ${holdMinutes}-minute payment hold for this accepted booking has expired. Please request a new slot.`,
            );
          }
        }
      }
      const amount = Math.round(Number(booking.totalAmount) * 100) / 100;
      if (!Number.isFinite(amount) || amount <= 0) {
        throw new BadRequestException('Booking amount must be greater than zero.');
      }

      const wallet = await tx.customerWallet.findUnique({ where: { customerId } });
      if (!wallet) throw new NotFoundException('Credits wallet not found');

      const bucket: 'paid' | 'promo' | 'test' = requestedBucket || (isProd ? 'paid' : 'test');
      if (bucket === 'test' && isProd) {
        throw new ForbiddenException('Test credits cannot be used in production.');
      }
      if (bucket === 'test' && booking.paymentMode === 'live') {
        throw new ForbiddenException('Test credits cannot pay a live booking.');
      }

      const field =
        bucket === 'promo' ? 'promoCredits' : bucket === 'test' ? 'testCredits' : 'paidCredits';
      const bucketBalance = Number((wallet as any)[field] ?? 0);
      if (bucketBalance < amount) {
        throw new BadRequestException(
          `Insufficient ${bucket} credits (available ₹${bucketBalance}, required ₹${amount}).`,
        );
      }

      // Claim the booking atomically FIRST so two concurrent credit payments can NEVER double-deduct.
      const claimedBooking = tx.customerBooking.updateMany
        ? await tx.customerBooking.updateMany({
            where: {
              id: bookingId,
              customerId,
              status: 'accepted',
              paymentStatus: { notIn: ['completed', 'paid'] },
            } as any,
            data: {
              status: 'confirmed',
              paymentStatus: 'completed',
              paymentMode: bucket === 'test' ? 'test' : 'live',
              creditPaidAmount: amount,
              creditPaidBucket: bucket,
            } as any,
          })
        : { count: 1 };
      if (!claimedBooking.count) {
        throw new BadRequestException('Booking is already paid or cancelled.');
      }

      const debited = await tx.customerWallet.updateMany({
        where: {
          customerId,
          [field]: { gte: amount },
          balance: { gte: amount },
        } as any,
        data: {
          [field]: { decrement: amount },
          balance: { decrement: amount },
        } as any,
      });
      if (!debited.count) {
        throw new BadRequestException('Insufficient credits balance. Please retry.');
      }

      const refId = `CR_PAY_${bookingId.slice(-8)}_${Date.now()}`;
      if (!tx.customerBooking.updateMany) {
        await tx.customerBooking.update({
          where: { id: bookingId },
          data: {
            status: 'confirmed',
            paymentStatus: 'completed',
            paymentMode: bucket === 'test' ? 'test' : 'live',
            creditPaidAmount: amount,
            creditPaidBucket: bucket,
          } as any,
        });
      }

      const txRecord = await tx.customerTransaction.create({
        data: {
          customerId,
          bookingId,
          type: 'session_payment',
          amount,
          description: `${bucket === 'test' ? '[TEST MODE] ' : ''}Booking paid with CoBuddy Credits (${bucket})`,
          paymentSource: `CoBuddy Credits (${bucket})`,
          referenceId: refId,
          creditBucket: bucket,
          isTestMode: bucket === 'test',
          status: 'completed',
        } as any,
      });

      const fresh = await tx.customerWallet.findUnique({ where: { customerId } });
      return {
        success: true,
        bookingId,
        bucket,
        amountPaid: amount,
        isTestMode: bucket === 'test',
        balance: fresh?.balance ?? 0,
        referenceId: refId,
        bookingSnapshot: {
          id: booking.id,
          bookingRef: booking.bookingRef,
          customerId: booking.customerId,
          companionId: booking.companionId,
          companionName: booking.companionName,
          activityName: booking.activityName,
          venueName: booking.venueName,
          venueAddress: booking.venueAddress,
          venueArea: booking.venueArea,
          venueCity: booking.venueCity,
          date: booking.date,
          durationHours: booking.durationHours,
          totalAmount: booking.totalAmount,
          platformFee: booking.platformFee,
          baseTotal: booking.baseTotal,
        },
        transaction: this.buildTransactionResponse(txRecord),
      };
    });

    // Best-effort S2S sync to Companion & Admin after atomic ledger commit
    if (this.companionClient) {
      const b = result.bookingSnapshot;
      const startTime = b.date ? new Date(b.date) : new Date();
      const durationMins = Math.max(30, Math.round(Number(b.durationHours || 1) * 60));
      const endTime = new Date(startTime.getTime() + durationMins * 60 * 1000);
      const adminPayload: Record<string, any> = {
        bookingId: b.id,
        bookingRef: b.bookingRef,
        customerId: b.customerId,
        companionId: b.companionId,
        companionName: b.companionName || 'Companion',
        cityName: b.venueCity || undefined,
        activityName: b.activityName,
        venueName: b.venueName,
        venueAddress: b.venueAddress || undefined,
        venueArea: b.venueArea || undefined,
        venueCity: b.venueCity || undefined,
        startTime: startTime.toISOString(),
        endTime: endTime.toISOString(),
        durationMins,
        status: 'confirmed',
        bookingAmount: b.totalAmount,
        platformFeeAmount: b.platformFee,
        companionNetAmount: b.baseTotal,
        paymentStatus: 'completed',
        eventTimestamp: new Date().toISOString(),
        eventId: `credit_pay_${result.referenceId}`,
        ...(result.isTestMode ? { cancelReason: '[TEST_MODE_NO_REAL_CHARGE]' } : {}),
      };
      void Promise.allSettled([
        this.companionClient.syncBookingToAdmin?.(adminPayload),
        this.companionClient.syncBookingPaymentStatus?.(b.id, 'paid'),
      ]);
    }

    const { bookingSnapshot: _omit, referenceId: _ref, ...publicResponse } = result;
    return publicResponse;
  }
  private buildTransactionResponse(tx: any) {
    return {
      id: tx.id,
      type: tx.type,
      amount: tx.amount,
      description: tx.description,
      paymentSource: tx.paymentSource,
      referenceId: tx.referenceId,
      creditBucket: tx.creditBucket ?? null,
      isTestMode: Boolean(tx.isTestMode),
      status: tx.status,
      positive: ['add_money', 'refund', 'escrow_release'].includes(tx.type),
      createdAt: tx.createdAt,
      booking: tx.booking ? {
        id: tx.booking.id,
        activityName: tx.booking.activityName,
        companionName: tx.booking.companionName,
      } : null,
    };
  }
}
