import { ForbiddenException } from '@nestjs/common';
import * as crypto from 'crypto';
import { normalizePhone } from './otp-test.util';

/**
 * Isolated QA-only fixture guard for Customer Backend.
 *
 * Security invariants:
 *  1. Hard-disabled when NODE_ENV === 'production' (startup also rejects it in main.ts).
 *  2. Requires QA_FIXTURES_ENABLED === 'true'.
 *  3. Requires authenticated user's phone to be explicitly listed in QA_ALLOWED_PHONES
 *     (or existing OTP_TEST_ALLOWED_PHONES). Wildcards are rejected.
 *  4. If QA_FIXTURE_HEADER_SECRET is configured, requires constant-time match on
 *     the `x-qa-fixture-key` header.
 *  5. Never embeds a universal OTP/PIN, never grants real KYC verification,
 *     live booking access, real credits, or real payments.
 */
export const QA_FIXTURE_STATUS = 'TEST_SIMULATED' as const;
export const QA_FIXTURE_PROVIDER = 'qa_fixture_simulator' as const;
export const QA_FIXTURE_ENVIRONMENT = 'qa_isolated' as const;

export const CUSTOMER_QA_FIXTURES = {
  kyc: {
    docType: 'AADHAAR' as const,
    syntheticRef: 'TEST-AADHAAR-FIXTURE',
    legalName: 'QA Synthetic Customer',
    note: 'Documented synthetic fixture only. Never send real Aadhaar data to sandbox.',
  },
  payment: {
    method: 'upi' as const,
    testVpa: 'success@razorpay',
    note: 'Official Razorpay Test Mode fixture reference only. Zero real debit and never confirms live bookings.',
  },
} as const;

function getAllowedPhones(): string[] {
  const raw = process.env.QA_ALLOWED_PHONES ?? process.env.OTP_TEST_ALLOWED_PHONES ?? '';
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && entry !== '*')
    .map((entry) => normalizePhone(entry))
    .filter(Boolean);
}

export function isQaFixtureEnabled(): boolean {
  if (process.env.NODE_ENV === 'production') return false;
  return process.env.QA_FIXTURES_ENABLED === 'true';
}

export function isPhoneQaAllowlisted(phone?: string | null): boolean {
  if (!isQaFixtureEnabled() || !phone) return false;
  const normalized = normalizePhone(phone);
  if (!normalized) return false;
  const allowed = getAllowedPhones();
  if (allowed.length === 0) return false;
  const variants = new Set([normalized]);
  if (normalized.length === 10) variants.add(`91${normalized}`);
  else if (normalized.length === 12 && normalized.startsWith('91')) variants.add(normalized.slice(2));
  return allowed.some((a) => variants.has(a));
}

export function hasValidQaHeader(headerValue?: string | null): boolean {
  const expected = (process.env.QA_FIXTURE_HEADER_SECRET || '').trim();
  if (!expected) return true;
  if (!headerValue || typeof headerValue !== 'string') return false;
  const providedBuf = Buffer.from(headerValue.trim(), 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

export function assertQaFixtureAllowed(phone?: string | null, headerKey?: string | null): void {
  if (process.env.NODE_ENV === 'production') {
    throw new ForbiddenException('QA fixtures are strictly disabled in production.');
  }
  if (!isQaFixtureEnabled()) {
    throw new ForbiddenException('QA fixtures are disabled on this server.');
  }
  if (!hasValidQaHeader(headerKey)) {
    throw new ForbiddenException('Invalid or missing QA fixture authorization key.');
  }
  if (!isPhoneQaAllowlisted(phone)) {
    throw new ForbiddenException('This account is not allowlisted for isolated QA fixtures.');
  }
}
