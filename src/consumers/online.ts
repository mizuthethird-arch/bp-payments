import type { EventEnvelope } from '@barpraza/contracts';
import { consume, type Broker, type Consumer, type DbPool } from '@barpraza/service-kit';
import type { OnlinePayments } from '../application/online-payments.service.js';

export interface OnlineConsumerDeps {
  broker: Broker;
  pool: DbPool;
  online: OnlinePayments;
  onError: (error: unknown) => void;
  queue?: string;
}

/** Opens a provider session when ordering asks for an online payment, and refunds one when ordering asks; once each. */
export function consumeOnline(deps: OnlineConsumerDeps): Promise<Consumer> {
  return consume({
    broker: deps.broker,
    pool: deps.pool,
    queue: deps.queue ?? 'payments.online',
    bindings: ['payment.requested', 'payment.refund_requested'],
    handler: (event, tx) => {
      if (event.type === 'payment.requested') {
        return deps.online.request(tx, event.venue_id, (event as EventEnvelope<'payment.requested'>).data);
      }
      return deps.online.refundRequested(tx, event.venue_id, (event as EventEnvelope<'payment.refund_requested'>).data);
    },
    onError: deps.onError,
  });
}
