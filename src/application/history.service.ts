import type { DbPool } from '@barpraza/service-kit';
import { businessDate } from '../domain/business-day.js';
import { readPaymentHistory, type HistoryPayment } from '../infrastructure/history.repository.js';

export interface PaymentHistoryPage {
  payments: {
    payment_id: string;
    venue_id: string;
    order_id: string;
    method: HistoryPayment['method'];
    amount_cents: number;
    change_cents: number;
    business_date: string;
    created_at: string;
    refunds: { refund_id: string; amount_cents: number; business_date: string; created_at: string }[];
  }[];
  next_cursor: string | null;
}

export interface HistoryService {
  page(after: string | null, limit: number): Promise<PaymentHistoryPage>;
}

/** Gives the payments of every venue a page at a time, with the Madrid business day of each payment and refund. */
export function createHistoryService({ pool }: { pool: DbPool }): HistoryService {
  return {
    async page(after, limit) {
      const found = await readPaymentHistory(pool, after, limit + 1);
      const shown = found.slice(0, limit);
      return {
        payments: shown.map((payment) => ({
          payment_id: payment.payment_id,
          venue_id: payment.venue_id,
          order_id: payment.order_id,
          method: payment.method,
          amount_cents: payment.amount_cents,
          change_cents: payment.change_cents,
          business_date: businessDate(payment.created_at),
          created_at: payment.created_at.toISOString(),
          refunds: payment.refunds.map((refund) => ({
            refund_id: refund.refund_id,
            amount_cents: refund.amount_cents,
            business_date: businessDate(refund.created_at),
            created_at: refund.created_at.toISOString(),
          })),
        })),
        next_cursor: found.length > limit ? (shown[limit - 1] as HistoryPayment).payment_id : null,
      };
    },
  };
}
