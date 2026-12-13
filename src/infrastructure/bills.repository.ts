import type { DbPool } from '@barpraza/service-kit';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { CompedUnits } from '../domain/comp.js';
import type { LineQty, PartDraft } from '../domain/split.js';

export type Db = DbPool | PoolConnection;

export type SplitMode = 'equal' | 'items' | 'amount';
export type CompReason = 'regular_customer' | 'long_wait' | 'bar_error' | 'staff';

export interface SplitPart {
  id: string;
  position: number;
  label: string | null;
  amount_cents: number;
  lines: LineQty[] | null;
  payment_id: string | null;
}

export interface Split {
  id: string;
  order_id: string;
  mode: SplitMode;
  total_cents: number;
  status: 'open' | 'settled' | 'cancelled';
  parts: SplitPart[];
  created_at: string;
}

export interface Comp {
  id: string;
  order_id: string;
  kind: 'lines' | 'percent' | 'amount';
  amount_cents: number;
  reason: CompReason;
  lines: LineQty[] | null;
  given_by: string;
  given_by_name: string;
  created_at: string;
}

/** Makes the changes of one order wait for each other: payments, splits and comps all take this lock first. */
export async function lockOrder(tx: PoolConnection, venueId: string, orderId: string): Promise<void> {
  await tx.query('INSERT IGNORE INTO order_locks (order_id, venue_id) VALUES (?, ?)', [orderId, venueId]);
  await tx.query('SELECT order_id FROM order_locks WHERE order_id = ? FOR UPDATE', [orderId]);
}

function toPart(row: RowDataPacket): SplitPart {
  return {
    id: String(row['id']),
    position: Number(row['position']),
    label: row['label'] === null ? null : String(row['label']),
    amount_cents: Number(row['amount_cents']),
    lines: row['lines'] === null ? null : (row['lines'] as LineQty[]),
    payment_id: row['payment_id'] === null ? null : String(row['payment_id']),
  };
}

function toSplit(row: RowDataPacket, parts: SplitPart[]): Split {
  return {
    id: String(row['id']),
    order_id: String(row['order_id']),
    mode: row['mode'] as SplitMode,
    total_cents: Number(row['total_cents']),
    status: row['status'] as Split['status'],
    parts,
    created_at: (row['created_at'] as Date).toISOString(),
  };
}

async function partsOf(db: Db, splitId: string): Promise<SplitPart[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    'SELECT * FROM bill_split_parts WHERE split_id = ? ORDER BY position',
    [splitId],
  );
  return rows.map(toPart);
}

/** The open split of an order, with its parts, or null. */
export async function readOpenSplit(db: Db, venueId: string, orderId: string): Promise<Split | null> {
  const [rows] = await db.query<RowDataPacket[]>(
    "SELECT * FROM bill_splits WHERE venue_id = ? AND order_id = ? AND status = 'open'",
    [venueId, orderId],
  );
  const row = rows[0];
  return row === undefined ? null : toSplit(row, await partsOf(db, String(row['id'])));
}

export async function readSplit(db: Db, venueId: string, id: string): Promise<Split> {
  const [rows] = await db.query<RowDataPacket[]>('SELECT * FROM bill_splits WHERE venue_id = ? AND id = ?', [
    venueId,
    id,
  ]);
  const row = rows[0] as RowDataPacket;
  return toSplit(row, await partsOf(db, id));
}

export async function insertSplit(
  tx: PoolConnection,
  row: {
    id: string;
    venueId: string;
    orderId: string;
    mode: SplitMode;
    totalCents: number;
    createdBy: string;
    createdByName: string;
    parts: Array<PartDraft & { id: string }>;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO bill_splits (id, venue_id, order_id, mode, total_cents, created_by, created_by_name)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [row.id, row.venueId, row.orderId, row.mode, row.totalCents, row.createdBy, row.createdByName],
  );
  for (const [index, part] of row.parts.entries()) {
    await tx.query(
      'INSERT INTO bill_split_parts (id, split_id, position, label, amount_cents, `lines`) VALUES (?, ?, ?, ?, ?, ?)',
      [
        part.id,
        row.id,
        index + 1,
        part.label,
        part.amount_cents,
        part.lines === null ? null : JSON.stringify(part.lines),
      ],
    );
  }
}

export async function cancelSplit(tx: PoolConnection, id: string): Promise<void> {
  await tx.query("UPDATE bill_splits SET status = 'cancelled' WHERE id = ?", [id]);
}

/** Links the payment to its part and settles the split when its last part is paid. */
export async function markPartPaid(tx: PoolConnection, split: Split, partId: string, paymentId: string): Promise<void> {
  await tx.query('UPDATE bill_split_parts SET payment_id = ? WHERE id = ?', [paymentId, partId]);
  const unpaid = split.parts.filter((part) => part.payment_id === null && part.id !== partId);
  if (unpaid.length === 0) await tx.query("UPDATE bill_splits SET status = 'settled' WHERE id = ?", [split.id]);
}

function toComp(row: RowDataPacket): Comp {
  return {
    id: String(row['id']),
    order_id: String(row['order_id']),
    kind: row['kind'] as Comp['kind'],
    amount_cents: Number(row['amount_cents']),
    reason: row['reason'] as CompReason,
    lines: row['lines'] === null ? null : (row['lines'] as LineQty[]),
    given_by: String(row['given_by']),
    given_by_name: String(row['given_by_name']),
    created_at: (row['created_at'] as Date).toISOString(),
  };
}

export async function listComps(db: Db, venueId: string, orderId: string): Promise<Comp[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    'SELECT * FROM comps WHERE venue_id = ? AND order_id = ? ORDER BY created_at ASC, id ASC',
    [venueId, orderId],
  );
  return rows.map(toComp);
}

export async function readComp(db: Db, venueId: string, id: string): Promise<Comp> {
  const [rows] = await db.query<RowDataPacket[]>('SELECT * FROM comps WHERE venue_id = ? AND id = ?', [venueId, id]);
  return toComp(rows[0] as RowDataPacket);
}

export async function insertComp(
  tx: PoolConnection,
  row: {
    id: string;
    venueId: string;
    orderId: string;
    kind: Comp['kind'];
    amountCents: number;
    reason: CompReason;
    lines: LineQty[] | null;
    givenBy: string;
    givenByName: string;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO comps (id, venue_id, order_id, kind, amount_cents, reason, \`lines\`, given_by, given_by_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.id,
      row.venueId,
      row.orderId,
      row.kind,
      row.amountCents,
      row.reason,
      row.lines === null ? null : JSON.stringify(row.lines),
      row.givenBy,
      row.givenByName,
    ],
  );
}

/** What the comps already took off, in cents and in units of each line. */
export function totalsOf(comps: Comp[]): { amount: number; units: CompedUnits } {
  const units: CompedUnits = {};
  for (const comp of comps) {
    for (const line of comp.lines ?? []) units[line.line_id] = (units[line.line_id] ?? 0) + line.qty;
  }
  return { amount: comps.reduce((sum, comp) => sum + comp.amount_cents, 0), units };
}
