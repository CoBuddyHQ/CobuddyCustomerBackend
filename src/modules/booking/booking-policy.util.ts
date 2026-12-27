/**
 * Shared CoBuddy Booking Policy & Slot-Gap Rules (single source of truth).
 *
 * Locked product rules:
 * - Modes: `book_now` (near-term, online & free companions only) and
 *   `scheduled` (rolling next 7 local calendar days; offline allowed if opted-in).
 * - Book Now accept timer: 15 min fixed (clamped by dynamic cutoff).
 * - Same-day Scheduled (2–24h away) accept timer: up to 120 min (clamped by cutoff).
 * - Advance Scheduled (24h–7d away) accept timer: up to 720 min (clamped by cutoff).
 * - Dynamic acceptance cutoff: `startTime - (paymentHoldMinutes + travelPrepMinutes)`.
 * - Payment hold: 10 min (Book Now) / 15 min (Same-day) / 30 min (Advance).
 * - Gap between two sessions: EXACTLY 30 min TOTAL (never 60 min!).
 */

export type BookingMode = 'book_now' | 'scheduled';

export interface BookingPolicyConfig {
  timezone: string;
  advanceWindowDays: number;
  bookNowMaxHoursAway: number;
  bookNowAcceptMinutes: number;
  sameDayAcceptMinutes: number;
  advanceAcceptMinutes: number;
  bookNowPayHoldMinutes: number;
  sameDayPayHoldMinutes: number;
  advancePayHoldMinutes: number;
  travelPrepMinutes: number;
  betweenSessionGapMinutes: number;
  minAcceptWindowMinutes: number;
  durationOptionsHours: number[];
}

export const DEFAULT_BOOKING_POLICY: BookingPolicyConfig = Object.freeze({
  timezone: 'Asia/Kolkata',
  advanceWindowDays: 7,
  bookNowMaxHoursAway: 2,
  bookNowAcceptMinutes: 15,
  sameDayAcceptMinutes: 120,
  advanceAcceptMinutes: 720,
  bookNowPayHoldMinutes: 10,
  sameDayPayHoldMinutes: 15,
  advancePayHoldMinutes: 30,
  travelPrepMinutes: 30,
  betweenSessionGapMinutes: 30,
  minAcceptWindowMinutes: 5,
  durationOptionsHours: [1, 2, 3],
});

function posNum(value: unknown, fallback: number, min = 0, max = 10080): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

export function resolveBookingPolicy(systemConfig?: Record<string, any> | null): BookingPolicyConfig {
  const raw = systemConfig?.booking ?? {};
  const rawDurations = Array.isArray(raw.durationOptionsHours)
    ? raw.durationOptionsHours.map(Number).filter((n: number) => Number.isInteger(n) && n >= 1 && n <= 8)
    : [];
  return {
    timezone: typeof raw.timezone === 'string' && raw.timezone.trim() ? raw.timezone.trim() : DEFAULT_BOOKING_POLICY.timezone,
    advanceWindowDays: Math.round(posNum(raw.advanceWindowDays, DEFAULT_BOOKING_POLICY.advanceWindowDays, 1, 30)),
    bookNowMaxHoursAway: posNum(raw.bookNowMaxHoursAway, DEFAULT_BOOKING_POLICY.bookNowMaxHoursAway, 0.5, 6),
    bookNowAcceptMinutes: Math.round(posNum(raw.bookNowAcceptMinutes, DEFAULT_BOOKING_POLICY.bookNowAcceptMinutes, 5, 60)),
    sameDayAcceptMinutes: Math.round(posNum(raw.sameDayAcceptMinutes, DEFAULT_BOOKING_POLICY.sameDayAcceptMinutes, 10, 360)),
    advanceAcceptMinutes: Math.round(posNum(raw.advanceAcceptMinutes, DEFAULT_BOOKING_POLICY.advanceAcceptMinutes, 30, 1440)),
    bookNowPayHoldMinutes: Math.round(posNum(raw.bookNowPayHoldMinutes, DEFAULT_BOOKING_POLICY.bookNowPayHoldMinutes, 5, 30)),
    sameDayPayHoldMinutes: Math.round(posNum(raw.sameDayPayHoldMinutes, DEFAULT_BOOKING_POLICY.sameDayPayHoldMinutes, 5, 60)),
    advancePayHoldMinutes: Math.round(posNum(raw.advancePayHoldMinutes, DEFAULT_BOOKING_POLICY.advancePayHoldMinutes, 10, 120)),
    travelPrepMinutes: Math.round(posNum(raw.travelPrepMinutes, DEFAULT_BOOKING_POLICY.travelPrepMinutes, 10, 120)),
    betweenSessionGapMinutes: Math.round(posNum(raw.betweenSessionGapMinutes, DEFAULT_BOOKING_POLICY.betweenSessionGapMinutes, 0, 180)),
    minAcceptWindowMinutes: Math.round(posNum(raw.minAcceptWindowMinutes, DEFAULT_BOOKING_POLICY.minAcceptWindowMinutes, 1, 30)),
    durationOptionsHours: rawDurations.length > 0 ? rawDurations : [...DEFAULT_BOOKING_POLICY.durationOptionsHours],
  };
}

/** Returns local calendar day index (days since epoch) in the configured timezone. */
export function getLocalCalendarDayIndex(date: Date, timeZone = 'Asia/Kolkata'): number {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = Number(parts.find((p) => p.type === 'year')?.value);
  const month = Number(parts.find((p) => p.type === 'month')?.value);
  const day = Number(parts.find((p) => p.type === 'day')?.value);
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

export interface ComputedBookingTiming {
  bookingMode: BookingMode;
  dayDiff: number;
  hoursAway: number;
  acceptMinutesAllowed: number;
  paymentHoldMinutes: number;
  travelPrepMinutes: number;
  acceptExpiresAt: Date;
  cutoffAt: Date;
}

export function evaluateBookingTiming(
  startDate: Date,
  now: Date = new Date(),
  policy: BookingPolicyConfig = DEFAULT_BOOKING_POLICY,
  requestedMode?: string | null,
): { ok: true; timing: ComputedBookingTiming } | { ok: false; code: string; message: string } {
  const startMs = startDate.getTime();
  const nowMs = now.getTime();
  if (!Number.isFinite(startMs) || startMs <= nowMs) {
    return { ok: false, code: 'PAST_TIME', message: 'Booking time must be in the future.' };
  }

  const todayIdx = getLocalCalendarDayIndex(now, policy.timezone);
  const targetIdx = getLocalCalendarDayIndex(startDate, policy.timezone);
  const dayDiff = targetIdx - todayIdx;
  if (dayDiff < 0) {
    return { ok: false, code: 'PAST_DATE', message: 'Cannot book a past date.' };
  }
  if (dayDiff > policy.advanceWindowDays) {
    return {
      ok: false,
      code: 'BEYOND_ADVANCE_WINDOW',
      message: `Bookings can be scheduled up to ${policy.advanceWindowDays} days in advance.`,
    };
  }

  const hoursAway = (startMs - nowMs) / 3_600_000;
  const bookingMode: BookingMode =
    requestedMode === 'book_now' || requestedMode === 'scheduled'
      ? requestedMode
      : hoursAway <= policy.bookNowMaxHoursAway
        ? 'book_now'
        : 'scheduled';

  const paymentHoldMinutes =
    bookingMode === 'book_now'
      ? policy.bookNowPayHoldMinutes
      : hoursAway < 24
        ? policy.sameDayPayHoldMinutes
        : policy.advancePayHoldMinutes;

  const baseAcceptMinutes =
    bookingMode === 'book_now'
      ? policy.bookNowAcceptMinutes
      : hoursAway < 24
        ? policy.sameDayAcceptMinutes
        : policy.advanceAcceptMinutes;

  // Dynamic cutoff = startTime - (paymentHoldMinutes + travelPrepMinutes)
  const cutoffMs = startMs - (paymentHoldMinutes + policy.travelPrepMinutes) * 60_000;
  const acceptExpiresMs = Math.min(nowMs + baseAcceptMinutes * 60_000, cutoffMs);
  const availableAcceptMs = acceptExpiresMs - nowMs;

  if (availableAcceptMs < policy.minAcceptWindowMinutes * 60_000) {
    const minLead = policy.minAcceptWindowMinutes + paymentHoldMinutes + policy.travelPrepMinutes;
    return {
      ok: false,
      code: 'INSUFFICIENT_LEAD_TIME',
      message: `Please pick a slot at least ${minLead} minutes from now so acceptance, payment (${paymentHoldMinutes}m), and travel (${policy.travelPrepMinutes}m) fit safely.`,
    };
  }

  return {
    ok: true,
    timing: {
      bookingMode,
      dayDiff,
      hoursAway: Math.round(hoursAway * 100) / 100,
      acceptMinutesAllowed: Math.max(1, Math.floor(availableAcceptMs / 60_000)),
      paymentHoldMinutes,
      travelPrepMinutes: policy.travelPrepMinutes,
      acceptExpiresAt: new Date(acceptExpiresMs),
      cutoffAt: new Date(cutoffMs),
    },
  };
}

export function computePaymentDueAt(
  acceptedAt: Date,
  scheduledStart: Date,
  policy: BookingPolicyConfig = DEFAULT_BOOKING_POLICY,
  mode?: BookingMode | null,
): { holdMinutes: number; paymentDueAt: Date } {
  const acceptedMs = acceptedAt.getTime();
  const startMs = scheduledStart.getTime();
  const hoursAway = Number.isFinite(startMs) ? (startMs - acceptedMs) / 3_600_000 : 24;
  const resolvedMode: BookingMode =
    mode === 'book_now' || mode === 'scheduled'
      ? mode
      : hoursAway <= policy.bookNowMaxHoursAway
        ? 'book_now'
        : 'scheduled';
  const holdMinutes =
    resolvedMode === 'book_now'
      ? policy.bookNowPayHoldMinutes
      : hoursAway < 24
        ? policy.sameDayPayHoldMinutes
        : policy.advancePayHoldMinutes;
  const rawDueMs = acceptedMs + holdMinutes * 60_000;
  const travelCapMs = Number.isFinite(startMs) && startMs > 0
    ? startMs - policy.travelPrepMinutes * 60_000
    : rawDueMs;
  // Cap payment hold so travel buffer is preserved, never before acceptance time.
  const cappedMs = Math.max(acceptedMs, Math.min(rawDueMs, travelCapMs));
  return { holdMinutes, paymentDueAt: new Date(cappedMs) };
}

/**
 * Exact total-gap overlap check between two sessions.
 * Ensures at least `totalGapMinutes` (default 30 min TOTAL, NOT 60 min!)
 * separates the end of either session from the start of the other.
 */
export function hasSessionGapConflict(
  newStartMs: number,
  newEndMs: number,
  existingStartMs: number,
  existingEndMs: number,
  totalGapMinutes = 30,
): boolean {
  const gapMs = Math.max(0, totalGapMinutes) * 60_000;
  return newStartMs < existingEndMs + gapMs && existingStartMs < newEndMs + gapMs;
}

// Use the Companion reservation deadline even when a delayed sync crosses a mode boundary.
export function bookingPaymentWindow(
  booking: { bookingMode?: string | null; paymentDueAt?: Date | string | null },
  acceptedAt: Date,
  startDate: Date,
  policy?: BookingPolicyConfig,
) {
  const mode = booking.bookingMode;
  const fallback = computePaymentDueAt(
    acceptedAt, startDate, policy,
    mode === 'scheduled' || mode === 'book_now' ? mode : undefined,
  );
  if (!booking.paymentDueAt) return fallback;
  const paymentDueAt = new Date(booking.paymentDueAt);
  if (!Number.isFinite(paymentDueAt.getTime())) return fallback;
  return {
    paymentDueAt,
    holdMinutes: Math.max(0, Math.round((paymentDueAt.getTime() - acceptedAt.getTime()) / 60_000)),
  };
}
