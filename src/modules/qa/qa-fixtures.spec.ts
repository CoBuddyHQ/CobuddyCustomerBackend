import { ForbiddenException } from '@nestjs/common';
import { QaFixturesController } from './qa-fixtures.controller';
import {
  assertQaFixtureAllowed,
  isQaFixtureEnabled,
  isUserIdQaAllowlisted,
} from '../../common/utils/qa-fixture.util';

describe('Customer QaFixturesController — strict isolated QA guards', () => {
  const origEnv = { ...process.env };
  const HEADER_SECRET = 'isolated-qa-header-secret-32-chars';

  function enableIsolatedQa() {
    process.env.NODE_ENV = 'test';
    process.env.QA_ENVIRONMENT = 'isolated_qa';
    process.env.QA_FIXTURES_ENABLED = 'true';
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/cobuddy_customer';
    process.env.QA_ISOLATED_DATABASE_URL = 'postgresql://user:pass@localhost:5433/cobuddy_customer_qa';
    process.env.QA_FIXTURE_HEADER_SECRET = HEADER_SECRET;
    process.env.QA_ALLOWED_USER_IDS = 'qa-cust-001';
    delete process.env.WEBSITE_SITE_NAME;
    delete process.env.WEBSITE_INSTANCE_ID;
    delete process.env.QA_ALLOW_DEDICATED_AZURE_QA;
    delete process.env.OTP_TEST_ALLOWED_PHONES;
  }

  beforeEach(() => {
    process.env = { ...origEnv };
    enableIsolatedQa();
  });

  afterAll(() => {
    process.env = origEnv;
  });

  it('rejects production even when every QA flag is enabled', () => {
    process.env.NODE_ENV = 'production';
    expect(isQaFixtureEnabled()).toBe(false);
    expect(isUserIdQaAllowlisted('qa-cust-001')).toBe(false);
    expect(() => assertQaFixtureAllowed('qa-cust-001', HEADER_SECRET)).toThrow(ForbiddenException);
  });

  it('rejects shared dev / staging NODE_ENV without QA_ENVIRONMENT=isolated_qa', () => {
    process.env.NODE_ENV = 'development';
    delete process.env.QA_ENVIRONMENT;
    expect(isQaFixtureEnabled()).toBe(false);
    expect(() => assertQaFixtureAllowed('qa-cust-001', HEADER_SECRET)).toThrow(ForbiddenException);

    process.env.QA_ENVIRONMENT = 'staging';
    expect(() => assertQaFixtureAllowed('qa-cust-001', HEADER_SECRET)).toThrow(ForbiddenException);
  });

  it('rejects shared Azure dev App Service instances', () => {
    process.env.WEBSITE_SITE_NAME = 'cobuddy-customer-api-avinash';
    expect(isQaFixtureEnabled()).toBe(false);
    expect(() => assertQaFixtureAllowed('qa-cust-001', HEADER_SECRET)).toThrow(ForbiddenException);
  });

  it('rejects missing QA_ISOLATED_DATABASE_URL or same database as DATABASE_URL', () => {
    delete process.env.QA_ISOLATED_DATABASE_URL;
    expect(() => assertQaFixtureAllowed('qa-cust-001', HEADER_SECRET)).toThrow(ForbiddenException);

    process.env.QA_ISOLATED_DATABASE_URL = process.env.DATABASE_URL;
    expect(() => assertQaFixtureAllowed('qa-cust-001', HEADER_SECRET)).toThrow(ForbiddenException);
  });

  it('never falls back to OTP_TEST_ALLOWED_PHONES and rejects wildcards', () => {
    process.env.OTP_TEST_ALLOWED_PHONES = '9000000001';
    process.env.QA_ALLOWED_USER_IDS = '*';
    expect(() => assertQaFixtureAllowed('9000000001', HEADER_SECRET)).toThrow(ForbiddenException);
    expect(() => assertQaFixtureAllowed('qa-cust-001', HEADER_SECRET)).toThrow(ForbiddenException);
  });

  it('requires a configured >=16 char header secret and constant-time match', () => {
    process.env.QA_FIXTURE_HEADER_SECRET = 'short';
    expect(() => assertQaFixtureAllowed('qa-cust-001', 'short')).toThrow(ForbiddenException);

    process.env.QA_FIXTURE_HEADER_SECRET = HEADER_SECRET;
    expect(() => assertQaFixtureAllowed('qa-cust-001', undefined)).toThrow(ForbiddenException);
    expect(() => assertQaFixtureAllowed('qa-cust-001', 'wrong-secret-0000000000000000000')).toThrow(ForbiddenException);
  });

  it('returns TEST_SIMULATED without touching live KYC or payment tables', () => {
    const ctrl = new QaFixturesController();
    const kyc = ctrl.simulateKyc({ user: { sub: 'qa-cust-001' } }, HEADER_SECRET);
    const pay = ctrl.simulatePayment({ user: { sub: 'qa-cust-001' } }, HEADER_SECRET);
    expect(kyc).toMatchObject({
      status: 'TEST_SIMULATED',
      provider: 'qa_fixture_simulator',
      environment: 'isolated_qa',
      isTestSimulated: true,
      persistedToLiveKyc: false,
      kycVerified: false,
      grantsLiveAccess: false,
    });
    expect(pay).toMatchObject({
      status: 'TEST_SIMULATED',
      persistedToLiveLedger: false,
      realPaymentCaptured: false,
      grantsLiveBooking: false,
    });
  });

  it('getStatus returns disabled on shared dev / production without leaking allowlist', () => {
    process.env.NODE_ENV = 'development';
    process.env.WEBSITE_SITE_NAME = 'cobuddy-customer-api-avinash';
    const ctrl = new QaFixturesController();
    expect(ctrl.getStatus({ user: { sub: 'qa-cust-001' } }, HEADER_SECRET)).toEqual({
      enabled: false,
      allowlisted: false,
      mode: 'disabled',
    });
  });
});
