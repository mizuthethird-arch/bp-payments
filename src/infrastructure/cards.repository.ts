import { randomUUID } from 'node:crypto';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { Db } from './payments.repository.js';

export interface SetupRow {
  id: string;
  venue_id: string;
  customer_id: string;
  status: 'open' | 'saved';
}

export interface CardRow {
  id: string;
  venue_id: string;
  customer_id: string;
  provider_pm_id: string;
  brand: string;
  last4: string;
  created_at: Date;
}

export interface NewCard {
  venue_id: string;
  customer_id: string;
  provider: string;
  provider_pm_id: string;
  brand: string;
  last4: string;
}

const toCard = (row: RowDataPacket): CardRow => ({
  id: String(row['id']),
  venue_id: String(row['venue_id']),
  customer_id: String(row['customer_id']),
  provider_pm_id: String(row['provider_pm_id']),
  brand: String(row['brand']),
  last4: String(row['last4']),
  created_at: row['created_at'] as Date,
});

export async function insertSetup(
  db: Db,
  row: { id: string; venue_id: string; customer_id: string; provider: string; provider_setup_id: string },
): Promise<void> {
  await db.query(
    'INSERT INTO card_setups (id, venue_id, customer_id, provider, provider_setup_id) VALUES (?, ?, ?, ?, ?)',
    [row.id, row.venue_id, row.customer_id, row.provider, row.provider_setup_id],
  );
}

/** Locks the setup a provider event is about. */
export async function lockSetup(
  tx: PoolConnection,
  provider: string,
  providerSetupId: string,
): Promise<SetupRow | null> {
  const [rows] = await tx.query<RowDataPacket[]>(
    'SELECT id, venue_id, customer_id, status FROM card_setups WHERE provider = ? AND provider_setup_id = ? FOR UPDATE',
    [provider, providerSetupId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return {
    id: String(row['id']),
    venue_id: String(row['venue_id']),
    customer_id: String(row['customer_id']),
    status: row['status'] as SetupRow['status'],
  };
}

export async function markSetupSaved(tx: PoolConnection, id: string): Promise<void> {
  await tx.query("UPDATE card_setups SET status = 'saved' WHERE id = ?", [id]);
}

/** Stores a saved card. Answers its id, or null when the provider reference was stored before. */
export async function insertCard(tx: PoolConnection, card: NewCard): Promise<string | null> {
  const id = randomUUID();
  const [result] = await tx.query(
    `INSERT IGNORE INTO saved_payment_methods (id, venue_id, customer_id, provider, provider_pm_id, brand, last4)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, card.venue_id, card.customer_id, card.provider, card.provider_pm_id, card.brand, card.last4],
  );
  return (result as { affectedRows: number }).affectedRows === 1 ? id : null;
}

/** The cards a customer still has, newest first. */
export async function listCards(db: Db, venueId: string, customerId: string): Promise<CardRow[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT * FROM saved_payment_methods
      WHERE venue_id = ? AND customer_id = ? AND removed_at IS NULL
      ORDER BY created_at DESC, id`,
    [venueId, customerId],
  );
  return rows.map(toCard);
}

/** Hides the cards of a customer, one card when an id is given. Answers the cards hidden now. */
export async function hideCards(
  tx: PoolConnection,
  venueId: string,
  customerId: string,
  cardId: string | null,
): Promise<CardRow[]> {
  const [rows] = await tx.query<RowDataPacket[]>(
    `SELECT * FROM saved_payment_methods
      WHERE venue_id = ? AND customer_id = ? AND removed_at IS NULL AND (? IS NULL OR id = ?)
      FOR UPDATE`,
    [venueId, customerId, cardId, cardId],
  );
  const cards = rows.map(toCard);
  if (cards.length > 0) {
    await tx.query('UPDATE saved_payment_methods SET removed_at = CURRENT_TIMESTAMP(3) WHERE id IN (?)', [
      cards.map((card) => card.id),
    ]);
  }
  return cards;
}

/** Removed cards the provider still holds, oldest first. */
export async function cardsToDetach(db: Db, limit: number): Promise<{ id: string; provider_pm_id: string }[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT id, provider_pm_id FROM saved_payment_methods
      WHERE removed_at IS NOT NULL AND detached_at IS NULL
      ORDER BY removed_at LIMIT ?`,
    [limit],
  );
  return rows.map((row) => ({ id: String(row['id']), provider_pm_id: String(row['provider_pm_id']) }));
}

export async function markDetached(db: Db, id: string): Promise<void> {
  await db.query('UPDATE saved_payment_methods SET detached_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [id]);
}

export async function countDetachFailure(db: Db, id: string): Promise<void> {
  await db.query('UPDATE saved_payment_methods SET detach_attempts = detach_attempts + 1 WHERE id = ?', [id]);
}
