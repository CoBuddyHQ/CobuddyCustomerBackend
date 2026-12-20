import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  calculateExactAge,
  extractCountryCode,
  normalizeE164Phone,
  parseStrictDdMmYyyy,
  strictBooleanTransform,
  validateKycDocNumber,
} from './field-validation.util';
import { ProfileService } from '../../modules/profile/profile.service';
import { KycService } from '../../modules/kyc/kyc.service';
import { SafetyService } from '../../modules/safety/safety.service';

describe('Customer field-validation audit rules', () => {
  it('strictBooleanTransform never coerces "false" to true', () => {
    expect(strictBooleanTransform({ value: 'false' })).toBe(false);
    expect(strictBooleanTransform({ value: ' FALSE ' })).toBe(false);
    expect(strictBooleanTransform({ value: 'true' })).toBe(true);
    expect(strictBooleanTransform({ value: false })).toBe(false);
    expect(strictBooleanTransform({ value: true })).toBe(true);
    expect(strictBooleanTransform({ value: 'yes' })).toBe('yes');
  });

  it('normalizes E.164 phone numbers and extracts dial codes for all supported countries', () => {
    expect(normalizeE164Phone('9876543210')).toBe('+919876543210');
    expect(normalizeE164Phone('+91 98765-43210')).toBe('+919876543210');
    expect(normalizeE164Phone('00919876543210')).toBe('+919876543210');
    expect(normalizeE164Phone('12345')).toBe('');
    expect(extractCountryCode('+919876543210')).toBe('+91');
    expect(extractCountryCode('+6591234567')).toBe('+65');
    expect(extractCountryCode('+971501234567')).toBe('+971');
    expect(extractCountryCode('+33612345678')).toBe('+33');
    expect(extractCountryCode('+61412345678')).toBe('+61');
    expect(extractCountryCode('+447911123456')).toBe('+44');
    expect(extractCountryCode('+14155552671')).toBe('+1');
  });

  it('parses strict DD/MM/YYYY dates and calculates exact month/day age', () => {
    expect(parseStrictDdMmYyyy('31/02/2000')).toBeNull();
    expect(parseStrictDdMmYyyy('1/2/2000')).toBeNull();
    const dob = parseStrictDdMmYyyy('25/12/2000')!;
    expect(calculateExactAge(dob, new Date(2026, 11, 20))).toBe(25);
    expect(calculateExactAge(dob, new Date(2026, 11, 25))).toBe(26);
  });

  it('validates synthetic KYC document formats while preserving leading zeros', () => {
    expect(validateKycDocNumber('AADHAAR', '0123 4567 8901')).toEqual({
      normalized: '012345678901',
    });
    expect(validateKycDocNumber('AADHAAR', '0123 4567 8901 2345')).toEqual({
      normalized: '0123456789012345',
    });
    expect(validateKycDocNumber('AADHAAR', '1234').error).toBeDefined();
    expect(validateKycDocNumber('PAN', 'abcde1234f')).toEqual({ normalized: 'ABCDE1234F' });
    expect(validateKycDocNumber('PAN', 'BAD123').error).toBeDefined();
    expect(validateKycDocNumber('DL', 'MH-1220200012345')).toEqual({
      normalized: 'MH1220200012345',
    });
    expect(validateKycDocNumber('PASSPORT', 'A1234567')).toEqual({ normalized: 'A1234567' });
    expect(validateKycDocNumber('VOTER_ID', 'ABC1234567')).toEqual({ normalized: 'ABC1234567' });
  });

  it('enforces server-side KYC demographic lock and DOB vs age cross-field match', async () => {
    const prisma = {
      customer: {
        findUnique: jest.fn().mockResolvedValue({
          isOnboardingComplete: true,
          onboardingStep: 'completed',
          kycStatus: 'verified',
          name: 'Test User',
          dob: '10/05/1995',
          age: 31,
          gender: 'Female',
        }),
        update: jest.fn(),
      },
    };
    const profileService = new ProfileService(prisma as any);
    await expect(profileService.updateProfile('cust-1', { name: 'Changed Name' })).rejects.toBeInstanceOf(
      ConflictException,
    );

    prisma.customer.findUnique.mockResolvedValue({
      isOnboardingComplete: false,
      onboardingStep: 'profile_setup',
      kycStatus: 'unverified',
      name: 'Test User',
      dob: null,
      age: null,
      gender: null,
    });
    await expect(
      profileService.updateProfile('cust-1', { dob: '10/05/2000', age: 40 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.customer.update).not.toHaveBeenCalled();
  });

  it('blocks explicit false consent even if allAccepted is true', async () => {
    const prisma = {
      customer: {
        findUnique: jest.fn().mockResolvedValue({ id: 'cust-1', name: 'Test', phone: '+919876543210' }),
        update: jest.fn(),
      },
    };
    const profileService = new ProfileService(prisma as any);
    await expect(
      profileService.submitLegalConsent('cust-1', { allAccepted: true, privacyAccepted: false }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.customer.update).not.toHaveBeenCalled();
  });

  it('prevents downgrading a verified customer KYC record and rejects conflicting doc types', async () => {
    const prisma = {
      customer: {
        findUnique: jest.fn().mockResolvedValue({ kycStatus: 'verified' }),
      },
      customerKyc: { upsert: jest.fn() },
    };
    const kycService = new KycService(prisma as any);
    await expect(
      kycService.submitDocument(
        'cust-1',
        { docType: 'PAN', docNumber: 'ABCDE1234F', legalName: 'Test User' },
        '/api/v1/kyc/files/documents/12345678-1234-1234-1234-123456789abc.png',
      ),
    ).rejects.toBeInstanceOf(ConflictException);

    prisma.customer.findUnique.mockResolvedValue({ kycStatus: 'unverified' });
    await expect(
      kycService.submitDocument(
        'cust-1',
        {
          docType: 'PAN',
          documentType: 'AADHAAR',
          docNumber: 'ABCDE1234F',
          legalName: 'Test User',
        },
        '/api/v1/kyc/files/documents/12345678-1234-1234-1234-123456789abc.png',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('enforces trusted contact 3-contact cap, self-phone check, and E.164 duplicate check', async () => {
    const prisma = {
      customerTrustedContact: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'c1', phone: '+919800000001' },
          { id: 'c2', phone: '+919800000002' },
        ]),
        create: jest.fn().mockImplementation(async ({ data }) => ({ id: 'c3', ...data })),
      },
      customer: {
        findUnique: jest.fn().mockResolvedValue({ phone: '+919876543210' }),
      },
    };
    const service = new SafetyService(prisma as any);

    await expect(
      service.addTrustedContact('cust-1', {
        name: 'Self',
        phone: '98765 43210',
        relationship: 'Other',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      service.addTrustedContact('cust-1', {
        name: 'Dup',
        phone: '9800000001',
        relationship: 'Friend',
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    const created = await service.addTrustedContact('cust-1', {
      name: 'Friend',
      phone: '+91 98000 00003',
      relationship: 'Friend',
    });
    expect(created.phone).toBe('+919800000003');

    prisma.customerTrustedContact.findMany.mockResolvedValue([
      { id: 'c1', phone: '+919800000001' },
      { id: 'c2', phone: '+919800000002' },
      { id: 'c3', phone: '+919800000003' },
    ]);
    await expect(
      service.addTrustedContact('cust-1', {
        name: 'Fourth',
        phone: '+919800000004',
        relationship: 'Friend',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
