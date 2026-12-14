import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { normalizePhone } from './otp-test.util';

export const MSG91_VERIFY_ACCESS_TOKEN_URL =
  'https://control.msg91.com/api/v5/widget/verifyAccessToken';

export interface Msg91VerifyResponse {
  type?: string;
  message?: string;
  code?: number | string;
}

export async function verifyMsg91AccessToken(
  accessToken: string,
  expectedPhone?: string,
): Promise<Msg91VerifyResponse> {
  const authkey = process.env.MSG91_AUTHKEY?.trim();
  if (!authkey) {
    throw new ServiceUnavailableException(
      'SMS OTP verification is unavailable because MSG91_AUTHKEY is not configured.',
    );
  }

  const token = (accessToken || '').trim();
  if (!token) {
    throw new UnauthorizedException('Missing MSG91 verification token.');
  }

  let response: Response;
  try {
    response = await fetch(MSG91_VERIFY_ACCESS_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        authkey,
        'access-token': token,
      }),
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new ServiceUnavailableException(
      'Unable to reach OTP verification provider. Please try again.',
    );
  }

  const payload = (await response.json().catch(() => null)) as Msg91VerifyResponse | null;
  if (!response.ok || String(payload?.type || '').toLowerCase() !== 'success') {
    const providerMsg = typeof payload?.message === 'string' ? payload.message : '';
    if (/expired/i.test(providerMsg)) {
      throw new UnauthorizedException('OTP has expired. Please request a new one.');
    }
    throw new UnauthorizedException('Invalid or expired OTP verification. Please try again.');
  }

  // If MSG91 returns the verified mobile identifier as payload.message, verify it matches dto.phone
  const msg = typeof payload?.message === 'string' ? payload.message.trim() : '';
  if (expectedPhone && /^[+\d\s-]{10,18}$/.test(msg)) {
    const expectedDigits = normalizePhone(expectedPhone);
    const verifiedDigits = normalizePhone(msg);
    if (
      expectedDigits.length >= 10 &&
      verifiedDigits.length >= 10 &&
      expectedDigits.slice(-10) !== verifiedDigits.slice(-10)
    ) {
      throw new UnauthorizedException(
        'Verified phone number does not match this sign-in request.',
      );
    }
  }

  return payload || { type: 'success' };
}
