import { ChatGateway } from './chat.gateway';

describe('ChatGateway Redis presence & conversation rooms', () => {
  it('stores active socket presence in Redis and removes it on disconnect', async () => {
    const jwtService = {
      verifyAsync: jest.fn().mockResolvedValue({ sub: 'cust-1', name: 'Asha' }),
    };
    const redisService = {
      setWithTtl: jest.fn().mockResolvedValue(undefined),
      del: jest.fn().mockResolvedValue(undefined),
    };
    const gateway = new ChatGateway({} as any, jwtService as any, {} as any, redisService as any);
    const serverEmit = jest.fn();
    gateway.server = { emit: serverEmit, to: jest.fn().mockReturnValue({ emit: jest.fn() }) } as any;

    const prevSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = 'test-customer-jwt-secret';
    try {
      const client: any = {
        id: 'sock-1',
        handshake: { auth: { token: 'valid-jwt' }, headers: {} },
        data: {},
        disconnect: jest.fn(),
        leave: jest.fn(),
      };

      await gateway.handleConnection(client);
      expect(client.data.user).toEqual({ id: 'cust-1', role: 'customer', name: 'Asha' });
      expect(redisService.setWithTtl).toHaveBeenCalledWith('presence:cust-1', '1', 3600);
      expect(serverEmit).toHaveBeenCalledWith('presence_change', {
        userId: 'cust-1',
        isOnline: true,
      });

      const leaveRes = gateway.handleLeaveConversation({ conversationId: 'conv-1' }, client);
      expect(client.leave).toHaveBeenCalledWith('conversation_conv-1');
      expect(leaveRes).toEqual({
        event: 'left',
        conversationId: 'conv-1',
        room: 'conversation_conv-1',
      });

      gateway.handleDisconnect(client);
      expect(redisService.del).toHaveBeenCalledWith('presence:cust-1');
      expect(serverEmit).toHaveBeenCalledWith('presence_change', {
        userId: 'cust-1',
        isOnline: false,
      });
    } finally {
      if (prevSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevSecret;
    }
  });
});
