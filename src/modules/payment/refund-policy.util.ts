export const REFUND_POLICY_V2_SANDBOX_VERSION = 'v2.0-sandbox';
export const REFUND_POLICY_V1_LIVE_VERSION = 'v1.0-legacy-live';
export const REFUND_QUOTE_TTL_MS = 10 * 60 * 1000;

export type RefundActor = 'customer' | 'companion' | 'platform' | 'no_show';
export type RefundPolicyVersion =
  | typeof REFUND_POLICY_V2_SANDBOX_VERSION
  | typeof REFUND_POLICY_V1_LIVE_VERSION;

export interface RefundPolicyTier {
  label: string;
  minHours: number | null;
  maxHours: number | null;
  refundPercent: number;
}

export interface PaidOrderLike {
  orderId?: string | null;
  paymentId?: string | null;
  amount: number;
  currency?: string | null;
  isTestMode?: boolean | null;
  createdAt?: Date | string | null;
}

export interface CapturedBreakdownPaise {
  paidOrderCount: number;
  capturedPaymentIds: string[];
  primaryOrder: PaidOrderLike | null;
  paidWithCredits: boolean;
  creditPaidBucket: 'paid' | 'promo' | 'test' | null;
  creditPaidPaise: number;
  totalCapturedPaise: number;
  primaryCapturedPaise: number;
  duplicateExtraPaise: number;
}

export interface SafeRefundResult {
  state: 'processed' | 'processing' | 'failed' | 'deferred_unknown' | 'mode_mismatch';
  refundId: string | null;
  existing: boolean;
  isTestMode: boolean;
  error?: string;
}

export function resolveRefundPolicyVersion(booking: {
  paymentMode?: string | null;
}): { version: RefundPolicyVersion; isSandboxPolicy: boolean } {
  const mode = String(booking?.paymentMode || '').toLowerCase();
  const v2ApprovedLive = process.env.ALLOW_REFUND_POLICY_V2_LIVE === 'true';
  const isProd = process.env.NODE_ENV === 'production';
  const isTestKey = (process.env.RAZORPAY_KEY_ID || '').trim().startsWith('rzp_test_');

  if (v2ApprovedLive) {
    return {
      version: REFUND_POLICY_V2_SANDBOX_VERSION,
      isSandboxPolicy: mode === 'test' || isTestKey,
    };
  }
  // Sandbox-only rollout: NEVER apply v2 tiers to live production bookings until approval.
  if (mode === 'test' || (!isProd && mode !== 'live') || (isTestKey && mode !== 'live')) {
    return {
      version: REFUND_POLICY_V2_SANDBOX_VERSION,
      isSandboxPolicy: true,
    };
  }
  return {
    version: REFUND_POLICY_V1_LIVE_VERSION,
    isSandboxPolicy: false,
  };
}

export function getRefundPolicyTiers(version: RefundPolicyVersion): RefundPolicyTier[] {
  if (version === REFUND_POLICY_V2_SANDBOX_VERSION) {
    return [
      { label: '24+ hours before start', minHours: 24, maxHours: null, refundPercent: 100 },
      { label: '6–24 hours before start', minHours: 6, maxHours: 24, refundPercent: 75 },
      { label: '1–6 hours before start', minHours: 1, maxHours: 6, refundPercent: 50 },
      { label: 'Less than 1 hour before start', minHours: 0, maxHours: 1, refundPercent: 25 },
      { label: 'Companion / platform cancel or no-show', minHours: null, maxHours: null, refundPercent: 100 },
      { label: 'Duplicate payment capture (extra charge)', minHours: null, maxHours: null, refundPercent: 100 },
    ];
  }
  return [
    { label: '48+ hours before start', minHours: 48, maxHours: null, refundPercent: 100 },
    { label: '24–48 hours before start', minHours: 24, maxHours: 48, refundPercent: 50 },
    { label: 'Less than 24 hours before start', minHours: 0, maxHours: 24, refundPercent: 0 },
  ];
}

export function computeTierPercent(
  diffHours: number,
  version: RefundPolicyVersion,
  actor: RefundActor = 'customer',
): { refundPercent: number; policyApplied: string } {
  if (actor !== 'customer') {
    return {
      refundPercent: 100,
      policyApplied:
        actor === 'no_show'
          ? 'Companion No-Show (100%)'
          : actor === 'platform'
            ? 'Platform Cancel (100%)'
            : 'Companion Cancel (100%)',
    };
  }
  if (version === REFUND_POLICY_V2_SANDBOX_VERSION) {
    if (diffHours >= 24) return { refundPercent: 100, policyApplied: '24h+ Tier (100%) [v2.0-sandbox]' };
    if (diffHours >= 6) return { refundPercent: 75, policyApplied: '6–24h Tier (75%) [v2.0-sandbox]' };
    if (diffHours >= 1) return { refundPercent: 50, policyApplied: '1–6h Tier (50%) [v2.0-sandbox]' };
    return { refundPercent: 25, policyApplied: '<1h Tier (25%) [v2.0-sandbox]' };
  }
  if (diffHours >= 48) return { refundPercent: 100, policyApplied: '48h+ Tier (100%) [v1.0-live]' };
  if (diffHours >= 24) return { refundPercent: 50, policyApplied: '24–48h Tier (50%) [v1.0-live]' };
  return { refundPercent: 0, policyApplied: '<24h Tier (0%) [v1.0-live]' };
}

export function toPaise(amount: number | string | null | undefined): number {
  const num = Number(amount ?? 0);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num * 100);
}

export function paiseToRupees(paise: number): number {
  if (!Number.isFinite(paise) || paise <= 0) return 0;
  return Math.round(paise) / 100;
}

/**
 * Derive authoritative captured amount strictly in integer paise from paid provider orders
 * (or verified credit payment fields), never blindly trusting a mutable booking.totalAmount.
 */
export function computeCapturedAmountBreakdownPaise(
  paidOrders: PaidOrderLike[],
  booking: {
    paymentStatus?: string | null;
    totalAmount?: number | null;
    creditPaidAmount?: number | null;
    creditPaidBucket?: 'paid' | 'promo' | 'test' | null;
  },
): CapturedBreakdownPaise {
  const creditPaidPaise = toPaise(booking?.creditPaidAmount);
  const creditPaidBucket = (booking?.creditPaidBucket || null) as
    | 'paid'
    | 'promo'
    | 'test'
    | null;
  const paidWithCredits = creditPaidPaise > 0 && Boolean(creditPaidBucket);

  if (paidWithCredits) {
    return {
      paidOrderCount: 1,
      capturedPaymentIds: [],
      primaryOrder: null,
      paidWithCredits: true,
      creditPaidBucket,
      creditPaidPaise,
      totalCapturedPaise: creditPaidPaise,
      primaryCapturedPaise: creditPaidPaise,
      duplicateExtraPaise: 0,
    };
  }

  const validOrders = (paidOrders || []).filter((o) => toPaise(o?.amount) > 0);
  if (validOrders.length > 0) {
    const sorted = [...validOrders].sort((a, b) => {
      const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return ta - tb;
    });
    const primaryOrder = sorted[0];
    const primaryCapturedPaise = toPaise(primaryOrder.amount);
    const totalCapturedPaise = sorted.reduce((acc, o) => acc + toPaise(o.amount), 0);
    const duplicateExtraPaise = Math.max(0, totalCapturedPaise - primaryCapturedPaise);
    const capturedPaymentIds = sorted
      .map((o) => (typeof o.paymentId === 'string' && o.paymentId.trim() ? o.paymentId.trim() : null))
      .filter((id): id is string => Boolean(id));
    return {
      paidOrderCount: sorted.length,
      capturedPaymentIds,
      primaryOrder,
      paidWithCredits: false,
      creditPaidBucket: null,
      creditPaidPaise: 0,
      totalCapturedPaise,
      primaryCapturedPaise,
      duplicateExtraPaise,
    };
  }

  // Fallback only when legacy unit tests / records have paymentStatus=completed without an order row
  const fallbackPaise = booking?.paymentStatus === 'completed' ? toPaise(booking?.totalAmount) : 0;
  return {
    paidOrderCount: fallbackPaise > 0 ? 1 : 0,
    capturedPaymentIds: [],
    primaryOrder: null,
    paidWithCredits: false,
    creditPaidBucket: null,
    creditPaidPaise: 0,
    totalCapturedPaise: fallbackPaise,
    primaryCapturedPaise: fallbackPaise,
    duplicateExtraPaise: 0,
  };
}

export function makeRefundReceiptKey(bookingId: string, suffix = ''): string {
  const cleanId = String(bookingId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const cleanSuffix = suffix ? `_${suffix.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8)}` : '';
  return `ref_${cleanId.slice(0, 34 - cleanSuffix.length)}${cleanSuffix}`.slice(0, 40);
}

/**
 * Lookup-before-POST Razorpay refund helper:
 * 1) Verifies provider mode matches booking mode (test <-> rzp_test_, live <-> rzp_live_).
 * 2) Calls GET /v1/payments/{id}/refunds FIRST.
 *    - If lookup fails / times out / returns non-200 -> returns `deferred_unknown` (NEVER POSTs blindly).
 *    - If a matching refund already exists -> validates amount/payment/currency and returns it (no duplicate).
 * 3) ONLY when lookup confirms HTTP 200 and NO prior matching refund exists -> POSTs refund with
 *    `X-Razorpay-Idempotency` header and deterministic `receipt`.
 */
export async function lookupAndSafelyIssueRazorpayRefund(params: {
  bookingId: string;
  customerId: string;
  paymentId: string;
  amountPaise: number;
  bookingIsTestMode: boolean;
  policyVersion: string;
  reason: string;
  keyId: string;
  keySecret: string;
  receiptKey?: string;
}): Promise<SafeRefundResult> {
  const {
    bookingId,
    customerId,
    paymentId,
    amountPaise,
    bookingIsTestMode,
    policyVersion,
    reason,
    keyId,
    keySecret,
  } = params;

  const isTestKey = keyId.trim().startsWith('rzp_test_');
  const isLiveKey = keyId.trim().startsWith('rzp_live_');
  if (
    !paymentId ||
    paymentId.startsWith('pay_sim_') ||
    !Number.isInteger(amountPaise) ||
    amountPaise <= 0
  ) {
    return {
      state: 'deferred_unknown',
      refundId: null,
      existing: false,
      isTestMode: isTestKey,
      error: 'Invalid payment ID or refund amount.',
    };
  }
  if ((bookingIsTestMode && isLiveKey) || (!bookingIsTestMode && isTestKey && process.env.NODE_ENV === 'production')) {
    return {
      state: 'mode_mismatch',
      refundId: null,
      existing: false,
      isTestMode: isTestKey,
      error: 'Booking payment mode does not match configured Razorpay key mode.',
    };
  }

  const receiptKey = params.receiptKey || makeRefundReceiptKey(bookingId);
  const authHeader = `Basic ${Buffer.from(`${keyId.trim()}:${keySecret.trim()}`).toString('base64')}`;

  // Step 1: Mandatory GET lookup before ANY POST refund call
  let existingItems: Array<{
    id?: unknown;
    payment_id?: unknown;
    amount?: unknown;
    currency?: unknown;
    status?: unknown;
    receipt?: unknown;
    notes?: { bookingId?: unknown };
  }> = [];
  try {
    const listRes = await fetch(
      `https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}/refunds`,
      {
        headers: { Authorization: authHeader },
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!listRes.ok) {
      return {
        state: 'deferred_unknown',
        refundId: null,
        existing: false,
        isTestMode: isTestKey,
        error: `Provider refund lookup returned HTTP ${listRes.status}. Deferred to prevent duplicate refund.`,
      };
    }
    const listJson = (await listRes.json()) as { items?: typeof existingItems };
    if (!listJson || (listJson.items !== undefined && !Array.isArray(listJson.items))) {
      return {
        state: 'deferred_unknown',
        refundId: null,
        existing: false,
        isTestMode: isTestKey,
        error: 'Malformed provider refund lookup response.',
      };
    }
    existingItems = Array.isArray(listJson.items) ? listJson.items : [];
  } catch {
    return {
      state: 'deferred_unknown',
      refundId: null,
      existing: false,
      isTestMode: isTestKey,
      error: 'Provider refund lookup timed out or failed. Deferred to prevent duplicate refund.',
    };
  }

  const matched = existingItems.find(
    (item) =>
      typeof item?.id === 'string' &&
      item.id.startsWith('rfnd_') &&
      (item.receipt === receiptKey ||
        (item.notes?.bookingId === bookingId && Number(item.amount) === amountPaise)),
  );
  if (matched && typeof matched.id === 'string') {
    const matchedAmt = Number(matched.amount);
    const matchedPayId = typeof matched.payment_id === 'string' ? matched.payment_id : paymentId;
    const matchedCur = typeof matched.currency === 'string' ? matched.currency : 'INR';
    if (matchedAmt !== amountPaise || matchedPayId !== paymentId || matchedCur !== 'INR') {
      return {
        state: 'deferred_unknown',
        refundId: null,
        existing: true,
        isTestMode: isTestKey,
        error: 'Existing provider refund did not match expected amount/payment/currency.',
      };
    }
    const st = String(matched.status || 'pending').toLowerCase();
    return {
      state: st === 'processed' ? 'processed' : st === 'failed' ? 'failed' : 'processing',
      refundId: matched.id,
      existing: true,
      isTestMode: isTestKey,
    };
  }

  // Step 2: Lookup returned HTTP 200 and NO prior matching refund -> safe idempotent POST
  try {
    const postRes = await fetch(
      `https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}/refund`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: authHeader,
          'X-Razorpay-Idempotency': `idem_${receiptKey}`,
        },
        body: JSON.stringify({
          amount: amountPaise,
          receipt: receiptKey,
          notes: {
            bookingId,
            customerId,
            policyVersion,
            reason: String(reason || 'Booking cancelled').slice(0, 200),
            idempotencyKey: `refund_${bookingId}`,
          },
        }),
        signal: AbortSignal.timeout(12000),
      },
    );
    if (!postRes.ok) {
      return {
        state: 'deferred_unknown',
        refundId: null,
        existing: false,
        isTestMode: isTestKey,
        error: `Provider refund API returned HTTP ${postRes.status}. Queued for safe retry.`,
      };
    }
    const refundJson = (await postRes.json()) as {
      id?: unknown;
      status?: unknown;
      amount?: unknown;
      payment_id?: unknown;
      currency?: unknown;
    };
    const refundId = typeof refundJson?.id === 'string' ? refundJson.id : '';
    if (!refundId) {
      return {
        state: 'deferred_unknown',
        refundId: null,
        existing: false,
        isTestMode: isTestKey,
        error: 'Payment provider did not return a refund ID.',
      };
    }
    if (
      (refundJson.amount !== undefined && Number(refundJson.amount) !== amountPaise) ||
      (refundJson.payment_id !== undefined && String(refundJson.payment_id) !== paymentId) ||
      (refundJson.currency !== undefined && String(refundJson.currency) !== 'INR')
    ) {
      return {
        state: 'deferred_unknown',
        refundId: null,
        existing: false,
        isTestMode: isTestKey,
        error: 'Provider refund response failed amount/payment/currency verification.',
      };
    }
    const st = String(refundJson.status || 'pending').toLowerCase();
    return {
      state: st === 'processed' ? 'processed' : st === 'failed' ? 'failed' : 'processing',
      refundId,
      existing: false,
      isTestMode: isTestKey,
    };
  } catch {
    return {
      state: 'deferred_unknown',
      refundId: null,
      existing: false,
      isTestMode: isTestKey,
      error: 'Provider refund request timed out. Queued for lookup-first reconciliation.',
    };
  }
}
