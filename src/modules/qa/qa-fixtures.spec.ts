import { ForbiddenException } from '@nestjs/common';
import { QaFixturesController } from './qa-fixtures.controller';
import {
  assertQaFixtureAllowed,
  isPhoneQaAllowlisted,
  isQaFixtureEnabled,
} from '../../common/utils/qa-fixture.util';

describe('Customer QaFixturesController & security guards', () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...origEnv, NODE_ENV: 'test' };
    delete process.env.QA_FIXTURES_ENABLED;
    delete process.env.QA_ALLOWED_PHONES;
    delete process.env.OTP_TEST_ALLOWED_PHONES;
    delete process.env.QA_FIXTURE_HEADER_SECRET;
  });

  afterAll(() => {
    process.env = origEnv;
  });

  it('hard-denies in production even when QA_FIXTURES_ENABLED=true and allowlisted', async () => {
    process.env.NODE_ENV = 'production';
    process.env.QA_FIXTURES_ENABLED = 'true';
    process.env.QA_ALLOWED_PHONES = '9000000001';
    expect(isQaFixtureEnabled()).toBe(false);
    expect(isPhoneQaAllowlisted('9000000001')).toBe(false);
    expect(() => assertQaFixtureAllowed('9000000001')).toThrow(ForbiddenException);

    const prisma = { customer: { findUnique: jest.fn() }, customerKyc: { upsert: jest.fn() } };
    const ctrl = new QaFixturesController(prisma as any);
    await expect(ctrl.simulateKyc({ user: { sub: 'c1', phone: '9000000001' } })).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.customerKyc.upsert).not.toHaveBeenCalled();
  });

  it('rejects when QA_FIXTURES_ENABLED is not true', () => {
    process.env.QA_ALLOWED_PHONES = '9000000001';
    expect(() => assertQaFixtureAllowed('9000000001')).toThrow(ForbiddenException);
  });

  it('rejects wildcard * and non-allowlisted phones', () => {
    process.env.QA_FIXTURES_ENABLED = 'true';
    process.env.QA_ALLOWED_PHONES = '*,9000000001';
    expect(() => assertQaFixtureAllowed('9999988888')).toThrow(ForbiddenException);
    expect(() => assertQaFixtureAllowed('+919000000001')).not.toThrow();
  });

  it('rejects missing or invalid x-qa-fixture-key when QA_FIXTURE_HEADER_SECRET is configured', () => {
    process.env.QA_FIXTURES_ENABLED = 'true';
    process.env.QA_ALLOWED_PHONES = '9000000001';
    process.env.QA_FIXTURE_HEADER_SECRET = 'qa-secret-123';
    expect(() => assertQaFixtureAllowed('9000000001', undefined)).toThrow(ForbiddenException);
    expect(() => assertQaFixtureAllowed('9000000001', 'wrong-key')).toThrow(ForbiddenException);
    expect(() => assertQaFixtureAllowed('9000000001', 'qa-secret-123')).not.toThrow();
  });

  it('records TEST_SIMULATED KYC fixture without promoting status to verified or granting live access', async () => {
    process.env.QA_FIXTURES_ENABLED = 'true';
    process.env.QA_ALLOWED_PHONES = '9000000001';
    const prisma = {
      customerKyc: {
        findUnique: jest.fn().mockResolvedValue({ status: 'unverified', digilockerMeta: {} }),
        upsert: jest.fn().mockResolvedValue({}),
      },
    };
    const ctrl = new QaFixturesController(prisma as any);
    const res = await ctrl.simulateKyc({ user: { sub: 'c1', phone: '+919000000001' } });
    expect(res).toMatchObject({
      success: true,
      status: 'TEST_SIMULATED',
      provider: 'qa_fixture_simulator',
      environment: 'qa_isolated',
      isTestSimulated: true,
      kycVerified: false,
      grantsLiveAccess: false,
    });
    expect(prisma.customerKyc.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ status: 'unverified' }),
        create: expect.objectContaining({ status: 'unverified' }),
      }),
    );
  });

  it('returns TEST_SIMULATED payment fixture with zero real capture or live booking confirmation', async () => {
    process.env.QA_FIXTURES_ENABLED = 'true';
    process.env.QA_ALLOWED_PHONES = '9000000001';
    const ctrl = new QaFixturesController({} as any);
    const res = await ctrl.simulatePayment({ user: { sub: 'c1', phone: '9000000001' } });
    expect(res).toMatchObject({
      status: 'TEST_SIMULATED',
      isTestSimulated: true,
      realPaymentCaptured: false,
      grantsLiveBooking: false,
    });
  });

  it('getStatus returns disabled in production without leaking allowlist', async () => {
    process.env.NODE_ENV = 'production';
    process.env.QA_FIXTURES_ENABLED = 'true';
    const ctrl = new QaFixturesController({} as any);
    expect(await ctrl.getStatus({ user: { sub: 'c1', phone: '9000000001' } })).toEqual({
      enabled: false,
      allowlisted: false,
      mode: 'disabled',
    });
  });
});
