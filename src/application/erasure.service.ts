import { createOutbox } from '@barpraza/service-kit';
import type { PoolConnection } from 'mysql2/promise';
import type { SavedCards } from './saved-cards.service.js';

export interface ErasureRequest {
  customer_id: string | null;
  request_id: string;
  order_ids: string[];
}

export interface Erasure {
  /** Takes the names off the parts of the bill splits of the orders, removes the saved cards of the customer, keeps the amounts, and answers erasure.done. */
  erase(tx: PoolConnection, venueId: string, request: ErasureRequest): Promise<void>;
}

/** The personal data payments holds: the label a diner gets on a split part and the saved cards of a customer. */
export function createErasure(cards: Pick<SavedCards, 'eraseCustomer'>): Erasure {
  return {
    async erase(tx, venueId, request) {
      if (request.order_ids.length > 0) {
        await tx.query(
          `UPDATE bill_split_parts p JOIN bill_splits s ON s.id = p.split_id
              SET p.label = NULL WHERE s.venue_id = ? AND s.order_id IN (?)`,
          [venueId, request.order_ids],
        );
      }
      if (request.customer_id !== null) await cards.eraseCustomer(tx, venueId, request.customer_id);
      await createOutbox({ producer: 'payments', venueId }).enqueue(tx, 'erasure.done', {
        request_id: request.request_id,
        service: 'payments',
      });
    },
  };
}
