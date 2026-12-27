import {
  DEFAULT_BOOKING_POLICY,
  bookingPaymentWindow,
  evaluateBookingTiming,
  hasSessionGapConflict,
  resolveBookingPolicy,
} from './booking-policy.util';

describe('booking-policy.util — locked Book Now / Schedule Later / 30m total gap rules', () => {
  it('gives 15m fixed accept for Book Now 60m away with dynamic cutoff leaving 35m travel', () => {
    const now = new Date('2026-12-25T11:30:00.000Z'); // 5:00 PM IST
    const start = new Date('2026-12-25T12:30:00.000Z'); // 6:00 PM IST
    const res = evaluateBookingTiming(start, now, DEFAULT_BOOKING_POLICY, 'book_now');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.timing.bookingMode).toBe('book_now');
    expect(res.timing.acceptMinutesAllowed).toBe(15);
    expect(res.timing.paymentHoldMinutes).toBe(10);
    expect(res.timing.acceptExpiresAt.toISOString()).toBe('2026-12-25T11:45:00.000Z');
  });

  it('gives 2h accept / 15m pay hold for same-day scheduled (5h away)', () => {
    const now = new Date('2026-12-25T08:30:00.000Z'); // 2:00 PM IST
    const start = new Date('2026-12-25T13:30:00.000Z'); // 7:00 PM IST
    const res = evaluateBookingTiming(start, now, DEFAULT_BOOKING_POLICY, 'scheduled');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.timing.bookingMode).toBe('scheduled');
    expect(res.timing.acceptMinutesAllowed).toBe(120);
    expect(res.timing.paymentHoldMinutes).toBe(15);
  });

  it('gives 12h accept / 30m pay hold for advance booking 3 days away', () => {
    const now = new Date('2026-12-25T08:30:00.000Z');
    const start = new Date('2026-12-28T12:30:00.000Z');
    const res = evaluateBookingTiming(start, now, DEFAULT_BOOKING_POLICY, 'scheduled');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.timing.acceptMinutesAllowed).toBe(720);
    expect(res.timing.paymentHoldMinutes).toBe(30);
  });

  it('rejects day 8 (beyond rolling 7 local calendar days) and past / too-soon slots', () => {
    const now = new Date('2026-12-25T11:30:00.000Z');
    const day8 = new Date('2027-01-02T12:30:00.000Z');
    const tooSoon = new Date('2026-12-25T12:10:00.000Z'); // 40m away < 10m pay + 30m travel + 5m min accept
    expect(evaluateBookingTiming(day8, now, DEFAULT_BOOKING_POLICY).ok).toBe(false);
    expect(evaluateBookingTiming(tooSoon, now, DEFAULT_BOOKING_POLICY, 'book_now').ok).toBe(false);
  });

  it('enforces EXACT 30-min TOTAL gap between sessions (not 60 min)', () => {
    const s1 = Date.parse('2026-12-26T07:30:00.000Z'); // 1:00 PM IST
    const e1 = Date.parse('2026-12-26T08:30:00.000Z'); // 2:00 PM IST
    const sExact30 = Date.parse('2026-12-26T09:00:00.000Z'); // 2:30 PM IST (exact 30m gap!)
    const eExact30 = Date.parse('2026-12-26T10:00:00.000Z');
    const sTooClose = Date.parse('2026-12-26T08:59:00.000Z'); // 2:29 PM IST (29m gap!)
    const eTooClose = Date.parse('2026-12-26T09:59:00.000Z');

    expect(hasSessionGapConflict(sExact30, eExact30, s1, e1, 30)).toBe(false);
    expect(hasSessionGapConflict(sTooClose, eTooClose, s1, e1, 30)).toBe(true);
    expect(hasSessionGapConflict(s1, e1, sExact30, eExact30, 30)).toBe(false);
  });

  it('respects Admin systemConfig overrides', () => {
    const cfg = resolveBookingPolicy({
      booking: {
        advanceWindowDays: 14,
        bookNowAcceptMinutes: 20,
        betweenSessionGapMinutes: 45,
      },
    });
    expect(cfg.advanceWindowDays).toBe(14);
    expect(cfg.bookNowAcceptMinutes).toBe(20);
    expect(cfg.betweenSessionGapMinutes).toBe(45);
  });

  it('P1 #05: differentiates the exact same 90-min-ahead slot under book_now vs scheduled mode', () => {
    const now = new Date('2026-12-27T10:00:00.000Z'); // 3:30 PM IST
    const ninetyMinsLater = new Date(now.getTime() + 90 * 60_000); // 5:00 PM IST

    const bookNow = evaluateBookingTiming(ninetyMinsLater, now, DEFAULT_BOOKING_POLICY, 'book_now');
    const scheduled = evaluateBookingTiming(ninetyMinsLater, now, DEFAULT_BOOKING_POLICY, 'scheduled');

    expect(bookNow.ok).toBe(true);
    expect(scheduled.ok).toBe(true);
    if (!bookNow.ok || !scheduled.ok) return;

    // Book Now: 15m fixed accept, 10m pay hold, cutoff = 90 - (10+30) = 50m -> acceptExpiresAt = +15m
    expect(bookNow.timing.bookingMode).toBe('book_now');
    expect(bookNow.timing.acceptMinutesAllowed).toBe(15);
    expect(bookNow.timing.paymentHoldMinutes).toBe(10);
    expect(bookNow.timing.acceptExpiresAt.toISOString()).toBe('2026-12-27T10:15:00.000Z');

    // Scheduled (same-day 90m away): 15m pay hold, cutoff = 90 - (15+30) = 45m -> acceptExpiresAt = +45m
    expect(scheduled.timing.bookingMode).toBe('scheduled');
    expect(scheduled.timing.paymentHoldMinutes).toBe(15);
    expect(scheduled.timing.acceptMinutesAllowed).toBe(45);
    expect(scheduled.timing.acceptExpiresAt.toISOString()).toBe('2026-12-27T10:45:00.000Z');
  });
});

describe('accepted booking payment deadline', () => {
  const accepted = new Date('2026-12-27T06:30:00.000Z');
  const start = new Date(+accepted + 90 * 60_000);

  it('keeps a scheduled hold even inside the Book Now window', () => {
    expect(bookingPaymentWindow({ bookingMode: 'scheduled' }, accepted, start).holdMinutes).toBe(15);
    expect(bookingPaymentWindow({ bookingMode: 'book_now' }, accepted, start).holdMinutes).toBe(10);
  });

  it('uses the stored deadline from Companion even with custom timing', () => {
    const due = new Date(+accepted + 12 * 60_000);
    expect(bookingPaymentWindow({ paymentDueAt: due.toISOString() }, accepted, start))
      .toEqual({ paymentDueAt: due, holdMinutes: 12 });
  });

  it('infers timing for old rows without a stored mode or deadline', () => {
    expect(bookingPaymentWindow({}, accepted, start).holdMinutes).toBe(10);
  });
});
