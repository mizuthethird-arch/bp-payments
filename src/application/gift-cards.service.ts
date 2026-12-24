import { randomUUID } from 'node:crypto';
import type { PoolConnection } from 'mysql2/promise';
import type { PaymentMethod } from '../domain/payment.js';
import { listComps, lockOrder, readOpenSplit, totalsOf } from '../infrastructure/bills.repository.js';
import { insertGiftCardSale } from '../infrastructure/gift-card-sales.repository.js';
import { insertPayment, listOrderPayments, lockPaidCents } from '../infrastructure/payments.repository.js';
import { lockPayment, refundedCents } from '../infrastructure/refunds.repository.js';
import { sessionOfOrder } from '../infrastructure/sessions.repository.js';
import { lockOpenShift } from '../infrastructure/shifts.repository.js';
import { audit, outboxOf, SYSTEM_ACTOR, type Actor } from './actor.js';
import { readChargeableOrder, refused, type ReadOrderTotal, type Refused } from './order.js';
import type { RefundsService } from './refunds.service.js';

export interface GiftPaymentInput {
  payment_id: string;
  max_cents: number;
}

export interface GiftPayment {
  payment_id: string;
  amount_cents: number;
  left_to_pay_cents: number;
}

export interface GiftCardsService {
  sell(
    tx: PoolConnection,
    actor: Actor,
    giftCardId: string,
    sale: { method: PaymentMethod; amount_cents: number },
  ): Promise<Refused | null>;
  pay(tx: PoolConnection, venueId: string, orderId: string, input: GiftPaymentInput): Promise<GiftPayment | Refused>;
  /** Gives back what gift cards paid of a cancelled order. */
  returnToCards(tx: PoolConnection, venueId: string, orderId: string): Promise<void>;
}

/**
 * The money side of the gift cards of bp-growth. A card sold at the bar counts in the open shift, and a card that
 * pays an order is a gift_card payment of it. Selling a card is not a sale of the day: the money counts when it is spent.
 */
export function createGiftCards(deps: { readOrderTotal: ReadOrderTotal; refunds: RefundsService }): GiftCardsService {
  async function leftToPay(tx: PoolConnection, venueId: string, orderId: string, total: number): Promise<number> {
    const paid = await lockPaidCents(tx, venueId, orderId);
    return total - paid - totalsOf(await listComps(tx, venueId, orderId)).amount;
  }

  return {
    async sell(tx, actor, giftCardId, { method, amount_cents }) {
      if (!(await lockOpenShift(tx, actor.venueId))) {
        return refused(409, 'no_open_shift', 'Open a shift before selling gift cards');
      }
      const isNew = await insertGiftCardSale(tx, {
        id: randomUUID(),
        venue_id: actor.venueId,
        gift_card_id: giftCardId,
        method,
        amount_cents,
        sold_by: actor.staffId,
        sold_by_name: actor.name,
      });
      if (isNew) {
        await audit(tx, actor, {
          action: 'payments.gift_card_sold',
          entity: 'gift_card',
          entityId: giftCardId,
          data: { method, amount_cents: String(amount_cents) },
        });
      }
      return null;
    },

    async pay(tx, venueId, orderId, input) {
      const order = await readChargeableOrder(deps.readOrderTotal, venueId, orderId);
      if ('refused' in order) return order;
      await lockOrder(tx, venueId, orderId);
      const left = await leftToPay(tx, venueId, orderId, order.total_cents);
      const done = await lockPayment(tx, venueId, input.payment_id);
      if (done !== null) return { payment_id: done.id, amount_cents: done.amount_cents, left_to_pay_cents: left };
      const online = await sessionOfOrder(tx, orderId);
      if (left <= 0 || online?.status === 'open') {
        return refused(409, 'nothing_to_pay', 'The order is paid, or it is being paid online');
      }
      if ((await readOpenSplit(tx, venueId, orderId)) !== null) {
        return refused(409, 'split_open', 'Cancel the open split before paying with a gift card');
      }
      const amount = Math.min(left, input.max_cents);
      await insertPayment(tx, {
        id: input.payment_id,
        venueId,
        orderId,
        charge: { method: 'gift_card', amount_cents: amount, tendered_cents: null, change_cents: 0 },
        splitPartId: null,
        takenBy: SYSTEM_ACTOR.staffId,
        takenByName: 'Tarjeta regalo',
      });
      await outboxOf(venueId).enqueue(tx, 'payment.succeeded', {
        payment_id: input.payment_id,
        order_id: orderId,
        method: 'gift_card',
        amount_cents: amount,
      });
      return { payment_id: input.payment_id, amount_cents: amount, left_to_pay_cents: left - amount };
    },

    async returnToCards(tx, venueId, orderId) {
      const payments = await listOrderPayments(tx, venueId, orderId);
      for (const { id } of payments.filter(({ method }) => method === 'gift_card')) {
        const payment = await lockPayment(tx, venueId, id);
        const left = Number(payment?.amount_cents) - (await refundedCents(tx, id));
        if (left <= 0) continue;
        const result = await deps.refunds.refund(tx, { ...SYSTEM_ACTOR, venueId }, id, {
          amount_cents: left,
          reason: 'order_cancelled',
        });
        if ('refused' in result) throw new Error(result.refused.message);
      }
    },
  };
}
