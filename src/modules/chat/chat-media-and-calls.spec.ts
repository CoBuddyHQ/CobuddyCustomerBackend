import { BadRequestException } from '@nestjs/common';
import { ChatService } from './chat.service';
import { resolveConfiguredIceServers } from './call-ice.util';

describe('ChatService deduplication, booking-scoped chat/calls, and ICE/TURN config', () => {
  it('suppresses rapid duplicate messages sent within 2 seconds even with different clientMessageIds', async () => {
    const existingRow = {
      id: 'msg-1',
      conversationId: 'conv-1',
      clientMessageId: 'cust_1',
      senderId: 'cust-1',
      senderType: 'customer',
      text: 'hn',
      attachmentUrl: null,
      createdAt: new Date(),
    };
    const prisma = {
      customerConversation: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'conv-1',
          customerId: 'cust-1',
          companionId: 'comp-1',
          bookingId: 'bk-1',
          status: 'active',
        }),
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
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(null) // clientMessageId check
          .mockResolvedValueOnce(existingRow), // rapid identical content check
        create: jest.fn(),
      },
      $transaction: jest.fn(),
    };
    const service = new ChatService(prisma as any, { broadcastNewMessage: jest.fn(), isUserOnline: jest.fn() } as any);

    const result = await service.sendMessage(
      { role: 'customer', id: 'cust-1', name: 'Avi' },
      'conv-1',
      { text: 'hn', clientMessageId: 'cust_2' },
    );

    expect(result).toBe(existingRow);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects getOrCreateCompanionConversation without bookingId (no direct-chat fallback)', async () => {
    const service = new ChatService({} as any, {} as any);
    await expect(
      service.getOrCreateCompanionConversation('cust-1', 'comp-1'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses to create a new booking conversation for unpaid/accepted bookings', async () => {
    const prisma = {
      customerBooking: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'bk-unpaid',
          customerId: 'cust-1',
          companionId: 'comp-1',
          status: 'accepted',
          paymentStatus: 'pending',
          customer: { name: 'Avi' },
        }),
      },
      customerConversation: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
      },
    };
    const service = new ChatService(prisma as any, {} as any);
    await expect(service.getOrCreateBookingConversation('cust-1', 'bk-unpaid')).rejects.toThrow(
      /verified payment/i,
    );
    expect(prisma.customerConversation.create).not.toHaveBeenCalled();
  });

  it('blocks sendMessage and call_initiate on unpaid/terminal bookings while allowing call_end cleanup', async () => {
    const prisma = {
      customerConversation: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'conv-term',
          customerId: 'cust-1',
          companionId: 'comp-1',
          bookingId: 'bk-term',
          status: 'active',
        }),
      },
      customerBooking: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'bk-term',
          customerId: 'cust-1',
          companionId: 'comp-1',
          status: 'completed',
          paymentStatus: 'completed',
        }),
      },
      customerBlock: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const service = new ChatService(prisma as any, { isUserOnline: jest.fn() } as any);
    await expect(
      service.sendMessage({ role: 'customer', id: 'cust-1' }, 'conv-term', { text: 'Still here?' }),
    ).rejects.toThrow(/ended|read-only/i);
    await expect(
      service.relayCallSignal({ role: 'customer', id: 'cust-1' }, 'conv-term', {
        callId: 'c-1',
        event: 'call_initiate',
      }),
    ).rejects.toThrow(/ended|read-only/i);

    const prevSecret = process.env.INTERNAL_SERVICE_SECRET;
    delete process.env.INTERNAL_SERVICE_SECRET;
    try {
      await expect(
        service.relayCallSignal({ role: 'customer', id: 'cust-1' }, 'conv-term', {
          callId: 'c-1',
          event: 'call_end',
        }),
      ).resolves.toMatchObject({ relayed: false });
    } finally {
      if (prevSecret === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
      else process.env.INTERNAL_SERVICE_SECRET = prevSecret;
    }
  });

  it('filters edited messages with the same safety check as new messages', async () => {
    const prisma = {
      customerConversation: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'conv-1',
          customerId: 'cust-1',
          companionId: 'comp-1',
          bookingId: 'bk-1',
          status: 'active',
        }),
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
        findFirst: jest.fn().mockResolvedValue({
          id: 'm-1',
          conversationId: 'conv-1',
          senderId: 'cust-1',
          senderType: 'customer',
          isDeleted: false,
          createdAt: new Date(),
        }),
        update: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'm-1', ...data })),
      },
      customerConversation: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'conv-1',
          customerId: 'cust-1',
          companionId: 'comp-1',
          bookingId: 'bk-1',
          status: 'active',
        }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const service = new ChatService(prisma as any, { broadcastMessageEdited: jest.fn() } as any);
    await expect(
      service.editMessage({ role: 'customer', id: 'cust-1' }, 'conv-1', 'm-1', 'pay via upi://pay?pa=scam@upi'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.customerMessage.update).not.toHaveBeenCalled();

    const edited = await service.editMessage(
      { role: 'customer', id: 'cust-1' },
      'conv-1',
      'm-1',
      'call me on 9876543210',
    );
    expect(edited.text).toBe('call me on [phone hidden for safety]');
  });

  it('caches pending inbound call on call_initiate and clears it on call_end, rejecting delayed terminal calls', async () => {
    const emitCallSignalToUser = jest.fn();
    const prisma = {
      customerConversation: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'conv-live',
          customerId: 'cust-1',
          companionId: 'comp-1',
          bookingId: 'bk-live',
          status: 'active',
        }),
      },
      customerBooking: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({ id: 'bk-live', customerId: 'cust-1', companionId: 'comp-1', status: 'confirmed', paymentStatus: 'completed' })
          .mockResolvedValueOnce({ id: 'bk-live', customerId: 'cust-1', companionId: 'comp-1', status: 'cancelled', paymentStatus: 'refunded' }),
      },
      customerBlock: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const service = new ChatService(prisma as any, { emitCallSignalToUser } as any);

    await service.handleInboundCallRelay({
      customerId: 'cust-1',
      conversationId: 'conv-live',
      signal: { callId: 'call-123', event: 'call_initiate', fromName: 'Meera' },
    });

    expect(emitCallSignalToUser).toHaveBeenCalledWith('cust-1', expect.objectContaining({ callId: 'call-123' }));
    expect(service.getPendingInboundCall('cust-1').pendingCall).toEqual(
      expect.objectContaining({ callId: 'call-123', event: 'call_initiate' }),
    );

    const dropped = await service.handleInboundCallRelay({
      customerId: 'cust-1',
      conversationId: 'conv-live',
      signal: { callId: 'call-late', event: 'call_initiate', fromName: 'Meera' },
    });
    expect(dropped).toMatchObject({ delivered: false });

    await service.handleInboundCallRelay({
      customerId: 'cust-1',
      signal: { callId: 'call-123', event: 'call_end' },
    });

    expect(service.getPendingInboundCall('cust-1').pendingCall).toBeNull();
  });

  it('includes configured TURN server entries alongside STUN defaults', () => {
    const prevUrls = process.env.TURN_URLS;
    const prevUser = process.env.TURN_USERNAME;
    const prevCred = process.env.TURN_CREDENTIAL;
    process.env.TURN_URLS = 'turn:relay.example.com:3478,turns:relay.example.com:5349';
    process.env.TURN_USERNAME = 'u1';
    process.env.TURN_CREDENTIAL = 'p1';
    try {
      const servers = resolveConfiguredIceServers();
      expect(servers.some((s) => s.urls === 'stun:stun.l.google.com:19302')).toBe(true);
      expect(servers).toContainEqual({
        urls: ['turn:relay.example.com:3478', 'turns:relay.example.com:5349'],
        username: 'u1',
        credential: 'p1',
      });
    } finally {
      if (prevUrls === undefined) delete process.env.TURN_URLS;
      else process.env.TURN_URLS = prevUrls;
      if (prevUser === undefined) delete process.env.TURN_USERNAME;
      else process.env.TURN_USERNAME = prevUser;
      if (prevCred === undefined) delete process.env.TURN_CREDENTIAL;
      else process.env.TURN_CREDENTIAL = prevCred;
    }
  });
});
