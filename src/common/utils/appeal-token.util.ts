import * as crypto from 'crypto';

function resolveSigningSecret(): string {
  const secret = (process.env.JWT_SECRET || process.env.INTERNAL_SERVICE_SECRET || '').trim();
  if (process.env.NODE_ENV === 'production' && (!secret || secret === 'dev-secret-key-only')) {
    throw new Error('FATAL: JWT_SECRET must be explicitly configured in production.');
  }
  return secret || 'dev-secret-key-only';
}

export function createScopedAppealToken(userId: string, accountStatus: string): string {
  const payload = Buffer.from(
    JSON.stringify({
      sub: userId,
      scope: 'account_appeal',
      accountStatus,
      exp: Date.now() + 30 * 60 * 1000,
    }),
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', resolveSigningSecret())
    .update(`ap1.${payload}`)
    .digest('base64url');
  return `ap1.${payload}.${sig}`;
}

export function verifyScopedAppealToken(token?: string | null): {
  userId: string;
  accountStatus: string;
} | null {
  if (!token || typeof token !== 'string' || !token.startsWith('ap1.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1] || !parts[2]) return null;
  const expectedSig = crypto
    .createHmac('sha256', resolveSigningSecret())
    .update(`ap1.${parts[1]}`)
    .digest('base64url');
  const providedBuf = Buffer.from(parts[2]);
  const expectedBuf = Buffer.from(expectedSig);
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (
      parsed?.scope !== 'account_appeal' ||
      !parsed?.sub ||
      typeof parsed?.exp !== 'number' ||
      Date.now() > parsed.exp
    ) {
      return null;
    }
    return {
      userId: String(parsed.sub),
      accountStatus: String(parsed.accountStatus || ''),
    };
  } catch {
    return null;
  }
}

export function verifySignedBearerSub(authorizationHeader?: string | null): string | null {
  if (!authorizationHeader || typeof authorizationHeader !== 'string') return null;
  const match = authorizationHeader.match(/^Bearer\s+([^\s]+)$/i);
  if (!match) return null;
  const parts = match[1].split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
  const rawSecret = (process.env.JWT_SECRET || '').trim();
  if (process.env.NODE_ENV === 'production' && (!rawSecret || rawSecret === 'dev-secret-key-only')) {
    return null;
  }
  const secret = rawSecret || 'dev-secret-key-only';
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${parts[0]}.${parts[1]}`)
    .digest('base64url');
  const providedBuf = Buffer.from(parts[2]);
  const expectedBuf = Buffer.from(expectedSig);
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (typeof payload?.exp === 'number' && Date.now() >= payload.exp * 1000) {
      return null;
    }
    return payload?.sub ? String(payload.sub) : null;
  } catch {
    return null;
  }
}
