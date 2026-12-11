import { randomUUID } from 'node:crypto';
import type { DbPool } from '@barpraza/service-kit';
import type { PoolConnection } from 'mysql2/promise';
import { toCharge, type PaymentInput } from '../domain/payment.js';
import { insertPayment, listOrderPayments, readPayment, type Payment } from '../infrastructure/payments.repository.js';
import { audit, outboxOf, type Actor } from './actor.js';

export interface OrderPayments {
  order_id: string;
  paid_cents: number;
  items: Payment[];
}

export interface PaymentsService {
  record(
    tx: PoolConnection,
    actor: Actor,
    orderId: string,
    input: PaymentInput,
  ): Promise<Payment | { invalid: string }>;
  ofOrder(venueId: string, orderId: string): Promise<OrderPayments>;
}

/**
 * Payments taken at pickup with cash or the bar's card terminal (amount typed by hand). Each one is stored,
 * audited and announced as payment.succeeded in the same transaction, so ordering learns it was paid.
 */
export function createPaymentsService(deps: { pool: DbPool }): PaymentsService {
  return {
    async record(tx, actor, orderId, input) {
      const charge = toCharge(input);
      if ('invalid' in charge) return charge;
      const id = randomUUID();
      await insertPayment(tx, {
        id,
        venueId: actor.venueId,
        orderId,
        charge,
        takenBy: actor.staffId,
        takenByName: actor.name,
      });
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
        data: { order_id: orderId, method: charge.method, amount_cents: String(charge.amount_cents) },
      });
      return readPayment(tx, actor.venueId, id);
    },

    async ofOrder(venueId, orderId) {
      const items = await listOrderPayments(deps.pool, venueId, orderId);
      const paid = items.reduce((sum, payment) => sum + payment.amount_cents, 0);
      return { order_id: orderId, paid_cents: paid, items };
    },
  };
}
