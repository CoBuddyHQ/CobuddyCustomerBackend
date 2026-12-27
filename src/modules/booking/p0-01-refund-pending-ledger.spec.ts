import * as crypto from 'crypto';
import { BookingService } from './booking.service';
import { PaymentService } from '../payment/payment.service';

describe('P0 #01: Failed refund retry & duplicate webhooks preserve pending wallet ledger sum', () => {
  const prevKeyId = process.env.RAZORPAY_KEY_ID;
  const prevSecret = process.env.RAZORPAY_KEY_SECRET;
  const prevWebhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

  beforeEach(() => {
    process.env.RAZORPAY_KEY_ID = 'rzp_test_p0_01';
    process.env.RAZORPAY_KEY_SECRET = 'secret_p0_01';
    process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_p0_01';
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (prevKeyId === undefined) delete process.env.RAZORPAY_KEY_ID;
    else process.env.RAZORPAY_KEY_ID = prevKeyId;
    if (prevSecret === undefined) delete process.env.RAZORPAY_KEY_SECRET;
    else process.env.RAZORPAY_KEY_SECRET = prevSecret;
    if (prevWebhookSecret === undefined) delete process.env.RAZORPAY_WEBHOOK_SECRET;
    else process.env.RAZORPAY_WEBHOOK_SECRET = prevWebhookSecret;
  });

  function signWebhook(raw: string): string {
    return crypto.createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET!).update(raw).digest('hex');
  }

  function createStatefulDb() {
    const bookings = new Map<string, any>([
      [
        'bk_A',
        {
          id: 'bk_A',
          customerId: 'cust_1',
          status: 'cancelled',
          paymentStatus: 'completed',
          paymentMode: 'test',
          refundMethod: 'original_payment',
          refundStatus: 'failed',
          refundAmount: 100,
          refundId: 'rfnd_a_fail',
          totalAmount: 100,
        },
      ],
      [
        'bk_B',
        {
          id: 'bk_B',
          customerId: 'cust_1',
          status: 'cancelled',
          paymentStatus: 'completed',
          paymentMode: 'test',
          refundMethod: 'original_payment',
          refundStatus: 'processing',
          refundAmount: 300,
          refundId: 'rfnd_b_pending',
          totalAmount: 300,
        },
      ],
    ]);

    const orders = new Map<string, any>([
      [
        'pay_A',
        {
          orderId: 'order_A',
          paymentId: 'pay_A',
          bookingId: 'bk_A',
          customerId: 'cust_1',
          status: 'paid',
          amount: 100,
          isTestMode: true,
          refundId: 'rfnd_a_fail',
        },
      ],
      [
        'pay_B',
        {
          orderId: 'order_B',
          paymentId: 'pay_B',
          bookingId: 'bk_B',
          customerId: 'cust_1',
          status: 'paid',
          amount: 300,
          isTestMode: true,
          refundId: 'rfnd_b_pending',
        },
      ],
    ]);

    const transactions = [
      {
        id: 'tx_A_fail',
        customerId: 'cust_1',
        bookingId: 'bk_A',
        type: 'refund',
        amount: 100,
        status: 'failed',
        referenceId: 'rfnd_a_fail',
        paymentSource: 'Razorpay (Test Mode)',
        description: 'Refund A failed',
      },
      {
        id: 'tx_B_pending',
        customerId: 'cust_1',
        bookingId: 'bk_B',
        type: 'refund',
        amount: 300,
        status: 'pending',
        referenceId: 'rfnd_b_pending',
        paymentSource: 'Razorpay (Test Mode)',
        description: 'Refund B pending',
      },
    ];

    const wallet = { customerId: 'cust_1', pendingRefunds: 300 };

    const matchesStatus = (actual: string, cond: any): boolean => {
      if (cond === undefined) return true;
      if (typeof cond === 'string') return actual === cond;
      if (cond && Array.isArray(cond.in)) return cond.in.includes(actual);
      if (cond && Array.isArray(cond.notIn)) return !cond.notIn.includes(actual);
      if (cond && typeof cond.not === 'string') return actual !== cond.not;
      return true;
    };

    const matchesWhereTx = (row: any, where: any = {}): boolean => {
      if (where.id !== undefined && row.id !== where.id) return false;
      if (where.bookingId !== undefined && row.bookingId !== where.bookingId) return false;
      if (where.type !== undefined && row.type !== where.type) return false;
      if (where.referenceId !== undefined && row.referenceId !== where.referenceId) return false;
      if (!matchesStatus(row.status, where.status)) return false;
      return true;
    };

    const db: any = {
      customerBooking: {
        findFirst: async ({ where }: any) => {
          const b = bookings.get(where.id);
          return b && b.customerId === where.customerId ? { ...b } : null;
        },
        findUnique: async ({ where }: any) => {
          const b = bookings.get(where.id);
          return b ? { ...b } : null;
        },
        update: async ({ where, data }: any) => {
          const b = bookings.get(where.id);
          if (!b) throw new Error('missing booking');
          Object.assign(b, data);
          return { ...b };
        },
        updateMany: async ({ where, data }: any) => {
          let count = 0;
          for (const b of bookings.values()) {
            if (where.id && b.id !== where.id) continue;
            if (where.customerId && b.customerId !== where.customerId) continue;
            if (where.status && !matchesStatus(b.status, where.status)) continue;
            if (where.refundStatus && !matchesStatus(b.refundStatus, where.refundStatus)) continue;
            if (where.OR && Array.isArray(where.OR)) {
              const ok = where.OR.some((clause: any) =>
                clause.refundStatus === null
                  ? b.refundStatus == null
                  : matchesStatus(b.refundStatus, clause.refundStatus),
              );
              if (!ok) continue;
            }
            Object.assign(b, data);
            count += 1;
          }
          return { count };
        },
      },
      customerRazorpayOrder: {
        findMany: async ({ where }: any) =>
          Array.from(orders.values()).filter(
            (o) =>
              (!where.bookingId || o.bookingId === where.bookingId) &&
              (!where.customerId || o.customerId === where.customerId) &&
              (!where.status || o.status === where.status),
          ),
        findFirst: async ({ where }: any) =>
          Array.from(orders.values()).find(
            (o) =>
              (!where.refundId || o.refundId === where.refundId) &&
              (!where.paymentId || o.paymentId === where.paymentId),
          ) || null,
        updateMany: async ({ where, data }: any) => {
          let count = 0;
          for (const o of orders.values()) {
            if (where.paymentId && o.paymentId !== where.paymentId) continue;
            Object.assign(o, data);
            count += 1;
          }
          return { count };
        },
      },
      customerTransaction: {
        findMany: async ({ where }: any) =>
          transactions.filter((t) => matchesWhereTx(t, where)).map((t) => ({ ...t })),
        findFirst: async ({ where }: any) => {
          const hit = transactions.find((t) => matchesWhereTx(t, where));
          return hit ? { ...hit } : null;
        },
        updateMany: async ({ where, data }: any) => {
          let count = 0;
          for (const t of transactions) {
            if (!matchesWhereTx(t, where)) continue;
            Object.assign(t, data);
            count += 1;
          }
          return { count };
        },
      },
      customerWallet: {
        updateMany: async ({ where, data }: any) => {
          if (where.customerId !== wallet.customerId) return { count: 0 };
          if (where.pendingRefunds?.gte !== undefined && wallet.pendingRefunds < where.pendingRefunds.gte) {
            return { count: 0 };
          }
          if (data.pendingRefunds?.decrement !== undefined) {
            wallet.pendingRefunds -= data.pendingRefunds.decrement;
          }
          return { count: 1 };
        },
      },
      $transaction: async (fn: any) => fn(db),
    };

    const ledgerPendingSum = () =>
      transactions
        .filter((t) => t.customerId === 'cust_1' && t.type === 'refund' && t.status === 'pending')
        .reduce((sum, t) => sum + t.amount, 0);

    return { db, bookings, transactions, wallet, ledgerPendingSum };
  }

  it('keeps wallet pendingRefunds at ₹300 (matching ledger sum) across two retries on failed Booking A and duplicate failure webhooks', async () => {
    const { db, bookings, transactions, wallet, ledgerPendingSum } = createStatefulDb();
    const fetchSpy = jest.spyOn(global, 'fetch' as any).mockImplementation(async (url: string, init?: any) => {
      if (init?.method === 'POST') {
        throw new Error(`Unexpected POST refund call to ${url} when failed receipt already exists`);
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            {
              id: 'rfnd_a_fail',
              payment_id: 'pay_A',
              amount: 10000,
              currency: 'INR',
              status: 'failed',
              receipt: 'rf_bk_A_pay_A',
              notes: { bookingId: 'bk_A' },
            },
          ],
        }),
      };
    });

    const bookingService = new BookingService(db);
    const paymentService = new PaymentService(db);

    // Retry failed Booking A twice — provider returns the exact same failed receipt both times
    const retry1 = await bookingService.retryRefund('cust_1', 'bk_A');
    const retry2 = await bookingService.retryRefund('cust_1', 'bk_A');

    expect(retry1.success).toBe(false);
    expect(retry1.refundStatus).toBe('failed');
    expect(retry2.success).toBe(false);
    expect(retry2.refundStatus).toBe('failed');
    expect(fetchSpy).toHaveBeenCalledTimes(2); // lookup only; zero duplicate POST refund attempts
    expect(wallet.pendingRefunds).toBe(300);
    expect(wallet.pendingRefunds).toBe(ledgerPendingSum());
    expect(transactions.find((t) => t.id === 'tx_B_pending')?.status).toBe('pending');
    expect(bookings.get('bk_B')?.refundStatus).toBe('processing');

    // Deliver duplicate refund.failed webhooks for Booking A
    const rawWebhookA = JSON.stringify({
      event: 'refund.failed',
      payload: {
        refund: {
          entity: {
            id: 'rfnd_a_fail',
            payment_id: 'pay_A',
            amount: 10000,
            notes: { bookingId: 'bk_A' },
          },
        },
      },
    });
    const wh1 = await paymentService.handleWebhook(signWebhook(rawWebhookA), rawWebhookA);
    const wh2 = await paymentService.handleWebhook(signWebhook(rawWebhookA), rawWebhookA);
    expect(wh1).toMatchObject({ received: true, duplicate: true });
    expect(wh2).toMatchObject({ received: true, duplicate: true });

    // Wallet pending total MUST stay ₹300 and match ledger sum exactly
    expect(wallet.pendingRefunds).toBe(300);
    expect(wallet.pendingRefunds).toBe(ledgerPendingSum());
    expect(transactions.find((t) => t.id === 'tx_B_pending')?.status).toBe('pending');
  });

  it('decrements Booking B pending total once even when duplicate refund.failed webhooks arrive', async () => {
    const { db, transactions, wallet, ledgerPendingSum } = createStatefulDb();
    const paymentService = new PaymentService(db);

    const rawWebhookB = JSON.stringify({
      event: 'refund.failed',
      payload: {
        refund: {
          entity: {
            id: 'rfnd_b_pending',
            payment_id: 'pay_B',
            amount: 30000,
            notes: { bookingId: 'bk_B' },
          },
        },
      },
    });

    const first = await paymentService.handleWebhook(signWebhook(rawWebhookB), rawWebhookB);
    const second = await paymentService.handleWebhook(signWebhook(rawWebhookB), rawWebhookB);

    expect(first).toMatchObject({ received: true, duplicate: false });
    expect(second).toMatchObject({ received: true, duplicate: true });
    expect(transactions.find((t) => t.id === 'tx_B_pending')?.status).toBe('failed');
    expect(wallet.pendingRefunds).toBe(0);
    expect(wallet.pendingRefunds).toBe(ledgerPendingSum());
  });
});
