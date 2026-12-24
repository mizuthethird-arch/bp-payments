import type { DbPool } from '@barpraza/service-kit';
import type { RowDataPacket } from 'mysql2/promise';

/** The payments, refunds and split bills of the orders of one customer, and the saved cards. */
export async function readCustomerData(
  pool: DbPool,
  venueId: string,
  customerId: string,
  orderIds: string[],
): Promise<Record<string, RowDataPacket[]>> {
  const rows = async (sql: string, value: string | string[]) =>
    (await pool.query<RowDataPacket[]>(sql, [venueId, value]))[0];
  const ofOrders = (sql: string) => (orderIds.length === 0 ? [] : rows(sql, orderIds));
  return {
    payments: await ofOrders(
      `SELECT order_id, method, status, amount_cents, created_at FROM payments
       WHERE venue_id = ? AND order_id IN (?) ORDER BY created_at`,
    ),
    refunds: await ofOrders(
      `SELECT order_id, method, amount_cents, reason, created_at FROM refunds
       WHERE venue_id = ? AND order_id IN (?) ORDER BY created_at`,
    ),
    split_parts: await ofOrders(
      `SELECT s.order_id, p.label, p.amount_cents FROM bill_split_parts p JOIN bill_splits s ON s.id = p.split_id
       WHERE s.venue_id = ? AND s.order_id IN (?) ORDER BY s.order_id, p.position`,
    ),
    saved_cards: await rows(
      `SELECT brand, last4, created_at FROM saved_payment_methods
       WHERE venue_id = ? AND customer_id = ? AND removed_at IS NULL ORDER BY created_at`,
      customerId,
    ),
  };
}
