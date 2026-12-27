import { ChatService } from './chat.service';

describe('P1 #08: Chat message & event relays check HTTP status, retry with backoff, and ack idempotently', () => {
  const prevSecret = process.env.INTERNAL_SERVICE_SECRET;
  const prevUrl = process.env.COMPANION_API_URL;

  beforeEach(() => {
    process.env.INTERNAL_SERVICE_SECRET = 'test-s2s-secret';
    process.env.COMPANION_API_URL = 'https://companion.example.test';
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (prevSecret === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
    else process.env.INTERNAL_SERVICE_SECRET = prevSecret;
    if (prevUrl === undefined) delete process.env.COMPANION_API_URL;
    else process.env.COMPANION_API_URL = prevUrl;
  });

  function makeService(messageId = 'msg-p08-1') {
    const conv = {
      id: 'conv-p08',
      customerId: 'cust-1',
      companionId: 'comp-1',
      bookingId: 'bk-p08',
      status: 'active',
      isConcierge: false,
    };
    const prisma: any = {
      $transaction: jest.fn().mockImplementation(async (ops: any[]) => Promise.all(ops)),
      customerConversation: {
        findUnique: jest.fn().mockResolvedValue(conv),
        findFirst: jest.fn().mockResolvedValue(conv),
        update: jest.fn().mockResolvedValue({}),
      },
      customerBooking: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'bk-p08',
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
          id: messageId,
          conversationId: 'conv-p08',
          senderId: 'cust-1',
          senderType: 'customer',
          text: 'On my way!',
          type: 'text',
          status: 'sent',
          createdAt: new Date(),
        }),
      },
      customerNotification: { create: jest.fn().mockResolvedValue({}) },
    };
    const gateway: any = {
      broadcastNewMessage: jest.fn(),
      isUserOnline: jest.fn().mockReturnValue(true),
    };
    return new ChatService(prisma, gateway);
  }

  it('retries 503 → 200 and reports relayStatus=relayed with idempotency key; skips duplicate relay for same messageId', async () => {
    let calls = 0;
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url: any, init: any) => {
      calls += 1;
      expect(init.headers['X-Idempotency-Key']).toBe('chat_relay_msg-retry-ok');
      if (calls === 1) return { ok: false, status: 503 } as Response;
      return { ok: true, status: 200 } as Response;
    });

    const service = makeService('msg-retry-ok');
    const sent: any = await service.sendMessage(
      { role: 'customer', id: 'cust-1' },
      'conv-p08',
      { text: 'On my way!' },
    );
    expect(sent.relayStatus).toBe('relayed');
    expect(sent.relayRetryable).toBe(false);
    expect(sent.relayAttempts).toBe(2);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Repeating relay for already-acked messageId must not send another POST
    const dupAck = await (service as any).relayToCompanionBackend(
      { id: 'conv-p08', bookingId: 'bk-p08' },
      { id: 'msg-retry-ok', text: 'On my way!' },
    );
    expect(dupAck.skippedDuplicate).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('surfaces relayStatus=failed and relayRetryable=true on permanent HTTP 503', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: false, status: 503 } as Response);
    const service = makeService('msg-perm-503');
    const sent: any = await service.sendMessage(
      { role: 'customer', id: 'cust-1' },
      'conv-p08',
      { text: 'Still waiting?' },
    );
    expect(sent.relayStatus).toBe('failed');
    expect(sent.relayRetryable).toBe(true);
    expect(sent.relayAttempts).toBe(3);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('never silently resolves chat event relay on HTTP 503', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: false, status: 503 } as Response);
    const service = makeService('msg-evt');
    await expect(
      (service as any).relayChatEventToCompanionBackend(
        { id: 'conv-p08', bookingId: 'bk-p08', companionId: 'comp-1' },
        'messages_read',
        { readAt: new Date().toISOString() },
      ),
    ).rejects.toThrow(/503/);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });
});
