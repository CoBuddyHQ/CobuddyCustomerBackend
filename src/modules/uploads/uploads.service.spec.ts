import { UploadsService } from './uploads.service';

describe('Customer UploadsService DB blob persistence fallback', () => {
  it('stores public upload binary data in DB and serves it when local container disk misses the file', async () => {
    const payload = Buffer.from('ffd8ffe000104a464946', 'hex');
    const createdAt = new Date('2026-12-17T10:00:00.000Z');
    const prisma = {
      customerUpload: {
        upsert: jest.fn().mockResolvedValue({ id: 'u-1' }),
        findUnique: jest.fn().mockResolvedValue({
          filename: 'missing-disk-photo.jpg',
          mimeType: 'image/jpeg',
          size: payload.length,
          createdAt,
          isPrivate: false,
          data: Uint8Array.from(payload),
        }),
      },
    };
    const service = new UploadsService(prisma as any);

    await service.registerFile('cust-1', 'missing-disk-photo.jpg', 'photo.jpg', 'image/jpeg', false, payload, payload.length);
    expect(prisma.customerUpload.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { filename: 'missing-disk-photo.jpg' },
        create: expect.objectContaining({ isPrivate: false }),
      }),
    );

    const res = {
      setHeader: jest.fn(),
      send: jest.fn(),
    };
    await service.streamPublicFile('missing-disk-photo.jpg', res as any);
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'image/jpeg');
    expect(res.setHeader).toHaveBeenCalledWith('ETag', `W/"missing-disk-photo.jpg-${payload.length}-${createdAt.getTime()}"`);
    expect(res.setHeader).toHaveBeenCalledWith('Cross-Origin-Resource-Policy', 'cross-origin');
    expect(res.send).toHaveBeenCalledWith(payload);
  });

  it('does not crash when metadata createdAt is missing and still serves the DB blob', async () => {
    const payload = Buffer.from('ffd8ffe000104a464946', 'hex');
    const prisma = {
      customerUpload: {
        findUnique: jest.fn().mockResolvedValue({
          filename: 'legacy-photo.jpg',
          mimeType: 'image/jpeg',
          size: payload.length,
          isPrivate: false,
          data: Uint8Array.from(payload),
        }),
      },
    };
    const service = new UploadsService(prisma as any);
    const res = {
      setHeader: jest.fn(),
      send: jest.fn(),
    };

    await service.streamPublicFile('legacy-photo.jpg', res as any);
    expect(res.setHeader).toHaveBeenCalledWith('ETag', `W/"legacy-photo.jpg-${payload.length}-0"`);
    expect(res.send).toHaveBeenCalledWith(payload);
  });

  it('degrades to metadata-only registration on P2022 if binary fallback columns are absent', async () => {
    const upsert = jest
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('The column `customer_uploads.size` does not exist'), { code: 'P2022' }))
      .mockResolvedValueOnce({ id: 'u-2' });
    const service = new UploadsService({ customerUpload: { upsert } } as any);

    await expect(
      service.registerFile('cust-1', 'avatar.jpg', 'avatar.jpg', 'image/jpeg', false, Buffer.from([0xff, 0xd8, 0xff]), 3),
    ).resolves.toBeUndefined();
    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert.mock.calls[1][0].create).not.toHaveProperty('size');
    expect(upsert.mock.calls[1][0].create).not.toHaveProperty('data');
  });
});
