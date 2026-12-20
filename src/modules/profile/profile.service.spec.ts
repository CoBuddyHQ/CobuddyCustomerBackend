import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CompanionClientService } from '../companion-client/companion-client.service';
import { ProfileService } from './profile.service';

describe('ProfileService submitLegalConsent', () => {
  const existingDate = new Date('2026-12-01T10:00:00.000Z');
  const publishedPolicies = [
    { id: 'pol-terms', docKey: 'TERMS', version: '2.0' },
    { id: 'pol-privacy', docKey: 'PRIVACY', version: '2.0' },
    { id: 'pol-safety', docKey: 'SAFETY_GUIDELINES', version: '1.0' },
  ];

  const baseCustomer = {
    id: 'cust-1',
    phone: '+919876543210',
    countryCode: '+91',
    name: 'Test Customer',
    tosAccepted: false,
    tosAcceptedAt: null,
    privacyAccepted: false,
    privacyAcceptedAt: null,
    communityGuidelinesAccepted: false,
    communityGuidelinesAcceptedAt: null,
    safetyAgreementAccepted: false,
    safetyAgreementAcceptedAt: null,
    onboardingStep: 'legal_consent',
    isOnboardingComplete: false,
    interests: [],
    spokenLanguages: ['English'],
    kycStatus: 'unverified',
    accountStatus: 'active',
    createdAt: existingDate,
  };

  it('rejects empty or unaccepted consent payloads with 400 BadRequestException', async () => {
    const prisma = {
      customer: {
        findUnique: jest.fn().mockResolvedValue(baseCustomer),
        update: jest.fn(),
      },
    };
    const service = new ProfileService(prisma as unknown as PrismaService);

    await expect(service.submitLegalConsent('cust-1', {})).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      service.submitLegalConsent('cust-1', {
        tosAccepted: true,
        privacyAccepted: false,
        safetyAgreementAccepted: true,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.customer.update).not.toHaveBeenCalled();
  });

  it('rejects stale published policy versions with 409 ConflictException before touching DB', async () => {
    const prisma = {
      customer: {
        findUnique: jest.fn().mockResolvedValue(baseCustomer),
        update: jest.fn(),
      },
    };
    const companionClient = {
      getMasterDataBundle: jest.fn().mockResolvedValue({ publishedPolicies }),
      syncLegalConsentToAdmin: jest.fn(),
    };
    const service = new ProfileService(
      prisma as unknown as PrismaService,
      companionClient as unknown as CompanionClientService,
    );

    await expect(
      service.submitLegalConsent('cust-1', {
        allAccepted: true,
        acceptedPolicies: [
          { policyId: 'pol-terms', docKey: 'TERMS', version: '1.0' },
          { policyId: 'pol-privacy', docKey: 'PRIVACY', version: '2.0' },
          { policyId: 'pol-safety', docKey: 'SAFETY_GUIDELINES', version: '1.0' },
        ],
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(companionClient.syncLegalConsentToAdmin).not.toHaveBeenCalled();
    expect(prisma.customer.update).not.toHaveBeenCalled();
  });

  it('does not persist acceptance when Admin legal audit sync fails', async () => {
    const prisma = {
      customer: {
        findUnique: jest.fn().mockResolvedValue(baseCustomer),
        update: jest.fn(),
      },
    };
    const companionClient = {
      getMasterDataBundle: jest.fn().mockResolvedValue({ publishedPolicies }),
      syncLegalConsentToAdmin: jest
        .fn()
        .mockRejectedValue(new ServiceUnavailableException('Admin unavailable')),
    };
    const service = new ProfileService(
      prisma as unknown as PrismaService,
      companionClient as unknown as CompanionClientService,
    );

    await expect(
      service.submitLegalConsent(
        'cust-1',
        {
          allAccepted: true,
          acceptedPolicies: publishedPolicies.map((p) => ({
            policyId: p.id,
            docKey: p.docKey,
            version: p.version,
          })),
          idempotencyKey: 'retry-key-1',
        },
        { requestId: 'req-123' },
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(prisma.customer.update).not.toHaveBeenCalled();
  });

  it('preserves original timestamps and completed onboardingStep on idempotent retry', async () => {
    const completedCustomer = {
      ...baseCustomer,
      tosAccepted: true,
      tosAcceptedAt: existingDate,
      privacyAccepted: true,
      privacyAcceptedAt: existingDate,
      communityGuidelinesAccepted: true,
      communityGuidelinesAcceptedAt: existingDate,
      safetyAgreementAccepted: true,
      safetyAgreementAcceptedAt: existingDate,
      onboardingStep: 'completed',
      isOnboardingComplete: true,
    };
    const prisma = {
      customer: {
        findUnique: jest.fn().mockResolvedValue(completedCustomer),
        update: jest.fn().mockImplementation(async ({ data }) => ({
          ...completedCustomer,
          ...data,
        })),
      },
    };
    const companionClient = {
      getMasterDataBundle: jest.fn().mockResolvedValue({ publishedPolicies }),
      syncLegalConsentToAdmin: jest.fn().mockResolvedValue({
        success: true,
        alreadyAccepted: true,
        savedCount: 0,
      }),
    };
    const service = new ProfileService(
      prisma as unknown as PrismaService,
      companionClient as unknown as CompanionClientService,
    );

    const res = await service.submitLegalConsent(
      'cust-1',
      {
        allAccepted: true,
        policyConsents: publishedPolicies.map((p) => ({
          policyId: p.id,
          docKey: p.docKey,
          version: p.version,
        })),
        idempotencyKey: 'idem-1',
      },
      { requestId: 'req-abc', ipAddress: '127.0.0.1', userAgent: 'Jest' },
    );

    expect(res.alreadyAccepted).toBe(true);
    expect(res.adminAuditSynced).toBe(true);
    expect(res.requestId).toBe('req-abc');
    expect(res.onboardingStep).toBe('completed');
    expect(prisma.customer.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tosAcceptedAt: existingDate,
          privacyAcceptedAt: existingDate,
          communityGuidelinesAcceptedAt: existingDate,
          safetyAgreementAcceptedAt: existingDate,
          onboardingStep: 'completed',
        }),
      }),
    );
  });

  it('supports Customer profiles without requiring the customer_kyc table or digilockerMeta column', async () => {
    const findUnique = jest.fn().mockResolvedValue({
      ...baseCustomer,
      wallet: { balance: 100, pendingRefunds: 0, escrowHeld: 0 },
    });
    const prisma = {
      customer: { findUnique },
      customerReview: { count: jest.fn().mockResolvedValue(2) },
      customerBooking: { count: jest.fn().mockResolvedValue(1) },
    };
    const service = new ProfileService(prisma as unknown as PrismaService);

    const profile = await service.getProfile('cust-1');
    expect(profile.id).toBe('cust-1');
    expect(profile.reviewsCount).toBe(2);
    expect(profile.totalSessions).toBe(1);
    const includeArg = findUnique.mock.calls[0]?.[0]?.include;
    expect(includeArg?.kyc).toBeUndefined();
  });

  it('updateInterests does not overwrite onboardingStep once onboarding is complete', async () => {
    const findUnique = jest.fn().mockResolvedValue({
      isOnboardingComplete: true,
      onboardingStep: 'completed',
    });
    const update = jest.fn().mockResolvedValue({ interests: ['coffee'] });
    const service = new ProfileService({ customer: { findUnique, update } } as unknown as PrismaService);

    await service.updateInterests('cust-1', ['coffee']);
    expect(update).toHaveBeenCalledWith({
      where: { id: 'cust-1' },
      data: { interests: ['coffee'] },
    });
  });

  it('updateInterests advances onboardingStep to safety_tutorial during onboarding', async () => {
    const findUnique = jest.fn().mockResolvedValue({
      isOnboardingComplete: false,
      onboardingStep: 'interests',
    });
    const update = jest.fn().mockResolvedValue({ interests: ['coffee'] });
    const service = new ProfileService({ customer: { findUnique, update } } as unknown as PrismaService);

    await service.updateInterests('cust-1', ['coffee']);
    expect(update).toHaveBeenCalledWith({
      where: { id: 'cust-1' },
      data: { interests: ['coffee'], onboardingStep: 'safety_tutorial' },
    });
  });
});
