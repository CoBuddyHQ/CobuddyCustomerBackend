import * as crypto from 'crypto';

const BOOKING_REF_PREFIX = 'CB-';
// Unambiguous uppercase alphanumeric set (excludes O/0/I/1 for clear verbal & visual sharing).
const BOOKING_REF_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const BOOKING_REF_LENGTH = 8;

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PUBLIC_BOOKING_REF_REGEX = /^(CB|BK)-[A-Z0-9-]{4,16}$/i;

export function generateShortBookingRef(): string {
  let code = '';
  for (let i = 0; i < BOOKING_REF_LENGTH; i++) {
    code += BOOKING_REF_ALPHABET[crypto.randomInt(0, BOOKING_REF_ALPHABET.length)];
  }
  return `${BOOKING_REF_PREFIX}${code}`;
}

export function isUuidString(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return UUID_REGEX.test(value.trim());
}

export function isValidPublicBookingRef(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 24 || isUuidString(trimmed)) {
    return false;
  }
  return PUBLIC_BOOKING_REF_REGEX.test(trimmed);
}

/**
 * Returns a public human-readable booking reference only when it already
 * conforms to the non-UUID short format; never falls back to or truncates
 * the internal database primary key.
 */
export function resolvePublicBookingRef(value: unknown): string | null {
  if (!isValidPublicBookingRef(value)) {
    return null;
  }
  return String(value).trim().toUpperCase();
}

export function isUniqueBookingRefError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (code !== 'P2002') return false;
  const target = (error as { meta?: { target?: unknown } }).meta?.target;
  if (!target) return true;
  if (Array.isArray(target)) {
    return target.some((entry) => String(entry).toLowerCase().includes('bookingref') || String(entry).toLowerCase().includes('booking_ref'));
  }
  const targetStr = String(target).toLowerCase();
  return targetStr.includes('bookingref') || targetStr.includes('booking_ref');
}
