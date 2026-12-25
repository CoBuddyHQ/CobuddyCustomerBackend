import { ForbiddenException } from '@nestjs/common';
import * as crypto from 'crypto';

/**
 * Strictly isolated QA-only fixture guard for Customer Backend.
 *
 * Defense-in-depth invariants (ALL must pass; otherwise hard-denies 403):
 *  1. NODE_ENV !== 'production' (startup also refuses to boot in main.ts).
 *  2. QA_ENVIRONMENT === 'isolated_qa' (rejects shared dev/staging/Azure servers).
 *  3. QA_FIXTURES_ENABLED === 'true'.
 *  4. WEBSITE_SITE_NAME / WEBSITE_INSTANCE_ID absent (shared Azure dev hard-denied unless
 *     QA_ALLOW_DEDICATED_AZURE_QA === 'true' is explicitly set on a separate QA app).
 *  5. QA_ISOLATED_DATABASE_URL set to a valid PostgreSQL URL whose host+db differs from DATABASE_URL.
 *  6. QA_FIXTURE_HEADER_SECRET (>= 16 chars) configured and matched via constant-time compare.
 *  7. Authenticated user ID explicitly listed in QA_ALLOWED_USER_IDS (NO fallback to OTP_TEST_ALLOWED_PHONES;
 *     wildcards rejected).
 *  8. Never writes ordinary KYC, booking, payment, or credit records.
 */
export const QA_FIXTURE_STATUS = 'TEST_SIMULATED' as const;
export const QA_FIXTURE_PROVIDER = 'qa_fixture_simulator' as const;
export const QA_FIXTURE_ENVIRONMENT = 'isolated_qa' as const;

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

function parseDbIdentity(raw?: string): string | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) return null;
    if (!parsed.hostname || !parsed.pathname || parsed.pathname === '/') return null;
    const port = parsed.port || '5432';
    return `${parsed.hostname.toLowerCase()}:${port}${parsed.pathname.toLowerCase()}`;
  } catch {
    return null;
  }
}

export function hasDistinctIsolatedDatabase(): boolean {
  const qaId = parseDbIdentity(process.env.QA_ISOLATED_DATABASE_URL);
  if (!qaId) return false;
  const primaryRaw = process.env.DATABASE_URL;
  if (!primaryRaw || !primaryRaw.trim()) return true;
  const primaryId = parseDbIdentity(primaryRaw);
  if (!primaryId) return false;
  return qaId !== primaryId;
}

function getAllowedSyntheticUserIds(): string[] {
  const raw = process.env.QA_ALLOWED_USER_IDS ?? '';
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && entry !== '*');
}

export function isIsolatedQaEnvironment(): boolean {
  if (process.env.NODE_ENV === 'production') return false;
  if (process.env.QA_ENVIRONMENT !== 'isolated_qa') return false;
  if (process.env.QA_FIXTURES_ENABLED !== 'true') return false;
  const onSharedAzure = Boolean(
    process.env.WEBSITE_SITE_NAME?.trim() || process.env.WEBSITE_INSTANCE_ID?.trim(),
  );
  if (onSharedAzure && process.env.QA_ALLOW_DEDICATED_AZURE_QA !== 'true') {
    return false;
  }
  return hasDistinctIsolatedDatabase();
}

export function isQaFixtureEnabled(): boolean {
  return isIsolatedQaEnvironment();
}

export function isUserIdQaAllowlisted(userId?: string | null): boolean {
  if (!isIsolatedQaEnvironment() || !userId || !String(userId).trim()) return false;
  const allowed = getAllowedSyntheticUserIds();
  if (allowed.length === 0) return false;
  return allowed.includes(String(userId).trim());
}

export function hasValidQaHeader(headerValue?: string | null): boolean {
  const expected = (process.env.QA_FIXTURE_HEADER_SECRET || '').trim();
  if (expected.length < 16) return false;
  if (!headerValue || typeof headerValue !== 'string') return false;
  const providedBuf = Buffer.from(headerValue.trim(), 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

export function assertQaFixtureAllowed(userId?: string | null, headerKey?: string | null): void {
  if (process.env.NODE_ENV === 'production') {
    throw new ForbiddenException('QA fixtures are strictly disabled in production.');
  }
  if (process.env.QA_ENVIRONMENT !== 'isolated_qa') {
    throw new ForbiddenException('QA fixtures require QA_ENVIRONMENT=isolated_qa.');
  }
  if (process.env.QA_FIXTURES_ENABLED !== 'true') {
    throw new ForbiddenException('QA fixtures are disabled on this server.');
  }
  const onSharedAzure = Boolean(
    process.env.WEBSITE_SITE_NAME?.trim() || process.env.WEBSITE_INSTANCE_ID?.trim(),
  );
  if (onSharedAzure && process.env.QA_ALLOW_DEDICATED_AZURE_QA !== 'true') {
    throw new ForbiddenException('QA fixtures are blocked on shared Azure environments.');
  }
  if (!hasDistinctIsolatedDatabase()) {
    throw new ForbiddenException('QA fixtures require a distinct QA_ISOLATED_DATABASE_URL.');
  }
  if (!hasValidQaHeader(headerKey)) {
    throw new ForbiddenException('Invalid or missing QA fixture authorization key.');
  }
  if (!isUserIdQaAllowlisted(userId)) {
    throw new ForbiddenException('This synthetic account ID is not allowlisted for isolated QA fixtures.');
  }
}
