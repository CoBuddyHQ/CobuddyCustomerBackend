import { ConflictException } from '@nestjs/common';
import { SessionService } from './session.service';

describe('Customer SessionService live safety GPS', () => {
  const prevAdmin = process.env.ADMIN_API_URL;
  const prevSecret = process.env.INTERNAL_SERVICE_SECRET;

  beforeEach(() => {
    process.env.ADMIN_API_URL = 'https://admin.example.test';
    process.env.INTERNAL_SERVICE_SECRET = 'test-secret';
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (prevAdmin === undefined) delete process.env.ADMIN_API_URL;
    else process.env.ADMIN_API_URL = prevAdmin;
    if (prevSecret === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
    else process.env.INTERNAL_SERVICE_SECRET = prevSecret;
  });

  it('requires active session and syncs Customer GPS to Admin', async () => {
    const prisma: any = {
      customerSession: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({ id: 'ses-1', bookingId: 'bk-1', status: 'completed' })
          .mockResolvedValue({ id: 'ses-1', bookingId: 'bk-1', status: 'active' }),
      },
    };
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
    } as Response);

    const service = new SessionService(prisma);
    await expect(
      service.updateSessionLocation('cust-1', 'ses-1', { latitude: 12.97, longitude: 77.59 }),
    ).rejects.toBeInstanceOf(ConflictException);

    const okRes = await service.updateSessionLocation('cust-1', 'ses-1', {
      latitude: 12.9716,
      longitude: 77.5946,
      accuracy: 6,
      consentGranted: true,
      timestamp: '2026-12-13T10:20:00.000Z',
    });
    expect(okRes).toMatchObject({ success: true, accepted: true });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://admin.example.test/api/internal/sessions/location/sync',
      expect.objectContaining({ method: 'POST' }),
    );
  });
});
