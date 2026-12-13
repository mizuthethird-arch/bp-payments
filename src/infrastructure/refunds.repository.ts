import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { PaymentMethod } from '../domain/payment.js';

export interface Refund {
  id: string;
  payment_id: string;
  order_id: string;
  method: PaymentMethod;
  amount_cents: number;
  reason: string;
  refunded_by: string;
  refunded_by_name: string;
  created_at: string;
}

/** A payment as far as a refund needs it: what it was paid with and how much. */
export interface RefundablePayment {
  id: string;
  order_id: string;
  method: PaymentMethod;
  amount_cents: number;
}

/**
 * Finds a payment of the venue and locks its row until the transaction ends. Every refund of that payment
 * starts here, so two refunds of one payment are checked one after the other and never both see the same remainder.
 */
export async function lockPayment(tx: PoolConnection, venueId: string, id: string): Promise<RefundablePayment | null> {
  const [rows] = await tx.query<RowDataPacket[]>(
    'SELECT id, order_id, method, amount_cents FROM payments WHERE venue_id = ? AND id = ? FOR UPDATE',
    [venueId, id],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return {
    id: String(row['id']),
    order_id: String(row['order_id']),
    method: row['method'] as PaymentMethod,
    amount_cents: Number(row['amount_cents']),
  };
}

/** What has been given back of a payment so far. */
export async function refundedCents(tx: PoolConnection, paymentId: string): Promise<number> {
  const [rows] = await tx.query<RowDataPacket[]>(
    'SELECT COALESCE(SUM(amount_cents), 0) AS refunded FROM refunds WHERE payment_id = ?',
    [paymentId],
  );
  return Number(rows[0]?.['refunded']);
}

export async function insertRefund(
  tx: PoolConnection,
  row: {
    id: string;
    venueId: string;
    payment: RefundablePayment;
    amountCents: number;
    reason: string;
    refundedBy: string;
    refundedByName: string;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO refunds (id, venue_id, payment_id, order_id, method, amount_cents, reason, refunded_by, refunded_by_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.id,
      row.venueId,
      row.payment.id,
      row.payment.order_id,
      row.payment.method,
      row.amountCents,
      row.reason,
      row.refundedBy,
      row.refundedByName,
    ],
  );
}

/** A refund just written on the same transaction. */
export async function readRefund(tx: PoolConnection, venueId: string, id: string): Promise<Refund> {
  const [rows] = await tx.query<RowDataPacket[]>('SELECT * FROM refunds WHERE venue_id = ? AND id = ?', [venueId, id]);
  const row = rows[0] as RowDataPacket;
  return {
    id: String(row['id']),
    payment_id: String(row['payment_id']),
    order_id: String(row['order_id']),
    method: row['method'] as PaymentMethod,
    amount_cents: Number(row['amount_cents']),
    reason: String(row['reason']),
    refunded_by: String(row['refunded_by']),
    refunded_by_name: String(row['refunded_by_name']),
    created_at: (row['created_at'] as Date).toISOString(),
  };
}
