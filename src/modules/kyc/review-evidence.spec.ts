import { KycService } from './kyc.service';

describe('KycService review evidence & masking', () => {
  it('masks phone and docNumber in getReviewEvidence and surfaces sandbox DigiLocker flags', async () => {
    const prisma = {
      customer: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'cust-1',
          name: 'Test User',
          phone: '+919876543210',
          city: 'Bhopal',
          dob: '1998-05-10',
          age: 28,
          gender: 'male',
          accountStatus: 'active',
          kycStatus: 'pending',
          photoUrl: '/uploads/profiles/a.jpg',
          bio: 'Hello world',
          locationPermissionGranted: false,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      },
      customerKyc: {
        findUnique: jest.fn().mockResolvedValue({
          customerId: 'cust-1',
          docType: 'AADHAAR',
          docNumber: '123456789012', // legacy raw row must STILL be masked on read
          legalName: 'Test User',
          frontDocUrl: '/api/v1/kyc/files/documents/front.jpg',
          backDocUrl: '/api/v1/kyc/files/documents/back.jpg',
          selfieUrl: '/api/v1/kyc/files/selfies/selfie.jpg',
          status: 'pending',
          digilockerMeta: {
            provider: 'CASHFREE_DIGILOCKER',
            environment: 'sandbox',
            isSandbox: true,
            referenceId: 'cf-ref-1',
            documentFetched: true,
            photoFetched: true,
          },
          submittedAt: new Date(),
        }),
      },
      customerProfileChangeRequest: { findMany: jest.fn().mockResolvedValue([]) },
    };

    const service = new KycService(prisma as any);
    const ev = await service.getReviewEvidence('cust-1');

    expect(ev.identity.maskedPhone).toBe('••••••3210');
    expect((ev.identity as any).phone).toBeUndefined();
    expect(ev.kyc.maskedDocNumber).toBe('****9012');
    expect(ev.kyc.isSandbox).toBe(true);
    expect(ev.kyc.provider).toBe('CASHFREE_DIGILOCKER');
    expect(ev.kyc.mediaSlots.front).toBe('front');
    expect(ev.kyc.mediaSlots.selfie).toBe('selfie');
    expect(ev.location.source).toBe('declared');
  });

  it('supports resubmit_required decision via S2S without breaking enum values', async () => {
    const prisma = {
      customer: {
        findUnique: jest.fn().mockResolvedValue({ id: 'cust-1' }),
        update: jest.fn().mockResolvedValue({}),
      },
      customerKyc: {
        upsert: jest.fn().mockResolvedValue({}),
      },
    };
    const service = new KycService(prisma as any);
    const res = await service.updateVerificationStatus(
      'cust-1',
      'resubmit_required',
      'Blurry front ID image',
    );

    expect(res.status).toBe('resubmit_required');
    expect(prisma.customerKyc.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          status: 'rejected',
          rejectionReason: '[RESUBMISSION_REQUIRED] Blurry front ID image',
        }),
      }),
    );
  });
});
