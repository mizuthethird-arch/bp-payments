import type { RowDataPacket } from 'mysql2/promise';
import type { PaymentMethod } from '../domain/payment.js';
import type { Db } from './payments.repository.js';

export interface HistoryPayment {
  payment_id: string;
  venue_id: string;
  order_id: string;
  method: PaymentMethod;
  amount_cents: number;
  change_cents: number;
  created_at: Date;
  refunds: HistoryRefund[];
}

export interface HistoryRefund {
  refund_id: string;
  amount_cents: number;
  created_at: Date;
}

/** Up to `limit` payments of every venue with an id after `after`, ordered by id, each with its refunds oldest first. */
export async function readPaymentHistory(db: Db, after: string | null, limit: number): Promise<HistoryPayment[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT id, venue_id, order_id, method, amount_cents, change_cents, created_at
     FROM payments WHERE id > ? ORDER BY id ASC LIMIT ?`,
    [after ?? '', limit],
  );
  const payments: HistoryPayment[] = rows.map((row) => ({
    payment_id: String(row['id']),
    venue_id: String(row['venue_id']),
    order_id: String(row['order_id']),
    method: row['method'] as PaymentMethod,
    amount_cents: Number(row['amount_cents']),
    change_cents: Number(row['change_cents']),
    created_at: row['created_at'] as Date,
    refunds: [],
  }));
  if (payments.length === 0) return payments;

  const [refundRows] = await db.query<RowDataPacket[]>(
    `SELECT id, payment_id, amount_cents, created_at FROM refunds
     WHERE payment_id IN (?) ORDER BY created_at ASC, id ASC`,
    [payments.map((payment) => payment.payment_id)],
  );
  const byId = new Map(payments.map((payment) => [payment.payment_id, payment]));
  for (const row of refundRows) {
    byId.get(String(row['payment_id']))?.refunds.push({
      refund_id: String(row['id']),
      amount_cents: Number(row['amount_cents']),
      created_at: row['created_at'] as Date,
    });
  }
  return payments;
}
