import type { BillLine } from '../domain/split.js';

export interface OrderTotal {
  total_cents: number;
  venue_id: string;
  items: BillLine[];
}

export type ReadOrderTotal = (orderId: string) => Promise<OrderTotal | null>;

export interface Refused {
  refused: { status: number; code: string; message: string };
}

export const refused = (status: number, code: string, message: string): Refused => ({
  refused: { status, code, message },
});

/** Reads an order from ordering. Refuses with 503 when ordering cannot answer and with 404 for an unknown order or another venue. */
export async function readOrder(read: ReadOrderTotal, venueId: string, orderId: string): Promise<OrderTotal | Refused> {
  const order = await read(orderId).catch(() => 'unavailable' as const);
  if (order === 'unavailable')
    return refused(503, 'order_total_unavailable', 'The order total could not be checked, try again');
  if (order === null || order.venue_id !== venueId) return refused(404, 'not_found', 'No such order');
  return order;
}
