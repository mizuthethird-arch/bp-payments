import { z } from 'zod';
import type { OrderTotal } from '../application/order.js';

const TIMEOUT_MS = 2000;

const totalSchema = z.object({
  order_id: z.string(),
  venue_id: z.string().min(1),
  status: z.string().min(1),
  total_cents: z.int().min(0),
  items: z.array(z.object({ id: z.string(), name: z.string(), qty: z.int().min(1), price_cents: z.int().min(0) })),
});

export interface OrderingClientOptions {
  orderingUrl: string;
  getServiceToken: (scope: string) => Promise<string>;
  timeoutMs?: number;
}

/**
 * Reads the venue, the status, the total and the lines of an order from bp-ordering with an orders.total service token.
 * Gives null when the order is unknown and throws on any other failure.
 */
export function createOrderTotalReader(
  options: OrderingClientOptions,
): (orderId: string) => Promise<OrderTotal | null> {
  return async (orderId) => {
    const token = await options.getServiceToken('orders.total');
    const response = await fetch(`${options.orderingUrl}/internal/orders/${orderId}/total`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`order total request failed: ${String(response.status)}`);
    const { total_cents, venue_id, status, items } = totalSchema.parse(await response.json());
    return { total_cents, venue_id, status, items };
  };
}
