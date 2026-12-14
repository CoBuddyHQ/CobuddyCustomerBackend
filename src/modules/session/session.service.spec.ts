import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { SessionService } from './session.service';

describe('SessionService', () => {
  it('returns the terminal session for a booking owned by the customer', async () => {
    const completedSession = {
      id: 'session-1',
      bookingId: 'booking-1',
      customerId: 'customer-1',
      status: 'completed',
      booking: { durationHours: 2 },
    };
    const prisma = {
      customerSession: { findFirst: jest.fn().mockResolvedValue(completedSession) },
    };
    const service = new SessionService(prisma as unknown as PrismaService);

    await expect(service.getSessionForBooking('customer-1', 'booking-1'))
      .resolves.toMatchObject({ id: 'session-1', bookingId: 'booking-1', status: 'completed' });
    expect(prisma.customerSession.findFirst).toHaveBeenCalledWith({
      where: { customerId: 'customer-1', bookingId: 'booking-1' },
      include: { booking: true },
      orderBy: { createdAt: 'desc' },
    });
  });

  it('does not return another customer’s booking session', async () => {
    const prisma = {
      customerSession: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const service = new SessionService(prisma as unknown as PrismaService);

    await expect(service.getSessionForBooking('customer-1', 'other-booking')).resolves.toBeNull();
    expect(prisma.customerSession.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { customerId: 'customer-1', bookingId: 'other-booking' },
    }));
  });

  it('keeps an active session current even if another booking was accepted later', async () => {
    const prisma = {
      customerSession: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'active-session', status: 'active', booking: { durationHours: 2 },
        }),
      },
    };
    const service = new SessionService(prisma as unknown as PrismaService);
    await expect(service.getCurrentSession('customer-1')).resolves.toMatchObject({ id: 'active-session' });
    expect(prisma.customerSession.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.customerSession.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { customerId: 'customer-1', status: { in: ['checked_in', 'active', 'extending'] } },
    }));
  });

  it.each([100, -50, Number.NaN])('rejects an unpaid tip through session end (%s)', async (tip) => {
    const prisma = { customerSession: { findFirst: jest.fn() } };
    const service = new SessionService(prisma as unknown as PrismaService);
    await expect(service.endSession('customer-1', 'session-1', tip)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.customerSession.findFirst).not.toHaveBeenCalled();
  });
  it('does not record a completed tip without a payment provider', async () => {
    const prisma = {
      customerSession: { findFirst: jest.fn(), update: jest.fn() },
      customerTransaction: { create: jest.fn() },
    };
    const service = new SessionService(prisma as unknown as PrismaService);

    await expect(service.submitTip('customer-1', 'session-1', 100))
      .rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.customerSession.findFirst).not.toHaveBeenCalled();
    expect(prisma.customerSession.update).not.toHaveBeenCalled();
    expect(prisma.customerTransaction.create).not.toHaveBeenCalled();
  });

  it('refuses check-in when the accepted Companion session pass did not sync', async () => {
    const tx = {
      customerSession: { findUnique: jest.fn().mockResolvedValue({ id: 'session-1', status: 'upcoming', passCode: null }) },
      customerBooking: { update: jest.fn() },
    };
    const prisma = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'booking-1',
          status: 'confirmed',
          paymentStatus: 'completed',
          durationHours: 2,
        }),
      },
      $transaction: jest.fn((callback: (transaction: typeof tx) => unknown) => callback(tx)),
    };
    const service = new SessionService(prisma as unknown as PrismaService);

    await expect(service.checkIn('customer-1', 'booking-1')).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(tx.customerSession.findUnique).toHaveBeenCalled();
    expect(tx.customerBooking.update).not.toHaveBeenCalled();
  });

  it('reuses the Companion-issued pass and records check-in only after it exists', async () => {
    const existingSession = { id: 'session-1', status: 'upcoming', passCode: 'test-pass-code' };
    const updatedSession = {
      ...existingSession,
      status: 'checked_in',
      checkInTime: new Date('2026-10-20T10:00:00.000Z'),
      booking: { durationHours: 2 },
    };
    const tx = {
      customerSession: {
        findUnique: jest.fn().mockResolvedValue(existingSession),
        update: jest.fn().mockResolvedValue(updatedSession),
      },
      customerBooking: { update: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'booking-1',
          status: 'confirmed',
          paymentStatus: 'completed',
          durationHours: 2,
        }),
      },
      $transaction: jest.fn((callback: (transaction: typeof tx) => unknown) => callback(tx)),
    };
    const service = new SessionService(prisma as unknown as PrismaService);

    const result = await service.checkIn('customer-1', 'booking-1');

    expect(result).toMatchObject({ status: 'checked_in', passCode: 'test-pass-code', durationMinutes: 120 });
    expect(tx.customerSession.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'session-1' },
      data: expect.not.objectContaining({ passCode: expect.anything() }),
    }));
    expect(tx.customerBooking.update).not.toHaveBeenCalled();
  });

  it('rejects check-in on an unpaid accepted booking without starting anything', async () => {
    const prisma = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'booking-unpaid',
          status: 'accepted',
          paymentStatus: 'pending',
          durationHours: 2,
        }),
      },
      $transaction: jest.fn(),
    };
    const service = new SessionService(prisma as unknown as PrismaService);

    await expect(service.checkIn('customer-1', 'booking-unpaid'))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('returns an already checked-in session without changing its pass code', async () => {
    const existingSession = { id: 'session-1', status: 'checked_in', passCode: 'test-pass-code' };
    const tx = {
      customerSession: { findUnique: jest.fn().mockResolvedValue(existingSession), update: jest.fn() },
      customerBooking: { update: jest.fn() },
    };
    const prisma = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'booking-1',
          status: 'confirmed',
          paymentStatus: 'completed',
          durationHours: 1,
        }),
      },
      $transaction: jest.fn((callback: (transaction: typeof tx) => unknown) => callback(tx)),
    };
    const service = new SessionService(prisma as unknown as PrismaService);

    const result = await service.checkIn('customer-1', 'booking-1');

    expect(result.passCode).toBe('test-pass-code');
    expect(tx.customerSession.update).not.toHaveBeenCalled();
    expect(tx.customerBooking.update).not.toHaveBeenCalled();
  });

  it('does not extend the customer session without Companion approval and payment processing', async () => {
    const prisma = {
      customerSession: { findFirst: jest.fn(), update: jest.fn() },
    };
    const service = new SessionService(prisma as unknown as PrismaService);

    await expect(service.extendSession('customer-1', 'session-1', 30))
      .rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.customerSession.findFirst).not.toHaveBeenCalled();
    expect(prisma.customerSession.update).not.toHaveBeenCalled();
  });

  it('does not locally complete a session when Companion Backend fails to confirm', async () => {
    const session = { id: 'session-1', bookingId: 'booking-1', customerId: 'customer-1', status: 'active' };
    const prisma = {
      customerSession: { findFirst: jest.fn().mockResolvedValue(session), update: jest.fn() },
      customerBooking: { update: jest.fn() },
      $transaction: jest.fn(),
    };
    const companionClient = {
      completeSession: jest.fn().mockRejectedValue(new ServiceUnavailableException('Companion unavailable')),
    };
    const service = new SessionService(prisma as unknown as PrismaService, companionClient as any);

    await expect(service.endSession('customer-1', 'session-1'))
      .rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(companionClient.completeSession).toHaveBeenCalledWith('booking-1', { notes: 'Ended by customer' });
    expect(prisma.customerSession.update).not.toHaveBeenCalled();
    expect(prisma.customerBooking.update).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('updates customer records only after Companion confirms completion', async () => {
    const session = {
      id: 'session-1', bookingId: 'booking-1', customerId: 'customer-1', companionId: 'companion-1',
      status: 'active', booking: { companionName: 'Companion' },
    };
    const completedAt = new Date('2026-10-31T10:00:00.000Z');
    const updatedSession = { ...session, status: 'completed', checkOutTime: completedAt };
    const tx = {
      customerSession: { update: jest.fn().mockResolvedValue(updatedSession) },
      customerBooking: { update: jest.fn().mockResolvedValue({}) },
      customerNotification: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      customerSession: { findFirst: jest.fn().mockResolvedValue(session) },
      $transaction: jest.fn((callback: (transaction: typeof tx) => unknown) => callback(tx)),
    };
    const companionClient = {
      completeSession: jest.fn().mockResolvedValue({
        success: true,
        session: { status: 'completed', checkOutTime: completedAt.toISOString() },
      }),
    };
    const service = new SessionService(prisma as unknown as PrismaService, companionClient as any);

    await expect(service.endSession('customer-1', 'session-1')).resolves.toMatchObject({ status: 'completed' });
    expect(tx.customerSession.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'session-1' },
      data: expect.objectContaining({ status: 'completed', checkOutTime: completedAt, tipAmount: 0 }),
    }));
    expect(tx.customerBooking.update).toHaveBeenCalledWith({
      where: { id: 'booking-1' },
      data: { status: 'completed', completedAt },
    });
  });

  it('does not allow a client supplied tip to create or complete anything', async () => {
    const prisma = {
      customerSession: { findFirst: jest.fn(), update: jest.fn() },
      customerBooking: { update: jest.fn() },
      $transaction: jest.fn(),
    };
    const service = new SessionService(prisma as unknown as PrismaService);

    await expect(service.endSession('customer-1', 'session-1', 500))
      .rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('only records feedback for a completed session owned by the customer', async () => {
    const prisma = {
      customerSession: { findFirst: jest.fn().mockResolvedValue({ id: 'session-1', status: 'completed' }) },
      customerSessionFeedback: { upsert: jest.fn().mockResolvedValue({}) },
    };
    const service = new SessionService(prisma as unknown as PrismaService);

    await expect(service.submitFeedback('customer-1', 'session-1', 'up', ['Punctual']))
      .resolves.toEqual({ message: 'Feedback submitted successfully' });
    expect(prisma.customerSession.findFirst).toHaveBeenCalledWith({
      where: {
        OR: [{ id: 'session-1' }, { bookingId: 'session-1' }],
        customerId: 'customer-1',
        status: 'completed',
      },
    });
    expect(prisma.customerSessionFeedback.upsert).toHaveBeenCalled();
  });

  it('does not save feedback before session completion', async () => {
    const prisma = {
      customerSession: { findFirst: jest.fn().mockResolvedValue(null) },
      customerSessionFeedback: { upsert: jest.fn() },
    };
    const service = new SessionService(prisma as unknown as PrismaService);

    await expect(service.submitFeedback('customer-1', 'session-1', 'up', ['Punctual']))
      .rejects.toThrow('Completed session not found');
    expect(prisma.customerSessionFeedback.upsert).not.toHaveBeenCalled();
  });
});
