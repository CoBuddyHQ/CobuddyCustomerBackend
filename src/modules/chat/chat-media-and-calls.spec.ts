import { ChatService } from './chat.service';
import { resolveConfiguredIceServers } from './call-ice.util';

describe('ChatService deduplication, pending calls, and ICE/TURN config', () => {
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

  it('caches pending inbound call on call_initiate and clears it on call_end', async () => {
    const emitCallSignalToUser = jest.fn();
    const service = new ChatService({} as any, { emitCallSignalToUser } as any);

    await service.handleInboundCallRelay({
      customerId: 'cust-1',
      signal: { callId: 'call-123', event: 'call_initiate', fromName: 'Meera' },
    });

    expect(emitCallSignalToUser).toHaveBeenCalledWith('cust-1', expect.objectContaining({ callId: 'call-123' }));
    expect(service.getPendingInboundCall('cust-1').pendingCall).toEqual(
      expect.objectContaining({ callId: 'call-123', event: 'call_initiate' }),
    );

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
