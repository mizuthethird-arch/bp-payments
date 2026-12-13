import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { DbPool } from '@barpraza/service-kit';
import type { Charge, PaymentMethod } from '../domain/payment.js';

export type Db = DbPool | PoolConnection;

export interface Payment {
  id: string;
  order_id: string;
  method: PaymentMethod;
  amount_cents: number;
  tendered_cents: number | null;
  change_cents: number;
  status: 'succeeded';
  refunded_cents: number;
  split_part_id: string | null;
  taken_by: string;
  taken_by_name: string;
  created_at: string;
}

function toPayment(row: RowDataPacket): Payment {
  return {
    id: String(row['id']),
    order_id: String(row['order_id']),
    method: row['method'] as PaymentMethod,
    amount_cents: Number(row['amount_cents']),
    tendered_cents: row['tendered_cents'] === null ? null : Number(row['tendered_cents']),
    change_cents: Number(row['change_cents']),
    status: 'succeeded',
    refunded_cents: Number(row['refunded_cents']),
    split_part_id: row['split_part_id'] === null ? null : String(row['split_part_id']),
    taken_by: String(row['taken_by']),
    taken_by_name: String(row['taken_by_name']),
    created_at: (row['created_at'] as Date).toISOString(),
  };
}

const WITH_REFUNDED = `SELECT p.*, COALESCE((SELECT SUM(r.amount_cents) FROM refunds r WHERE r.payment_id = p.id), 0) AS refunded_cents FROM payments p`;

export async function insertPayment(
  db: Db,
  row: {
    id: string;
    venueId: string;
    orderId: string;
    charge: Charge;
    splitPartId: string | null;
    takenBy: string;
    takenByName: string;
  },
): Promise<void> {
  const { charge } = row;
  await db.query(
    `INSERT INTO payments (id, venue_id, order_id, method, amount_cents, tendered_cents, change_cents, split_part_id, taken_by, taken_by_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.id,
      row.venueId,
      row.orderId,
      charge.method,
      charge.amount_cents,
      charge.tendered_cents,
      charge.change_cents,
      row.splitPartId,
      row.takenBy,
      row.takenByName,
    ],
  );
}

/** A payment just written on the same transaction. */
export async function readPayment(db: Db, venueId: string, id: string): Promise<Payment> {
  const [rows] = await db.query<RowDataPacket[]>(`${WITH_REFUNDED} WHERE p.venue_id = ? AND p.id = ?`, [venueId, id]);
  return toPayment(rows[0] as RowDataPacket);
}

/** What an order has paid so far. Locks those payments, so two payments of one order are checked one after the other. */
export async function lockPaidCents(db: Db, venueId: string, orderId: string): Promise<number> {
  const [rows] = await db.query<RowDataPacket[]>(
    'SELECT COALESCE(SUM(amount_cents), 0) AS paid FROM payments WHERE venue_id = ? AND order_id = ? FOR UPDATE',
    [venueId, orderId],
  );
  return Number(rows[0]?.['paid']);
}

/** The payments of one order, oldest first. */
export async function listOrderPayments(db: Db, venueId: string, orderId: string): Promise<Payment[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `${WITH_REFUNDED} WHERE p.venue_id = ? AND p.order_id = ? ORDER BY p.created_at ASC, p.id ASC`,
    [venueId, orderId],
  );
  return rows.map(toPayment);
}
