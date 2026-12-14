import { randomUUID } from 'node:crypto';
import type { DbPool } from '@barpraza/service-kit';
import type { PoolConnection } from 'mysql2/promise';
import { toCharge, type PaymentInput } from '../domain/payment.js';
import { listComps, lockOrder, markPartPaid, readOpenSplit, totalsOf } from '../infrastructure/bills.repository.js';
import {
  insertPayment,
  listOrderPayments,
  lockPaidCents,
  readPayment,
  type Payment,
} from '../infrastructure/payments.repository.js';
import { lockOpenShift } from '../infrastructure/shifts.repository.js';
import { audit, outboxOf, type Actor } from './actor.js';
import { readChargeableOrder, refused, type ReadOrderTotal, type Refused } from './order.js';

export type { ReadOrderTotal, Refused } from './order.js';

export interface OrderPayments {
  order_id: string;
  paid_cents: number;
  refunded_cents: number;
  items: Payment[];
}

export interface PaymentsService {
  record(
    tx: PoolConnection,
    actor: Actor,
    orderId: string,
    input: PaymentInput,
  ): Promise<Payment | { invalid: string } | Refused>;
  ofOrder(venueId: string, orderId: string): Promise<OrderPayments>;
}

/**
 * Payments taken at pickup with cash or the bar's card terminal (amount typed by hand). Each one is stored,
 * audited and announced as payment.succeeded in the same transaction, so ordering learns it was paid.
 * A payment needs an open shift. With an open split, a payment pays exactly one part of it. Paid plus comped never goes above the order total.
 */
export function createPaymentsService(deps: { pool: DbPool; readOrderTotal: ReadOrderTotal }): PaymentsService {
  return {
    async record(tx, actor, orderId, input) {
      const charge = toCharge(input);
      if ('invalid' in charge) return charge;
      if (!(await lockOpenShift(tx, actor.venueId))) {
        return refused(409, 'no_open_shift', 'Open a shift before taking payments');
      }
      const order = await readChargeableOrder(deps.readOrderTotal, actor.venueId, orderId);
      if ('refused' in order) return order;
      await lockOrder(tx, actor.venueId, orderId);
      const paid = await lockPaidCents(tx, actor.venueId, orderId);
      const comped = totalsOf(await listComps(tx, actor.venueId, orderId)).amount;
      if (paid + comped + charge.amount_cents > order.total_cents) {
        return refused(422, 'validation_error', 'The payment is above what is left to pay');
      }
      const split = await readOpenSplit(tx, actor.venueId, orderId);
      const part = split?.parts.find((candidate) => candidate.id === input.split_part_id);
      if (split !== null && input.split_part_id === undefined) {
        return refused(409, 'split_open', 'Pay a part of the open split, or cancel it');
      }
      if (input.split_part_id !== undefined) {
        if (part === undefined) return refused(404, 'not_found', 'No such split part');
        if (part.payment_id !== null) return refused(409, 'part_paid', 'That part is already paid');
        if (part.amount_cents !== charge.amount_cents) {
          return refused(422, 'validation_error', 'The payment must be the amount of the part');
        }
      }
      const id = randomUUID();
      await insertPayment(tx, {
        id,
        venueId: actor.venueId,
        orderId,
        charge,
        splitPartId: part?.id ?? null,
        takenBy: actor.staffId,
        takenByName: actor.name,
      });
      if (split !== null && part !== undefined) await markPartPaid(tx, split, part.id, id);
      await outboxOf(actor.venueId).enqueue(tx, 'payment.succeeded', {
        payment_id: id,
        order_id: orderId,
        method: charge.method,
        amount_cents: charge.amount_cents,
      });
      await audit(tx, actor, {
        action: 'payments.recorded',
        entity: 'payment',
        entityId: id,
        data: {
          order_id: orderId,
          method: charge.method,
          amount_cents: String(charge.amount_cents),
          ...(part === undefined ? {} : { split_part_id: part.id }),
        },
      });
      return readPayment(tx, actor.venueId, id);
    },

    async ofOrder(venueId, orderId) {
      const items = await listOrderPayments(deps.pool, venueId, orderId);
      const paid = items.reduce((sum, payment) => sum + payment.amount_cents, 0);
      const refunded = items.reduce((sum, payment) => sum + payment.refunded_cents, 0);
      return { order_id: orderId, paid_cents: paid, refunded_cents: refunded, items };
    },
  };
}
