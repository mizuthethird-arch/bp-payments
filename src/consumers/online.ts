import type { EventEnvelope } from '@barpraza/contracts';
import { consume, type Broker, type Consumer, type DbPool } from '@barpraza/service-kit';
import type { GiftCardsService } from '../application/gift-cards.service.js';
import type { OnlinePayments } from '../application/online-payments.service.js';

type GiftCards = Pick<GiftCardsService, 'returnToCards'>;

export interface OnlineConsumerDeps {
  broker: Broker;
  pool: DbPool;
  online: OnlinePayments;
  giftCards: GiftCards;
  onError: (error: unknown) => void;
  queue?: string;
}

/** Opens a provider session when ordering asks for an online payment, refunds one when ordering asks, and gives the money of gift cards back when an order is cancelled; once each. */
export function consumeOnline(deps: OnlineConsumerDeps): Promise<Consumer> {
  return consume({
    broker: deps.broker,
    pool: deps.pool,
    queue: deps.queue ?? 'payments.online',
    bindings: ['payment.requested', 'payment.refund_requested', 'order.cancelled'],
    handler: (event, tx) => {
      if (event.type === 'payment.requested') {
        return deps.online.request(tx, event.venue_id, (event as EventEnvelope<'payment.requested'>).data);
      }
      if (event.type === 'order.cancelled') {
        const { order_id } = (event as EventEnvelope<'order.cancelled'>).data;
        return deps.giftCards.returnToCards(tx, event.venue_id, order_id);
      }
      return deps.online.refundRequested(tx, event.venue_id, (event as EventEnvelope<'payment.refund_requested'>).data);
    },
    onError: deps.onError,
  });
}
