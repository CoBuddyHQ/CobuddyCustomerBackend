import { BookingService } from './booking.service';
import { ChatService } from '../chat/chat.service';

describe('Booking lookup fallback and cross-service call signaling', () => {
  it('resolves bookings by id, bookingRef, or linked sessionId without throwing Booking not found', async () => {
    const prisma: any = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'bk-100',
          bookingRef: 'BK-REF-100',
          customerId: 'cust-1',
          companionId: 'comp-1',
          companionName: 'Riya',
          activityName: 'Cafe',
          venueName: 'Blue Tokai',
          venueArea: 'Bandra',
          venueCity: 'Mumbai',
          venueType: 'PUBLIC',
          meetingPoint: 'Entrance',
          date: new Date('2026-12-12T10:00:00.000Z'),
          time: '10:00',
          durationHours: 2,
          baseRate: 1000,
          baseTotal: 2000,
          platformFee: 200,
          taxAmount: 36,
          totalAmount: 2236,
          status: 'completed',
          sessions: [{ id: 'sess-999', status: 'completed', passCode: '1234' }],
        }),
      },
    };

    const service = new BookingService(prisma);
    const result = await service.getBooking('cust-1', 'sess-999');

    expect(prisma.customerBooking.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          customerId: 'cust-1',
          OR: [
            { id: 'sess-999' },
            { bookingRef: 'sess-999' },
            { sessions: { some: { id: 'sess-999' } } },
          ],
        },
      }),
    );
    expect(result.id).toBe('bk-100');
    expect(result.status).toBe('completed');
    expect(result.requestStatus).toBe('completed');
  });

  it('routes inbound companion call signals to user_<customerId> room', async () => {
    const emitCallSignalToUser = jest.fn();
    const prisma: any = {
      customerBooking: {
        findFirst: jest.fn().mockResolvedValue({ customerId: 'cust-77' }),
      },
    };
    const chatService = new ChatService(prisma, { emitCallSignalToUser } as any);

    const res = await chatService.handleInboundCallRelay({
      bookingId: 'sess-77',
      signal: { callId: 'call-77', event: 'call_initiate', fromRole: 'companion', fromName: 'Ananya' },
    });

    expect(res).toEqual({ delivered: true, customerId: 'cust-77', event: 'call_initiate' });
    expect(emitCallSignalToUser).toHaveBeenCalledWith(
      'cust-77',
      expect.objectContaining({ callId: 'call-77', event: 'call_initiate' }),
    );
  });
});
