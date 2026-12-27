import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { KycService } from './kyc.service';
import { CashfreeDigiLockerService } from './cashfree-digilocker.service';

describe('Customer Cashfree DigiLocker V2 flow', () => {
  const originalEnv = process.env;
  let storedMeta: Record<string, any> | null;
  let prisma: any;
  let cashfree: CashfreeDigiLockerService;
  let service: KycService;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      CASHFREE_SECURE_ID_CLIENT_ID: 'test-client-id',
      CASHFREE_SECURE_ID_CLIENT_SECRET: 'test-client-secret',
      CASHFREE_SECURE_ID_BASE_URL: 'https://sandbox.cashfree.com/verification',
      CASHFREE_SECURE_ID_API_VERSION: '2025-11-01',
    };
    storedMeta = null;
    prisma = {
      customerKyc: {
        findUnique: jest.fn(async () => (storedMeta ? { digilockerMeta: storedMeta } : null)),
        upsert: jest.fn(async ({ create, update }: any) => {
          storedMeta = (update?.digilockerMeta ?? create?.digilockerMeta) as any;
          return { digilockerMeta: storedMeta };
        }),
      },
      customer: {
        findUnique: jest.fn(async () => ({ kycStatus: 'unverified' })),
        update: jest.fn(async () => ({ kycStatus: 'verified' })),
      },
    };
    cashfree = new CashfreeDigiLockerService();
    service = new KycService(prisma, cashfree);
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  it.each([403, 429])('leaves verification pending on provider HTTP %i without exposing provider details or retrying', async (status) => {
    const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: false,
      status,
      json: async () => ({
        code: status === 403 ? 'ip_validation_failed' : 'rate_limit_exceeded',
        message: 'provider-private-details 192.0.2.1',
      }),
    } as any);
    const expected = status === 403 ? /IP whitelist is pending/ : /rate limit reached/;
    await expect(cashfree.getDigiLockerStatus('dummy-test-id')).rejects.toThrow(expected);
    await expect(
      cashfree.createDigiLockerUrl('dummy-test-id', 'https://example.com/return'),
    ).rejects.toThrow(expected);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects initiating DigiLocker without consent', async () => {
    await expect(
      service.startDigiLockerAadhaar('cus-1', { consentAccepted: false }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('returns 503 when Cashfree credentials are missing', async () => {
    delete process.env.CASHFREE_SECURE_ID_CLIENT_SECRET;
    await expect(
      service.startDigiLockerAadhaar('cus-1', { consentAccepted: true }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('skips Get Document while status is PENDING and enforces account ownership', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch' as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          verification_id: 'cb_cus_1',
          reference_id: 'ref-c1',
          url: 'https://sandbox.cashfree.com/digilocker/session/xyz',
          status: 'PENDING',
        }),
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          verification_id: 'cb_cus_1',
          reference_id: 'ref-c1',
          status: 'PENDING',
        }),
      } as any);

    const started = await service.startDigiLockerAadhaar('cus-1', { consentAccepted: true });
    expect(started.status).toBe('PENDING');
    await expect(
      service.checkDigiLockerAadhaarStatus('cus-1', 'cb_cus_other'),
    ).rejects.toBeInstanceOf(BadRequestException);

    const status = await service.checkDigiLockerAadhaarStatus('cus-1', started.verificationId);
    expect(status.status).toBe('PENDING');
    expect(status.photoFetched).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects verification when AUTHENTICATED response lacks photo_link', async () => {
    storedMeta = {
      provider: 'cashfree_digilocker',
      environment: 'sandbox',
      verificationId: 'cb_cus_empty',
      referenceId: 'ref-c2',
      status: 'PENDING',
    };
    jest
      .spyOn(global, 'fetch' as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ verification_id: 'cb_cus_empty', status: 'AUTHENTICATED' }),
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ name: 'Customer Test' }),
      } as any);

    const res = await service.checkDigiLockerAadhaarStatus('cus-1', 'cb_cus_empty');
    expect(res.status).toBe('PHOTO_MISSING');
    expect(res.verified).toBe(false);
    expect(res.photoFetched).toBe(false);
    expect(prisma.customer.update).not.toHaveBeenCalled();
  });

  it('never flips customer.kycStatus to verified in sandbox and never stores photo_link', async () => {
    const fakePhotoB64 = Buffer.from('customer-synthetic-photo').toString('base64');
    storedMeta = {
      provider: 'cashfree_digilocker',
      environment: 'sandbox',
      verificationId: 'cb_cus_sbx',
      referenceId: 'ref-c3',
      status: 'PENDING',
    };
    jest
      .spyOn(global, 'fetch' as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ verification_id: 'cb_cus_sbx', reference_id: 'ref-c3', status: 'AUTHENTICATED' }),
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ name: 'Customer Test', photo_link: fakePhotoB64 }),
      } as any);

    const res = await service.checkDigiLockerAadhaarStatus('cus-1', 'cb_cus_sbx');
    expect(res.status).toBe('VERIFIED_SANDBOX');
    expect(res.verified).toBe(false);
    expect(res.sandboxVerified).toBe(true);
    expect(res.photoFetched).toBe(true);
    expect(JSON.stringify(res)).not.toContain(fakePhotoB64);
    expect(JSON.stringify(storedMeta)).not.toContain(fakePhotoB64);
    expect(prisma.customer.update).not.toHaveBeenCalled();
  });

  it('sets customer.kycStatus verified in production after AUTHENTICATED + photo_link', async () => {
    process.env.CASHFREE_SECURE_ID_BASE_URL = 'https://api.cashfree.com/verification';
    const fakePhotoB64 = Buffer.from('prod-customer-photo').toString('base64');
    storedMeta = {
      provider: 'cashfree_digilocker',
      environment: 'production',
      verificationId: 'cb_cus_prod',
      referenceId: 'ref-c4',
      status: 'PENDING',
    };
    jest
      .spyOn(global, 'fetch' as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ verification_id: 'cb_cus_prod', reference_id: 'ref-c4', status: 'AUTHENTICATED' }),
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ name: 'Customer Prod', photo_link: fakePhotoB64 }),
      } as any);

    const res = await service.checkDigiLockerAadhaarStatus('cus-1', 'cb_cus_prod');
    expect(res.status).toBe('VERIFIED');
    expect(res.verified).toBe(true);
    expect(res.photoFetched).toBe(true);
    expect(JSON.stringify(res)).not.toContain(fakePhotoB64);
    expect(JSON.stringify(storedMeta)).not.toContain(fakePhotoB64);
    expect(prisma.customer.update).toHaveBeenCalledWith({
      where: { id: 'cus-1' },
      data: { kycStatus: 'verified' },
    });
  });

  it('supports PAN via DigiLocker without requiring photo_link or leaking XML', async () => {
    storedMeta = null;
    jest
      .spyOn(global, 'fetch' as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          verification_id: 'cb_cus_pan_1',
          reference_id: 'ref-pan-1',
          url: 'https://sandbox.cashfree.com/digilocker/pan/abc',
          status: 'PENDING',
        }),
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          verification_id: 'cb_cus_pan_1',
          reference_id: 'ref-pan-1',
          status: 'AUTHENTICATED',
        }),
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: 'SUCCESS',
          xml_file: 'https://sandbox.example/pan-xml',
        }),
      } as any);

    const started = await service.startDigiLockerAadhaar('cus-1', {
      consentAccepted: true,
      documentType: 'PAN',
    });
    expect(started.documentType).toBe('PAN');

    const res = await service.checkDigiLockerAadhaarStatus('cus-1', started.verificationId);
    expect(res.documentType).toBe('PAN');
    expect(res.status).toBe('VERIFIED_SANDBOX');
    expect(res.documentFetched).toBe(true);
    expect(prisma.customer.update).not.toHaveBeenCalled();
    expect(JSON.stringify(res)).not.toContain('pan-xml');
    expect(JSON.stringify(storedMeta)).not.toContain('pan-xml');
  });

  it('degrades cleanly on getStatus when customer_kyc.digilockerMeta column is missing (P2022)', async () => {
    (prisma.customerKyc.findUnique as jest.Mock)
      .mockRejectedValueOnce(Object.assign(new Error('column customer_kyc.digilockerMeta does not exist'), { code: 'P2022' }))
      .mockResolvedValueOnce({ id: 'k-1', customerId: 'cus-1', docType: 'AADHAAR', docNumber: '99991234', status: 'pending' });
    const status = await service.getStatus('cus-1');
    expect(status.digilocker).toBeNull();
    expect(status.documentSubmitted).toBe(true);
    expect(status.kyc?.docNumber).toBe('****1234');
  });
});
