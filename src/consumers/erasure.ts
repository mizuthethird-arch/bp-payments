import { consume, type Broker, type Consumer, type DbPool } from '@barpraza/service-kit';
import type { Erasure } from '../application/erasure.service.js';

export interface ErasureConsumerDeps {
  broker: Broker;
  pool: DbPool;
  erasure: Erasure;
  onError: (error: unknown) => void;
}

/** Erases the personal data of a customer who asked for it, once, and answers when done. */
export function consumeErasure(deps: ErasureConsumerDeps): Promise<Consumer> {
  return consume({
    broker: deps.broker,
    pool: deps.pool,
    queue: 'payments.events',
    bindings: ['customer.erasure_requested'],
    handler: (event, tx) =>
      deps.erasure.erase(tx, event.venue_id, event.data as { request_id: string; order_ids: string[] }),
    onError: deps.onError,
  });
}
