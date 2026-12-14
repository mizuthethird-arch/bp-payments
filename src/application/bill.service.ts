import { randomUUID } from 'node:crypto';
import type { DbPool } from '@barpraza/service-kit';
import type { PoolConnection } from 'mysql2/promise';
import { compAmount, type CompKind } from '../domain/comp.js';
import {
  amountParts,
  equalParts,
  itemParts,
  type BillLine,
  type Invalid,
  type ItemGroup,
  type PartDraft,
} from '../domain/split.js';
import {
  cancelSplit,
  insertComp,
  insertSplit,
  listComps,
  lockOrder,
  readComp,
  readOpenSplit,
  readSplit,
  totalsOf,
  type Comp,
  type CompReason,
  type Db,
  type Split,
} from '../infrastructure/bills.repository.js';
import { listOrderPayments } from '../infrastructure/payments.repository.js';
import { audit, outboxOf, type Actor } from './actor.js';
import { readChargeableOrder, readOrder, refused, type ReadOrderTotal, type Refused } from './order.js';

export interface Bill {
  order_id: string;
  total_cents: number;
  paid_cents: number;
  comped_cents: number;
  due_cents: number;
  items: BillLine[];
  comps: Comp[];
  split: Split | null;
}

export type SplitRequest =
  | { mode: 'equal'; people: number }
  | { mode: 'amount'; amounts_cents: number[] }
  | { mode: 'items'; groups: ItemGroup[] };

export type CompRequest = CompKind & { reason: CompReason };

export interface BillService {
  bill(venueId: string, orderId: string): Promise<Bill | Refused>;
  split(tx: PoolConnection, actor: Actor, orderId: string, input: SplitRequest): Promise<Split | Invalid | Refused>;
  cancelSplit(tx: PoolConnection, actor: Actor, orderId: string): Promise<Refused | null>;
  comp(tx: PoolConnection, actor: Actor, orderId: string, input: CompRequest): Promise<Comp | Invalid | Refused>;
}

async function amountsOf(db: Db, venueId: string, orderId: string, totalCents: number) {
  const payments = await listOrderPayments(db, venueId, orderId);
  const paid = payments.reduce((sum, payment) => sum + payment.amount_cents, 0);
  const comps = await listComps(db, venueId, orderId);
  const comped = totalsOf(comps);
  return { paid, comps, comped: comped.amount, units: comped.units, due: totalCents - paid - comped.amount };
}

function draftsOf(input: SplitRequest, items: BillLine[], due: number, untouched: boolean): PartDraft[] | Invalid {
  if (input.mode === 'items') return itemParts(items, input.groups, due, untouched);
  const amounts = input.mode === 'equal' ? equalParts(due, input.people) : amountParts(due, input.amounts_cents);
  if ('invalid' in amounts) return amounts;
  return amounts.map((amount) => ({ label: null, amount_cents: amount, lines: null }));
}

/**
 * The bill of an order: what it costs, what is paid and comped, what is left, how to split it and how to comp it.
 * Splits and comps are written, audited and (comps) announced as payment.comped in the transaction of the change.
 */
export function createBillService(deps: { pool: DbPool; readOrderTotal: ReadOrderTotal }): BillService {
  return {
    async bill(venueId, orderId) {
      const order = await readOrder(deps.readOrderTotal, venueId, orderId);
      if ('refused' in order) return order;
      const amounts = await amountsOf(deps.pool, venueId, orderId, order.total_cents);
      return {
        order_id: orderId,
        total_cents: order.total_cents,
        paid_cents: amounts.paid,
        comped_cents: amounts.comped,
        due_cents: amounts.due,
        items: order.items,
        comps: amounts.comps,
        split: await readOpenSplit(deps.pool, venueId, orderId),
      };
    },

    async split(tx, actor, orderId, input) {
      const order = await readChargeableOrder(deps.readOrderTotal, actor.venueId, orderId);
      if ('refused' in order) return order;
      await lockOrder(tx, actor.venueId, orderId);
      const { paid, comped, due } = await amountsOf(tx, actor.venueId, orderId, order.total_cents);
      const open = await readOpenSplit(tx, actor.venueId, orderId);
      if (open?.parts.some((part) => part.payment_id !== null)) {
        return refused(409, 'split_in_progress', 'A part of the open split is already paid');
      }
      const drafts = draftsOf(input, order.items, due, paid + comped === 0);
      if ('invalid' in drafts) return drafts;
      if (open) await cancelSplit(tx, open.id);
      const id = randomUUID();
      await insertSplit(tx, {
        id,
        venueId: actor.venueId,
        orderId,
        mode: input.mode,
        totalCents: due,
        createdBy: actor.staffId,
        createdByName: actor.name,
        parts: drafts.map((draft) => ({ ...draft, id: randomUUID() })),
      });
      await audit(tx, actor, {
        action: 'payments.split_created',
        entity: 'split',
        entityId: id,
        data: { order_id: orderId, mode: input.mode, parts: String(drafts.length), total_cents: String(due) },
      });
      return readSplit(tx, actor.venueId, id);
    },

    async cancelSplit(tx, actor, orderId) {
      await lockOrder(tx, actor.venueId, orderId);
      const open = await readOpenSplit(tx, actor.venueId, orderId);
      if (open === null) return refused(404, 'not_found', 'No open split');
      if (open.parts.some((part) => part.payment_id !== null)) {
        return refused(409, 'split_in_progress', 'A part of the open split is already paid');
      }
      await cancelSplit(tx, open.id);
      await audit(tx, actor, {
        action: 'payments.split_cancelled',
        entity: 'split',
        entityId: open.id,
        data: { order_id: orderId },
      });
      return null;
    },

    async comp(tx, actor, orderId, input) {
      const order = await readChargeableOrder(deps.readOrderTotal, actor.venueId, orderId);
      if ('refused' in order) return order;
      await lockOrder(tx, actor.venueId, orderId);
      if (await readOpenSplit(tx, actor.venueId, orderId)) {
        return refused(409, 'split_open', 'Cancel the open split before comping');
      }
      const { due, units } = await amountsOf(tx, actor.venueId, orderId, order.total_cents);
      const amount = compAmount(input, due, order.items, units);
      if (typeof amount !== 'number') return amount;
      const id = randomUUID();
      await insertComp(tx, {
        id,
        venueId: actor.venueId,
        orderId,
        kind: input.kind,
        amountCents: amount,
        reason: input.reason,
        lines: input.kind === 'lines' ? input.lines : null,
        givenBy: actor.staffId,
        givenByName: actor.name,
      });
      await outboxOf(actor.venueId).enqueue(tx, 'payment.comped', {
        comp_id: id,
        order_id: orderId,
        kind: input.kind,
        amount_cents: amount,
        reason: input.reason,
        settled: due - amount === 0,
      });
      await audit(tx, actor, {
        action: 'payments.comped',
        entity: 'comp',
        entityId: id,
        data: { order_id: orderId, kind: input.kind, amount_cents: String(amount), reason: input.reason },
      });
      return readComp(tx, actor.venueId, id);
    },
  };
}
