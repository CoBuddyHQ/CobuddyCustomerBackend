import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { SessionExtensionService } from './session-extension.service';
import { SessionService } from './session.service';

describe('SessionExtensionService', () => {
  const baseStart = new Date('2026-12-24T12:00:00.000Z');
  const baseEnd = new Date('2026-12-24T13:00:00.000Z');

  function makeSession(overrides: Record<string, any> = {}) {
    return {
      id: 'sess-1',
      bookingId: 'book-1',
      customerId: 'cust-1',
      companionId: 'comp-1',
      status: 'active',
      checkInTime: baseStart,
      endsAt: baseEnd,
      totalMinutes: 60,
      extensionMinutes: 0,
      version: 1,
      booking: {
        id: 'book-1',
        bookingRef: 'KB-1001',
        customerId: 'cust-1',
        companionId: 'comp-1',
        status: 'in_progress',
        baseRate: 1000,
        durationHours: 1,
        totalAmount: 1330,
        platformFee: 150,
        taxAmount: 180,
      },
      ...overrides,
    };
  }

  it('computes authoritative server-side extension pricing breakdown', () => {
    const service = new SessionExtensionService({} as any);
    const pricing = service.computeExtensionPricing(1000, 30, 0.15, 0.18);
    expect(pricing).toEqual({
      hourlyRate: 1000,
      priceAmount: 500,
      platformFee: 75,
      taxAmount: 90,
      totalPayable: 665,
      companionEarning: 500,
      currency: 'INR',
    });
  });

  it('creates a PENDING extension request without changing session timers', async () => {
    const session = makeSession();
    const prisma: any = {
      customerSession: { findFirst: jest.fn().mockResolvedValue(session), update: jest.fn() },
      customerSessionExtension: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(({ data }) => ({
          id: 'ext-1',
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
      },
      customer: { findUnique: jest.fn().mockResolvedValue({ name: 'Avinash Shukla' }) },
    };
    const companionClient = {
      getMasterDataBundle: jest.fn().mockResolvedValue(null),
      notifySessionExtension: jest.fn().mockResolvedValue({ synced: true }),
    };
    const chatGateway = { emitSessionExtensionUpdated: jest.fn() };
    const service = new SessionExtensionService(
      prisma,
      companionClient as any,
      undefined,
      chatGateway as any,
    );

    const result = await service.createExtensionRequest('cust-1', 'sess-1', 30, 'idem-1');

    expect(result.extension?.status).toBe('PENDING');
    expect(result.extension?.totalPayable).toBe(665);
    expect(result.session.endsAt).toBe(baseEnd.toISOString());
    expect(result.session.durationMinutes).toBe(60);
    expect(result.session.extensionMinutes).toBe(0);
    expect(prisma.customerSession.update).not.toHaveBeenCalled();
    expect(companionClient.notifySessionExtension).toHaveBeenCalledWith(
      'book-1',
      expect.objectContaining({
        extensionId: 'ext-1',
        status: 'PENDING',
        extraMinutes: 30,
        companionEarning: 500,
        customerInitials: 'A.S.',
        event: 'requested',
      }),
    );
    expect(chatGateway.emitSessionExtensionUpdated).toHaveBeenCalled();
  });

  it('blocks duplicate active extension requests on the same session', async () => {
    const prisma: any = {
      customerSession: { findFirst: jest.fn().mockResolvedValue(makeSession()) },
      customerSessionExtension: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue({ id: 'ext-active', status: 'PENDING' }),
      },
    };
    const service = new SessionExtensionService(prisma);
    await expect(service.createExtensionRequest('cust-1', 'sess-1', 30)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('rejects extension request after session has ended', async () => {
    const prisma: any = {
      customerSession: {
        findFirst: jest.fn().mockResolvedValue(makeSession({ status: 'completed' })),
      },
    };
    const service = new SessionExtensionService(prisma);
    await expect(service.createExtensionRequest('cust-1', 'sess-1', 30)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('leaves timer unchanged on companion decline and accept (before payment)', async () => {
    const ext = {
      id: 'ext-1',
      sessionId: 'sess-1',
      bookingId: 'book-1',
      customerId: 'cust-1',
      companionId: 'comp-1',
      extraMinutes: 30,
      hourlyRate: 1000,
      priceAmount: 500,
      platformFee: 75,
      taxAmount: 90,
      totalPayable: 665,
      companionEarning: 500,
      currency: 'INR',
      status: 'PENDING',
      currentEndTime: baseEnd,
      proposedEndTime: new Date(baseEnd.getTime() + 30 * 60_000),
      expiresAt: new Date(Date.now() + 120_000),
      version: 1,
      auditLog: [],
      session: makeSession(),
    };
    const prisma: any = {
      customerSessionExtension: {
        findFirst: jest.fn().mockResolvedValue(ext),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customerSession: { update: jest.fn() },
      customerNotification: { create: jest.fn().mockResolvedValue({}) },
    };
    const service = new SessionExtensionService(prisma);

    const declined = await service.handleCompanionResponse('book-1', 'ext-1', {
      action: 'decline',
      companionId: 'comp-1',
      reason: 'Next booking',
    });
    expect(declined.extension?.status).toBe('DECLINED');
    expect(declined.session?.endsAt).toBe(baseEnd.toISOString());
    expect(prisma.customerSession.update).not.toHaveBeenCalled();

    const accepted = await service.handleCompanionResponse('book-1', 'ext-1', {
      action: 'accept',
      companionId: 'comp-1',
    });
    expect(accepted.extension?.status).toBe('ACCEPTED');
    expect(accepted.session?.endsAt).toBe(baseEnd.toISOString());
    expect(prisma.customerSession.update).not.toHaveBeenCalled();
  });

  it('rejects payment while still PENDING (no approval bypass)', async () => {
    const prisma: any = {
      customerSession: { findFirst: jest.fn().mockResolvedValue(makeSession()) },
      customerSessionExtension: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue({
          id: 'ext-1',
          sessionId: 'sess-1',
          bookingId: 'book-1',
          customerId: 'cust-1',
          status: 'PENDING',
          expiresAt: new Date(Date.now() + 120_000),
        }),
      },
    };
    const service = new SessionExtensionService(prisma);
    await expect(
      service.initiateOrPayExtension('cust-1', 'sess-1', 'ext-1', 'razorpay'),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('atomically pays accepted extension with isolated test credits and syncs Companion + Admin', async () => {
    const ext = {
      id: 'ext-1',
      sessionId: 'sess-1',
      bookingId: 'book-1',
      customerId: 'cust-1',
      companionId: 'comp-1',
      extraMinutes: 30,
      hourlyRate: 1000,
      priceAmount: 500,
      platformFee: 75,
      taxAmount: 90,
      totalPayable: 665,
      companionEarning: 500,
      currency: 'INR',
      status: 'ACCEPTED',
      isTestMode: true,
      currentEndTime: baseEnd,
      proposedEndTime: new Date(baseEnd.getTime() + 30 * 60_000),
      expiresAt: new Date(Date.now() + 300_000),
      version: 2,
      auditLog: [],
    };
    const updatedSession = makeSession({
      endsAt: new Date(baseEnd.getTime() + 30 * 60_000),
      totalMinutes: 90,
      extensionMinutes: 30,
      version: 2,
      booking: {
        ...makeSession().booking,
        durationHours: 1.5,
        totalAmount: 1995,
        platformFee: 225,
        taxAmount: 270,
      },
    });
    const tx: any = {
      customerWallet: {
        findUnique: jest.fn().mockResolvedValue({ balance: 1000, testCredits: 1000, paidCredits: 0 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customerSessionExtension: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customerSession: {
        update: jest.fn().mockResolvedValue(updatedSession),
      },
      customerBooking: {
        update: jest.fn().mockResolvedValue(updatedSession.booking),
      },
      customerTransaction: {
        create: jest.fn().mockResolvedValue({ id: 'tx-1' }),
      },
    };
    const prisma: any = {
      customerSession: { findFirst: jest.fn().mockResolvedValue(makeSession()) },
      customerSessionExtension: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(ext),
        findUnique: jest.fn().mockResolvedValue({
          ...ext,
          status: 'PAID',
          paymentId: 'EXTCRED_1',
          settledAt: new Date(),
          session: updatedSession,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customerNotification: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn((cb: any) => cb(tx)),
    };
    const companionClient = {
      applyPaidSessionExtension: jest.fn().mockResolvedValue({ synced: true }),
      syncBookingToAdmin: jest.fn().mockResolvedValue(true),
    };
    const chatGateway = {
      emitSessionUpdated: jest.fn(),
      emitSessionExtensionUpdated: jest.fn(),
    };
    const service = new SessionExtensionService(
      prisma,
      companionClient as any,
      undefined,
      chatGateway as any,
    );

    const res = await service.initiateOrPayExtension('cust-1', 'sess-1', 'ext-1', 'credits');
    expect(res.paid).toBe(true);
    expect(res.session.durationMinutes).toBe(90);
    expect(res.session.extensionMinutes).toBe(30);
    expect(tx.customerWallet.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ testCredits: { gte: 665 } }),
      }),
    );
    expect(companionClient.applyPaidSessionExtension).toHaveBeenCalledWith(
      'book-1',
      expect.objectContaining({
        extensionId: 'ext-1',
        extraMinutes: 30,
        companionEarning: 500,
        totalMinutes: 90,
        extensionMinutes: 30,
      }),
    );
    expect(companionClient.syncBookingToAdmin).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: 'book-1',
        status: 'extended',
        durationMins: 90,
        bookingAmount: 1995,
        eventId: 'ext_paid_ext-1',
      }),
    );
  });

  it('keeps legacy settlePaidExtensionInTx idempotent on duplicate settlement', async () => {
    const tx: any = {
      customerSessionExtension: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'ext-1',
          customerId: 'cust-1',
          bookingId: 'book-1',
          status: 'PAID',
          session: makeSession(),
        }),
        updateMany: jest.fn(),
      },
    };
    const service = new SessionExtensionService({} as any);
    const res = await service.settlePaidExtensionInTx(tx, 'ext-1', 'cust-1', 'ord-1', 'pay-1');
    expect(res.applied).toBe(false);
    expect(tx.customerSessionExtension.updateMany).not.toHaveBeenCalled();
  });

  it('keeps original end time when payment fails', async () => {
    const ext = {
      id: 'ext-1',
      sessionId: 'sess-1',
      bookingId: 'book-1',
      customerId: 'cust-1',
      extraMinutes: 30,
      priceAmount: 500,
      companionEarning: 500,
      currentEndTime: baseEnd,
      proposedEndTime: new Date(baseEnd.getTime() + 30 * 60_000),
      expiresAt: new Date(Date.now() + 180_000),
      status: 'PAYMENT_PENDING',
      version: 2,
      auditLog: [],
      session: makeSession(),
    };
    const prisma: any = {
      customerSessionExtension: {
        findUnique: jest.fn().mockResolvedValue(ext),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customerSession: { update: jest.fn() },
    };
    const chatGateway = { emitSessionExtensionUpdated: jest.fn() };
    const service = new SessionExtensionService(prisma, undefined, undefined, chatGateway as any);
    await service.markExtensionPaymentFailed('ext-1', 'Card declined');
    expect(prisma.customerSession.update).not.toHaveBeenCalled();
    expect(chatGateway.emitSessionExtensionUpdated).toHaveBeenCalledWith(
      'book-1',
      'cust-1',
      expect.objectContaining({
        extension: expect.objectContaining({ status: 'FAILED', declineReason: 'Card declined' }),
      }),
    );
  });

  it('rejects legacy direct extendSession even if ALLOW_SIMULATED_PAYMENTS is set', async () => {
    process.env.ALLOW_SIMULATED_PAYMENTS = 'true';
    const service = new SessionService({ customerSession: { findFirst: jest.fn() } } as any);
    await expect(service.extendSession('cust-1', 'sess-1', 30)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    await expect(service.extendSession('cust-1', 'sess-1', 5)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('reuses open extension order without version churn and handles concurrent settlement race', async () => {
    const ext = {
      id: 'ext-reuse-1',
      sessionId: 'sess-1',
      bookingId: 'book-1',
      customerId: 'cust-1',
      companionId: 'comp-1',
      extraMinutes: 30,
      hourlyRate: 1000,
      priceAmount: 500,
      platformFee: 75,
      taxAmount: 90,
      totalPayable: 665,
      companionEarning: 500,
      currency: 'INR',
      status: 'PAYMENT_PENDING',
      orderId: 'order_ext_1',
      currentEndTime: baseEnd,
      proposedEndTime: new Date(baseEnd.getTime() + 30 * 60_000),
      expiresAt: new Date(Date.now() + 180_000),
      version: 2,
      auditLog: [],
    };
    const prisma: any = {
      customerSession: { findFirst: jest.fn().mockResolvedValue(makeSession()) },
      customerSessionExtension: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(ext),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const paymentService: any = {
      createExtensionOrder: jest.fn().mockResolvedValue({
        orderId: 'order_ext_1',
        amount: 66500,
        currency: 'INR',
        reused: true,
        checkoutPath: '/payments/checkout/order_ext_1?token=abc',
      }),
    };
    const service = new SessionExtensionService(
      prisma,
      undefined,
      undefined,
      undefined,
      undefined,
      paymentService,
    );

    const reusedRes = await service.initiateOrPayExtension('cust-1', 'sess-1', 'ext-reuse-1', 'razorpay');
    expect(reusedRes.paid).toBe(false);
    expect((reusedRes as any).reused).toBe(true);
    expect(prisma.customerSessionExtension.updateMany).not.toHaveBeenCalled();

    // If order changed and concurrent payment settled first, updateMany returns 0 -> return paid:true
    paymentService.createExtensionOrder.mockResolvedValue({
      orderId: 'order_ext_2',
      amount: 66500,
      currency: 'INR',
      reused: false,
      checkoutPath: '/payments/checkout/order_ext_2?token=def',
    });
    prisma.customerSessionExtension.findFirst
      .mockResolvedValueOnce(ext)
      .mockResolvedValueOnce({ ...ext, status: 'PAID', paymentId: 'pay_race_1' });
    const raceRes = await service.initiateOrPayExtension('cust-1', 'sess-1', 'ext-reuse-1', 'razorpay');
    expect(raceRes.paid).toBe(true);
    expect((raceRes as any).duplicate).toBe(true);
  });
});
