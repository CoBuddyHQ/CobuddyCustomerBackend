import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { SessionService } from './session.service';

it.each(['upcoming', 'checked_in', 'cancelled'])(
  'does not end or extend a %s session before pass verification', async status => {
    const prisma = {
      customerSession: {
        findFirst: jest.fn().mockResolvedValue({ id: 's', bookingId: 'b', status }),
        update: jest.fn(),
      },
    };
    const companion = { completeSession: jest.fn(), extendSession: jest.fn() };
    const service = new SessionService(prisma as any, companion as any);
    const previous = process.env.ALLOW_SIMULATED_PAYMENTS;
    try {
      process.env.ALLOW_SIMULATED_PAYMENTS = 'true';
      await expect(service.endSession('c', 's')).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.extendSession('c', 's', 30)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(companion.completeSession).not.toHaveBeenCalled();
      expect(companion.extendSession).not.toHaveBeenCalled();
      expect(prisma.customerSession.update).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.ALLOW_SIMULATED_PAYMENTS;
      else process.env.ALLOW_SIMULATED_PAYMENTS = previous;
    }
  },
);
