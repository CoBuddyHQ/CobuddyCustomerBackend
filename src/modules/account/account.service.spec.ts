import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { QA_TEST_OTP, RETIRED_QA_TEST_OTP } from '../../common/utils/otp-test.util';
import { PrismaService } from '../../prisma/prisma.service';
import { CompanionClientService } from '../companion-client/companion-client.service';
import { AccountService } from './account.service';

const mockCompanionClient = { getCompanionById: jest.fn().mockResolvedValue(null) } as unknown as CompanionClientService;

describe('AccountService mobile number change', () => {
  const oldEnvironment = { ...process.env };

  afterEach(() => {
    process.env = { ...oldEnvironment };
  });

  it('does not claim or store OTPs when no SMS sender is integrated', async () => {
    process.env.NODE_ENV = 'test';
    delete process.env.OTP_TEST_BYPASS_ENABLED;
    delete process.env.OTP_TEST_ALLOWED_PHONES;
    delete process.env.SMS_PROVIDER;
    delete process.env.MSG91_AUTH_KEY;

    const prisma = {
      customer: {
        findUnique: jest.fn()
          .mockResolvedValueOnce({ id: 'customer-1', phone: '+910000000001' })
          .mockResolvedValueOnce(null),
      },
      customerOtp: {
        deleteMany: jest.fn(),
        createMany: jest.fn(),
      },
    };
    const service = new AccountService(prisma as unknown as PrismaService, mockCompanionClient);

    await expect(
      service.requestChangeMobileOtp('customer-1', '+910000000001', '+910000000002'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.customerOtp.deleteMany).not.toHaveBeenCalled();
    expect(prisma.customerOtp.createMany).not.toHaveBeenCalled();
  });

  it('stores and verifies six-digit QA challenges for both allowlisted numbers', async () => {
    const oldPhone = '+919876543210';
    const newPhone = '+919000000001';
    process.env.NODE_ENV = 'test';
    process.env.OTP_TEST_BYPASS_ENABLED = 'true';
    process.env.OTP_TEST_ALLOWED_PHONES = [oldPhone, newPhone].join(',');
    const records: Record<string, { id: string; phone: string; otp: string; expiresAt: Date; attempts: number }> = {};
    const prisma = {
      customer: {
        findUnique: jest.fn().mockImplementation(async ({ where }) => where.id
          ? { id: 'customer-1', phone: oldPhone }
          : null),
        update: jest.fn().mockResolvedValue({}),
      },
      customerOtp: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        createMany: jest.fn().mockImplementation(async ({ data }) => {
          for (const row of data) records[row.phone] = { ...row, id: row.phone, attempts: 0 };
          return { count: data.length };
        }),
        findFirst: jest.fn().mockImplementation(async ({ where }) => records[where.phone]),
      },
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation(async (callback) => callback(prisma));
    const service = new AccountService(prisma as unknown as PrismaService, mockCompanionClient);

    await service.requestChangeMobileOtp('customer-1', oldPhone, newPhone);
    expect(/^\d{6}$/.test(QA_TEST_OTP)).toBe(true);
    for (const row of Object.values(records)) {
      expect(row.otp === QA_TEST_OTP).toBe(false);
      await expect(bcrypt.compare(QA_TEST_OTP, row.otp)).resolves.toBe(true);
    }
    await expect(service.verifyChangeMobile('customer-1', oldPhone, newPhone, QA_TEST_OTP, QA_TEST_OTP))
      .resolves.toMatchObject({ success: true, newPhone });
    expect(prisma.customer.update).toHaveBeenCalledWith({ where: { id: 'customer-1' }, data: { phone: newPhone } });
  });

  it.each(['disabled', 'production', 'removed', 'retired'] as const)(
    'rejects reserved QA number-change codes when authorization is %s',
    async (reason) => {
      const oldPhone = '+919876543210';
      const newPhone = '+919000000001';
      process.env.NODE_ENV = reason === 'production' ? 'production' : 'test';
      process.env.OTP_TEST_BYPASS_ENABLED = reason === 'disabled' ? 'false' : 'true';
      process.env.OTP_TEST_ALLOWED_PHONES = reason === 'removed' ? newPhone : [oldPhone, newPhone].join(',');
      const prisma = {
        customer: {
          findUnique: jest.fn().mockResolvedValueOnce({ id: 'customer-1', phone: oldPhone }).mockResolvedValueOnce(null),
          update: jest.fn(),
        },
        customerOtp: { findFirst: jest.fn() },
      };
      const service = new AccountService(prisma as unknown as PrismaService, mockCompanionClient);
      const submitted = reason === 'retired' ? RETIRED_QA_TEST_OTP : QA_TEST_OTP;
      await expect(service.verifyChangeMobile('customer-1', oldPhone, newPhone, submitted, submitted))
        .rejects.toBeInstanceOf(UnauthorizedException);
      expect(prisma.customerOtp.findFirst).not.toHaveBeenCalled();
      expect(prisma.customer.update).not.toHaveBeenCalled();
    },
  );
});

describe('AccountService reactivation requests', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
    jest.restoreAllMocks();
  });

  it('does not report success while the Admin review path is unavailable', async () => {
    delete process.env.ADMIN_API_URL;
    delete process.env.INTERNAL_SERVICE_SECRET;
    const service = new AccountService({} as PrismaService, mockCompanionClient);

    await expect(service.submitReactivationRequest({ reason: 'Please review my account.' }))
      .rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('forwards reactivation request to Admin S2S and returns pending reference without auto-reactivating', async () => {
    process.env.ADMIN_API_URL = 'https://admin.example.test';
    process.env.INTERNAL_SERVICE_SECRET = 'internal-secret';
    const prisma: any = {
      customer: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'cust-susp',
          phone: '+919876543210',
          accountStatus: 'suspended',
        }),
        update: jest.fn(),
      },
    };
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        appealId: 'app-cust-1',
        referenceCode: 'APP-CUST1',
        status: 'OPEN',
        createdAt: '2026-12-13T12:00:00Z',
        message: 'Queued for review.',
      }),
    } as Response);

    const service = new AccountService(prisma as PrismaService, mockCompanionClient);
    const res = await service.submitReactivationRequest({
      customerId: 'cust-susp',
      reason: 'I understand the guidelines now.',
    });

    expect(res).toMatchObject({
      success: true,
      referenceCode: 'APP-CUST1',
      status: 'OPEN',
    });
    expect(prisma.customer.update).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://admin.example.test/api/internal/moderation/appeals',
      expect.objectContaining({ method: 'POST' }),
    );
  });
});
