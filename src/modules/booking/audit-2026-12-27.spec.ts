import { BadRequestException } from '@nestjs/common';
import { BookingService } from './booking.service';
import { SessionService } from '../session/session.service';
import { WalletService } from '../wallet/wallet.service';
import { ChatService } from '../chat/chat.service';
import { PaymentService } from '../payment/payment.service';
import * as refundUtil from '../payment/refund-policy.util';

describe('CoBuddy 2026-12-27 Flow Audit Regressions (Customer Backend)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('#01 retryRefund does not decrement wallet pendingRefunds when no pending row transitions', async () => {
    jest
      .spyOn(refundUtil, 'lookupAndSafelyIssueRazorpayRefund')
      .mockResolvedValue({
        state: 'failed',
        refundId: 'rfnd_retry_fail',
        isTestMode: true,
        error: 'provider_failed',
      } as any);

    const updateManyWallet = jest.fn();
    const tx = {
      customerBooking: { update: jest.fn().mockResolvedValue({}) },
      customerTransaction: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      customerWallet: { updateMany: updateManyWallet },
    };

    const prisma = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk-a',
          customerId: 'cust-1',
          status: 'cancelled',
          paymentStatus: 'completed',
          paymentMode: 'test',
          refundStatus: 'failed',
          refundMethod: 'original_payment',
          refundAmount: 500,
          refundId: 'rfnd_old',
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customerRazorpayOrder: {
        findMany: jest.fn().mockResolvedValue([
          {
            orderId: 'order_1',
            paymentId: 'pay_1',
            status: 'paid',
            amount: 500,
            isTestMode: true,
          },
        ]),
      },
      $transaction: jest.fn().mockImplementation((fn: any) => fn(tx)),
    };

    const prevKey = process.env.RAZORPAY_KEY_ID;
    const prevSec = process.env.RAZORPAY_KEY_SECRET;
    process.env.RAZORPAY_KEY_ID = 'rzp_test_audit';
    process.env.RAZORPAY_KEY_SECRET = 'secret_audit';
    try {
      const service = new BookingService(prisma as any);
      (service as any).getRazorpayClient = () => ({});

      await service.retryRefund('cust-1', 'bk-a');
      expect(updateManyWallet).not.toHaveBeenCalled();
    } finally {
      if (prevKey === undefined) delete process.env.RAZORPAY_KEY_ID;
      else process.env.RAZORPAY_KEY_ID = prevKey;
      if (prevSec === undefined) delete process.env.RAZORPAY_KEY_SECRET;
      else process.env.RAZORPAY_KEY_SECRET = prevSec;
    }
  });

  it('#01 retryRefund decrements wallet pendingRefunds only by THIS booking transitioned pending rows', async () => {
    jest
      .spyOn(refundUtil, 'lookupAndSafelyIssueRazorpayRefund')
      .mockResolvedValue({
        state: 'processed',
        refundId: 'rfnd_ok',
        isTestMode: true,
      } as any);

    const updateManyWallet = jest.fn().mockResolvedValue({ count: 1 });
    const tx = {
      customerBooking: { update: jest.fn().mockResolvedValue({}) },
      customerTransaction: {
        findMany: jest.fn().mockResolvedValue([{ id: 'tx-a', amount: 300 }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customerWallet: { updateMany: updateManyWallet },
    };

    const prisma = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk-a',
          customerId: 'cust-1',
          status: 'cancelled',
          paymentStatus: 'completed',
          paymentMode: 'test',
          refundStatus: 'failed',
          refundMethod: 'original_payment',
          refundAmount: 500,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customerRazorpayOrder: {
        findMany: jest.fn().mockResolvedValue([
          {
            orderId: 'order_1',
            paymentId: 'pay_1',
            status: 'paid',
            amount: 500,
            isTestMode: true,
          },
        ]),
      },
      $transaction: jest.fn().mockImplementation((fn: any) => fn(tx)),
    };

    const prevKey = process.env.RAZORPAY_KEY_ID;
    const prevSec = process.env.RAZORPAY_KEY_SECRET;
    process.env.RAZORPAY_KEY_ID = 'rzp_test_audit';
    process.env.RAZORPAY_KEY_SECRET = 'secret_audit';
    try {
      const service = new BookingService(prisma as any);
      (service as any).getRazorpayClient = () => ({});

      await service.retryRefund('cust-1', 'bk-a');
      expect(updateManyWallet).toHaveBeenCalledWith({
        where: { customerId: 'cust-1', pendingRefunds: { gte: 300 } },
        data: { pendingRefunds: { decrement: 300 } },
      });
    } finally {
      if (prevKey === undefined) delete process.env.RAZORPAY_KEY_ID;
      else process.env.RAZORPAY_KEY_ID = prevKey;
      if (prevSec === undefined) delete process.env.RAZORPAY_KEY_SECRET;
      else process.env.RAZORPAY_KEY_SECRET = prevSec;
    }
  });

  it('#02 Customer checkIn rejects next-day booking (>30 min before start)', async () => {
    const tomorrow = new Date(Date.now() + 24 * 60 * 60_000);
    const prisma = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk-tomorrow',
          customerId: 'cust-1',
          companionId: 'comp-1',
          status: 'confirmed',
          paymentStatus: 'completed',
          date: tomorrow,
          durationHours: 1,
        }),
      },
    };
    const service = new SessionService(prisma as any);
    await expect(service.checkIn('cust-1', 'bk-tomorrow')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('#06 Wallet credit payment rejects booking whose payment hold expired', async () => {
    const acceptedAt = new Date(Date.now() - 60 * 60_000); // 60 min ago
    const startTomorrow = new Date(Date.now() + 26 * 60 * 60_000); // 30-min hold
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk-exp',
          customerId: 'cust-1',
          status: 'accepted',
          paymentStatus: 'pending',
          creditPaidAmount: 0,
          acceptedAt,
          date: startTomorrow,
          totalAmount: 1000,
        }),
      },
    };
    const prisma = {
      $transaction: jest.fn().mockImplementation((fn: any) => fn(tx)),
    };
    const service = new WalletService(prisma as any);
    await expect(service.payBookingWithCredits('cust-1', 'bk-exp')).rejects.toThrow(
      /payment hold/i,
    );
  });

  it('#06 Razorpay createOrder rejects new order when payment hold expired', async () => {
    const prevKey = process.env.RAZORPAY_KEY_ID;
    const prevSec = process.env.RAZORPAY_KEY_SECRET;
    process.env.RAZORPAY_KEY_ID = 'rzp_test_audit';
    process.env.RAZORPAY_KEY_SECRET = 'secret_audit';
    try {
      const acceptedAt = new Date(Date.now() - 60 * 60_000); // 60 min ago
      const startTomorrow = new Date(Date.now() + 26 * 60 * 60_000); // 30-min hold
      const prisma = {
        customerBooking: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'bk-exp-rzp',
            customerId: 'cust-1',
            status: 'accepted',
            paymentStatus: 'pending',
            totalAmount: 1000,
            acceptedAt,
            date: startTomorrow,
            activityName: 'Coffee',
          }),
        },
        customerRazorpayOrder: {
          findMany: jest.fn().mockResolvedValue([]),
        },
      };
      const service = new PaymentService(prisma as any);
      await expect(service.createOrder('cust-1', 'bk-exp-rzp')).rejects.toThrow(
        /payment hold/i,
      );
    } finally {
      if (prevKey === undefined) delete process.env.RAZORPAY_KEY_ID;
      else process.env.RAZORPAY_KEY_ID = prevKey;
      if (prevSec === undefined) delete process.env.RAZORPAY_KEY_SECRET;
      else process.env.RAZORPAY_KEY_SECRET = prevSec;
    }
  });

  it('#07 SessionService enriches venue lat/lng from cached master bundle', async () => {
    const companionClient = {
      getCachedMasterBundle: jest.fn().mockReturnValue({
        venues: [
          {
            id: 'venue-1',
            name: 'Third Wave Coffee',
            lat: 12.9352,
            lng: 77.6245,
          },
        ],
      }),
    };
    const now = new Date();
    const prisma = {
      customerSession: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'sess-1',
          bookingId: 'bk-1',
          customerId: 'cust-1',
          companionId: 'comp-1',
          status: 'active',
          checkInTime: now,
          createdAt: now,
          totalMinutes: 60,
          booking: {
            id: 'bk-1',
            bookingRef: 'CB-101',
            venueId: 'venue-1',
            venueName: 'Third Wave Coffee',
            venueCity: 'Bengaluru',
            durationHours: 1,
          },
        }),
      },
    };
    const service = new SessionService(prisma as any, companionClient as any);
    const res = await service.getSessionById('cust-1', 'sess-1');
    expect((res as any).venue).toMatchObject({
      venueId: 'venue-1',
      lat: 12.9352,
      lng: 77.6245,
      latitude: 12.9352,
      longitude: 77.6245,
    });
  });

  it('#08 ChatService retries Companion HTTP 503 and returns relayStatus: failed', async () => {
    const prevSecret = process.env.INTERNAL_SERVICE_SECRET;
    process.env.INTERNAL_SERVICE_SECRET = 'test-s2s-secret';
    const fetchSpy = jest
      .spyOn(global, 'fetch' as any)
      .mockResolvedValue({ ok: false, status: 503 } as any);
    try {
      const prisma = {
        $transaction: jest.fn().mockImplementation(async (ops: any[]) => Promise.all(ops)),
        customerConversation: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'conv-1',
            customerId: 'cust-1',
            companionId: 'comp-1',
            bookingId: 'bk-1',
            status: 'active',
            isConcierge: false,
          }),
          findFirst: jest.fn().mockResolvedValue({
            id: 'conv-1',
            customerId: 'cust-1',
            companionId: 'comp-1',
            bookingId: 'bk-1',
            status: 'active',
            isConcierge: false,
          }),
          update: jest.fn().mockResolvedValue({}),
        },
        customerBooking: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'bk-1',
            customerId: 'cust-1',
            companionId: 'comp-1',
            status: 'confirmed',
            paymentStatus: 'completed',
          }),
        },
        customerBlock: { findFirst: jest.fn().mockResolvedValue(null) },
        customerMessage: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({
            id: 'msg-1',
            conversationId: 'conv-1',
            senderId: 'cust-1',
            senderType: 'customer',
            text: 'Hello there',
            type: 'text',
            status: 'sent',
            createdAt: new Date(),
          }),
        },
      };
      const gateway = {
        emitNewMessage: jest.fn(),
        broadcastMessage: jest.fn(),
        broadcastNewMessage: jest.fn(),
        isUserOnline: jest.fn().mockReturnValue(true),
      };
      const service = new ChatService(prisma as any, gateway as any);
      const sent = await service.sendMessage(
        { role: 'customer', id: 'cust-1' },
        'conv-1',
        { text: 'Hello there' },
      );
      expect(sent.relayStatus).toBe('failed');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      if (prevSecret === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
      else process.env.INTERNAL_SERVICE_SECRET = prevSecret;
    }
  });
});
