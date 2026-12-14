import { createOutbox } from '@barpraza/service-kit';
import type { PoolConnection } from 'mysql2/promise';

export interface ErasureRequest {
  request_id: string;
  order_ids: string[];
}

export interface Erasure {
  /** Takes the names off the parts of the bill splits of the orders, keeps the amounts, and answers erasure.done. */
  erase(tx: PoolConnection, venueId: string, request: ErasureRequest): Promise<void>;
}

/** The only personal data payments holds is the label a diner gets on a split part. */
export function createErasure(): Erasure {
  return {
    async erase(tx, venueId, request) {
      if (request.order_ids.length > 0) {
        await tx.query(
          `UPDATE bill_split_parts p JOIN bill_splits s ON s.id = p.split_id
              SET p.label = NULL WHERE s.venue_id = ? AND s.order_id IN (?)`,
          [venueId, request.order_ids],
        );
      }
      await createOutbox({ producer: 'payments', venueId }).enqueue(tx, 'erasure.done', {
        request_id: request.request_id,
        service: 'payments',
      });
    },
  };
}
