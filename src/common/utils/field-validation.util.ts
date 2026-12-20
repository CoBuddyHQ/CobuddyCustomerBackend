/**
 * Shared pure field-validation and normalization helpers (Customer Backend).
 * Preserves leading zeros on numeric identifiers (phone, OTP, Aadhaar, VID).
 * Never logs raw identifiers.
 */

const KNOWN_DIAL_CODES = ['+971', '+91', '+65', '+61', '+44', '+33', '+1'] as const;

export function strictBooleanTransform({ value }: { value: unknown }): unknown {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
  }
  return value;
}

export function trimStringTransform({ value }: { value: unknown }): unknown {
  return typeof value === 'string' ? value.trim() : value;
}

export function normalizeE164Phone(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let compact = raw.trim().replace(/[\s().-]/g, '');
  if (!compact) return '';
  if (compact.startsWith('00')) {
    compact = `+${compact.slice(2)}`;
  }
  if (compact.startsWith('+')) {
    const digits = compact.slice(1);
    if (!/^[1-9]\d{7,14}$/.test(digits)) return '';
    return `+${digits}`;
  }
  // 10-digit Indian mobile without country code
  if (/^[6-9]\d{9}$/.test(compact)) {
    return `+91${compact}`;
  }
  // 12-digit Indian number missing '+'
  if (/^91[6-9]\d{9}$/.test(compact)) {
    return `+${compact}`;
  }
  return '';
}

export function extractCountryCode(e164Phone: string, fallback = '+91'): string {
  if (!e164Phone || !e164Phone.startsWith('+')) return fallback;
  const known = KNOWN_DIAL_CODES.find((code) => e164Phone.startsWith(code));
  if (known) return known;
  // Standard ITU E.164 fallback when dial code isn't in the preset picker list
  if (e164Phone.length > 11) {
    return e164Phone.slice(0, e164Phone.length - 10);
  }
  return fallback;
}

export function parseStrictDdMmYyyy(dob: string): Date | null {
  const trimmed = dob.trim();
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(trimmed);
  if (!match) return null;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null;
  }
  return date;
}

export function calculateExactAge(dob: Date, today: Date = new Date()): number {
  let age = today.getFullYear() - dob.getFullYear();
  const monthDiff = today.getMonth() - dob.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < dob.getDate())) {
    age -= 1;
  }
  return age;
}

export type CanonicalKycDocType = 'AADHAAR' | 'PAN' | 'DL' | 'PASSPORT' | 'VOTER_ID';

export function normalizeKycDocType(raw?: string): CanonicalKycDocType | null {
  if (!raw) return null;
  const upper = raw.trim().toUpperCase();
  if (upper === 'DRIVING_LICENSE' || upper === 'DRIVING_LICENCE' || upper === 'DL') return 'DL';
  if (upper === 'AADHAAR' || upper === 'PAN' || upper === 'PASSPORT' || upper === 'VOTER_ID') {
    return upper;
  }
  return null;
}

/**
 * Validates identity document number format per document type while preserving
 * leading zeros as strings. Format validation NEVER constitutes real verification.
 */
export function validateKycDocNumber(
  docType: CanonicalKycDocType,
  rawNumber: string,
): { normalized: string; error?: string } {
  const trimmed = rawNumber.trim();
  if (!trimmed) return { normalized: '', error: 'Document number is required.' };

  if (docType === 'AADHAAR') {
    const normalized = trimmed.replace(/[\s-]/g, '');
    if (!/^\d{12}$/.test(normalized) && !/^\d{16}$/.test(normalized)) {
      return {
        normalized,
        error: 'Enter a valid 12-digit Aadhaar number or 16-digit VID.',
      };
    }
    return { normalized };
  }

  if (docType === 'PAN') {
    const normalized = trimmed.replace(/\s+/g, '').toUpperCase();
    if (!/^[A-Z]{5}\d{4}[A-Z]$/.test(normalized)) {
      return { normalized, error: 'Enter a valid 10-character PAN (e.g. ABCDE1234F).' };
    }
    return { normalized };
  }

  if (docType === 'DL') {
    const normalized = trimmed.replace(/[\s-]/g, '').toUpperCase();
    if (!/^[A-Z0-9]{8,20}$/.test(normalized)) {
      return { normalized, error: 'Enter a valid Driving Licence number (8–20 letters or digits).' };
    }
    return { normalized };
  }

  if (docType === 'PASSPORT') {
    const normalized = trimmed.replace(/\s+/g, '').toUpperCase();
    if (!/^[A-Z][0-9]{7}$/.test(normalized)) {
      return { normalized, error: 'Enter a valid 8-character Indian Passport number (e.g. A1234567).' };
    }
    return { normalized };
  }

  // VOTER_ID (EPIC)
  const normalized = trimmed.replace(/[\s-]/g, '').toUpperCase();
  if (!/^[A-Z]{3}[0-9]{7}$/.test(normalized) && !/^[A-Z0-9]{10,16}$/.test(normalized)) {
    return { normalized, error: 'Enter a valid Voter ID (EPIC) number (e.g. ABC1234567).' };
  }
  return { normalized };
}
