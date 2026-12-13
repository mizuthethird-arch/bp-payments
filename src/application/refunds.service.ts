import { randomUUID } from 'node:crypto';
import type { PoolConnection } from 'mysql2/promise';
import {
  insertRefund,
  lockPayment,
  readRefund,
  refundedCents,
  type Refund,
} from '../infrastructure/refunds.repository.js';
import { audit, outboxOf, type Actor } from './actor.js';
import { refused, type Refused } from './order.js';

export interface RefundInput {
  amount_cents: number;
  reason: string;
}

export interface RefundsService {
  refund(tx: PoolConnection, actor: Actor, paymentId: string, input: RefundInput): Promise<Refund | Refused>;
}

/**
 * Gives money back from a cash or card-terminal payment, in full or in part. The payment row is locked first,
 * so the refunds of one payment add up to at most what was paid, even when requests arrive at the same time.
 * Each refund is stored, audited and announced as payment.refunded in the same transaction.
 */
export function createRefundsService(): RefundsService {
  return {
    async refund(tx, actor, paymentId, input) {
      const payment = await lockPayment(tx, actor.venueId, paymentId);
      if (payment === null) return refused(404, 'not_found', 'No such payment');
      const left = payment.amount_cents - (await refundedCents(tx, payment.id));
      if (input.amount_cents > left) {
        return refused(422, 'validation_error', 'The refund is above what is left to refund of the payment');
      }
      const id = randomUUID();
      await insertRefund(tx, {
        id,
        venueId: actor.venueId,
        payment,
        amountCents: input.amount_cents,
        reason: input.reason,
        refundedBy: actor.staffId,
        refundedByName: actor.name,
      });
      await outboxOf(actor.venueId).enqueue(tx, 'payment.refunded', {
        refund_id: id,
        payment_id: payment.id,
        order_id: payment.order_id,
        method: payment.method,
        amount_cents: input.amount_cents,
      });
      await audit(tx, actor, {
        action: 'payments.refunded',
        entity: 'refund',
        entityId: id,
        data: {
          payment_id: payment.id,
          order_id: payment.order_id,
          method: payment.method,
          amount_cents: String(input.amount_cents),
          reason: input.reason,
        },
      });
      return readRefund(tx, actor.venueId, id);
    },
  };
}
