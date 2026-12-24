import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { Db } from './payments.repository.js';

export interface SessionRow {
  id: string;
  venue_id: string;
  /** The order the session pays, or the gift card it sells. */
  order_id: string;
  purpose: 'order' | 'gift_card';
  provider_session_id: string;
  redirect_url: string;
  amount_cents: number;
  status: 'open' | 'succeeded' | 'failed';
}

const toSession = (row: RowDataPacket): SessionRow => ({
  id: String(row['id']),
  venue_id: String(row['venue_id']),
  order_id: String(row['order_id']),
  purpose: row['purpose'] as SessionRow['purpose'],
  provider_session_id: String(row['provider_session_id']),
  redirect_url: String(row['redirect_url']),
  amount_cents: Number(row['amount_cents']),
  status: row['status'] as SessionRow['status'],
});

async function one(db: Db, sql: string, params: unknown[]): Promise<SessionRow | null> {
  const [rows] = await db.query<RowDataPacket[]>(sql, params);
  return rows[0] === undefined ? null : toSession(rows[0]);
}

export const sessionOfOrder = (db: Db, orderId: string) =>
  one(db, "SELECT * FROM payment_sessions WHERE order_id = ? AND purpose = 'order'", [orderId]);

export const sessionOfGiftCard = (db: Db, giftCardId: string) =>
  one(db, "SELECT * FROM payment_sessions WHERE order_id = ? AND purpose = 'gift_card'", [giftCardId]);

/** Locks the session a provider event is about, so two webhooks of one session are applied one after the other. */
export const lockProviderSession = (tx: PoolConnection, provider: string, providerSessionId: string) =>
  one(tx, 'SELECT * FROM payment_sessions WHERE provider = ? AND provider_session_id = ? FOR UPDATE', [
    provider,
    providerSessionId,
  ]);

export const sessionOfPayment = (tx: PoolConnection, paymentId: string) =>
  one(tx, 'SELECT * FROM payment_sessions WHERE payment_id = ?', [paymentId]);

export async function insertSession(
  tx: PoolConnection,
  row: Omit<SessionRow, 'status'> & { provider: string },
): Promise<void> {
  await tx.query(
    `INSERT INTO payment_sessions (id, venue_id, order_id, purpose, provider, provider_session_id, redirect_url, amount_cents)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.id,
      row.venue_id,
      row.order_id,
      row.purpose,
      row.provider,
      row.provider_session_id,
      row.redirect_url,
      row.amount_cents,
    ],
  );
}

export async function settleSession(
  tx: PoolConnection,
  id: string,
  status: 'succeeded' | 'failed',
  paymentId: string | null,
): Promise<void> {
  await tx.query('UPDATE payment_sessions SET status = ?, payment_id = ? WHERE id = ?', [status, paymentId, id]);
}

/** Stores a provider event id. False when it was stored before, so the event is a repeat. */
export async function rememberEvent(tx: PoolConnection, provider: string, eventId: string): Promise<boolean> {
  const [result] = await tx.query<RowDataPacket[] & { affectedRows: number }>(
    'INSERT IGNORE INTO provider_events (provider, event_id) VALUES (?, ?)',
    [provider, eventId],
  );
  return (result as unknown as { affectedRows: number }).affectedRows === 1;
}
