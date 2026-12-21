import { randomUUID } from 'node:crypto';
import type { PoolConnection } from 'mysql2/promise';
import {
  insertRefund,
  lockPayment,
  readRefund,
  refundedCents,
  type Refund,
} from '../infrastructure/refunds.repository.js';
import type { PaymentProvider } from '../ports/payment-provider.js';
import { sessionOfPayment } from '../infrastructure/sessions.repository.js';
import { isOnline } from '../domain/payment.js';
import { audit, outboxOf, type Actor } from './actor.js';
import { refused, type Refused } from './order.js';

export interface RefundInput {
  amount_cents: number;
  reason: string;
}

export interface RefundsService {
  refund(tx: PoolConnection, actor: Actor, paymentId: string, input: RefundInput): Promise<Refund | Refused>;
}

async function refundOnline(
  tx: PoolConnection,
  provider: PaymentProvider | null,
  paymentId: string,
  amountCents: number,
  refundId: string,
): Promise<Refused | null> {
  const session = await sessionOfPayment(tx, paymentId);
  if (provider === null || session === null) {
    return refused(
      409,
      'provider_refund_unavailable',
      'Online payments are off, so this payment cannot be refunded now',
    );
  }
  try {
    await provider.refund({ sessionId: session.provider_session_id, amountCents, idempotencyKey: refundId });
    return null;
  } catch (error) {
    return refused(502, 'provider_error', `The payment provider did not refund: ${(error as Error).message}`);
  }
}

/**
 * Gives money back from a payment, in full or in part. An online payment is refunded through the provider first. The payment row is locked first,
 * so the refunds of one payment add up to at most what was paid, even when requests arrive at the same time.
 * Each refund is stored, audited and announced as payment.refunded in the same transaction.
 */
export function createRefundsService(deps: { provider: PaymentProvider | null }): RefundsService {
  return {
    async refund(tx, actor, paymentId, input) {
      const payment = await lockPayment(tx, actor.venueId, paymentId);
      if (payment === null) return refused(404, 'not_found', 'No such payment');
      const left = payment.amount_cents - (await refundedCents(tx, payment.id));
      if (input.amount_cents > left) {
        return refused(422, 'validation_error', 'The refund is above what is left to refund of the payment');
      }
      const id = randomUUID();
      if (isOnline(payment.method)) {
        const failed = await refundOnline(tx, deps.provider, payment.id, input.amount_cents, id);
        if (failed !== null) return failed;
      }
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
