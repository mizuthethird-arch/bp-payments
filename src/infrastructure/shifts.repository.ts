import type { DbPool } from '@barpraza/service-kit';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { expectedCashOf } from '../domain/shift.js';

export type Db = DbPool | PoolConnection;

export interface ShiftTotals {
  cash_cents: number;
  card_terminal_cents: number;
  comped_cents: number;
  cash_refunded_cents: number;
  card_terminal_refunded_cents: number;
}

export interface Shift {
  id: string;
  business_date: string;
  status: 'open' | 'closed';
  opened_by: string;
  opened_by_name: string;
  opened_at: string;
  float_cents: number;
  totals: ShiftTotals;
  expected_cash_cents: number;
  closed_by: string | null;
  closed_by_name: string | null;
  closed_at: string | null;
  counted_cash_cents: number | null;
  difference_cents: number | null;
  note: string | null;
}

const inShift = (alias: string) =>
  `${alias}.venue_id = s.venue_id AND ${alias}.created_at >= s.opened_at AND (s.closed_at IS NULL OR ${alias}.created_at <= s.closed_at)`;

const sumOf = (table: string, alias: string, method: string | null) =>
  `(SELECT COALESCE(SUM(${alias}.amount_cents), 0) FROM ${table} ${alias} WHERE ${inShift(alias)}${method === null ? '' : ` AND ${alias}.method = '${method}'`})`;

const SELECT_SHIFT = `SELECT s.*, DATE_FORMAT(s.business_date, '%Y-%m-%d') AS day,
  ${sumOf('payments', 'p', 'cash')} + ${sumOf('gift_card_sales', 'g', 'cash')} AS cash_cents,
  ${sumOf('payments', 'p', 'card_terminal')} + ${sumOf('gift_card_sales', 'g', 'card_terminal')} AS card_terminal_cents,
  ${sumOf('comps', 'c', null)} AS comped_cents,
  ${sumOf('refunds', 'r', 'cash')} AS cash_refunded_cents,
  ${sumOf('refunds', 'r', 'card_terminal')} AS card_terminal_refunded_cents
  FROM shifts s`;

const orNull = <T>(value: unknown, convert: (raw: never) => T): T | null =>
  value === null ? null : convert(value as never);

function toShift(row: RowDataPacket): Shift {
  const totals = {
    cash_cents: Number(row['cash_cents']),
    card_terminal_cents: Number(row['card_terminal_cents']),
    comped_cents: Number(row['comped_cents']),
    cash_refunded_cents: Number(row['cash_refunded_cents']),
    card_terminal_refunded_cents: Number(row['card_terminal_refunded_cents']),
  };
  const closed = row['closed_at'] !== null;
  return {
    id: String(row['id']),
    business_date: String(row['day']),
    status: closed ? 'closed' : 'open',
    opened_by: String(row['opened_by']),
    opened_by_name: String(row['opened_by_name']),
    opened_at: (row['opened_at'] as Date).toISOString(),
    float_cents: Number(row['float_cents']),
    totals,
    expected_cash_cents: closed
      ? Number(row['expected_cash_cents'])
      : expectedCashOf({ float_cents: Number(row['float_cents']), ...totals }),
    closed_by: orNull(row['closed_by'], String),
    closed_by_name: orNull(row['closed_by_name'], String),
    closed_at: orNull(row['closed_at'], (value: Date) => value.toISOString()),
    counted_cash_cents: orNull(row['counted_cash_cents'], Number),
    difference_cents: orNull(row['difference_cents'], Number),
    note: orNull(row['note'], String),
  };
}

/** A shift of the venue by id, with its totals, or null. */
export async function readShift(db: Db, venueId: string, id: string): Promise<Shift | null> {
  const [rows] = await db.query<RowDataPacket[]>(`${SELECT_SHIFT} WHERE s.venue_id = ? AND s.id = ?`, [venueId, id]);
  return rows[0] === undefined ? null : toShift(rows[0]);
}

/** The shift that is open, else the shift of that business date, or null. */
export async function readCurrentShift(db: Db, venueId: string, day: string): Promise<Shift | null> {
  const [rows] = await db.query<RowDataPacket[]>(
    `${SELECT_SHIFT} WHERE s.venue_id = ? AND (s.closed_at IS NULL OR s.business_date = ?)
     ORDER BY (s.closed_at IS NULL) DESC, s.opened_at DESC LIMIT 1`,
    [venueId, day],
  );
  return rows[0] === undefined ? null : toShift(rows[0]);
}

/** Whether the venue has an open shift. Shares its row lock until the transaction ends, so closing the shift waits for payments being recorded. */
export async function lockOpenShift(tx: PoolConnection, venueId: string): Promise<boolean> {
  const [rows] = await tx.query<RowDataPacket[]>(
    'SELECT id FROM shifts WHERE venue_id = ? AND closed_at IS NULL LIMIT 1 FOR SHARE',
    [venueId],
  );
  return rows.length > 0;
}

/** Whether a shift is still open or the business date already had its shift. */
export async function hasBlockingShift(db: Db, venueId: string, day: string): Promise<boolean> {
  const [rows] = await db.query<RowDataPacket[]>(
    'SELECT id FROM shifts WHERE venue_id = ? AND (closed_at IS NULL OR business_date = ?) LIMIT 1',
    [venueId, day],
  );
  return rows.length > 0;
}

/** Inserts an open shift. Returns false when the business date already has one, which the unique key decides. */
export async function insertShift(
  db: Db,
  row: {
    id: string;
    venueId: string;
    businessDate: string;
    openedBy: string;
    openedByName: string;
    floatCents: number;
  },
): Promise<boolean> {
  try {
    await db.query(
      'INSERT INTO shifts (id, venue_id, business_date, opened_by, opened_by_name, float_cents) VALUES (?, ?, ?, ?, ?, ?)',
      [row.id, row.venueId, row.businessDate, row.openedBy, row.openedByName, row.floatCents],
    );
    return true;
  } catch (error) {
    if ((error as { errno?: number }).errno === 1062) return false;
    throw error;
  }
}

/** Locks a shift of the venue until the transaction ends, so two closes of it are checked one after the other. */
export async function lockShift(tx: PoolConnection, venueId: string, id: string): Promise<{ closed: boolean } | null> {
  const [rows] = await tx.query<RowDataPacket[]>(
    'SELECT closed_at FROM shifts WHERE venue_id = ? AND id = ? FOR UPDATE',
    [venueId, id],
  );
  return rows[0] === undefined ? null : { closed: rows[0]['closed_at'] !== null };
}

/** Marks a locked shift as closed with the count, the expected cash and the difference. */
export async function closeShift(
  tx: PoolConnection,
  row: {
    id: string;
    closedBy: string;
    closedByName: string;
    countedCents: number;
    expectedCents: number;
    differenceCents: number;
    note: string | null;
  },
): Promise<void> {
  await tx.query(
    `UPDATE shifts SET closed_by = ?, closed_by_name = ?, closed_at = CURRENT_TIMESTAMP(3), counted_cash_cents = ?,
       expected_cash_cents = ?, difference_cents = ?, note = ? WHERE id = ?`,
    [row.closedBy, row.closedByName, row.countedCents, row.expectedCents, row.differenceCents, row.note, row.id],
  );
}
