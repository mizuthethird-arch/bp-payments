import type { PoolConnection, ResultSetHeader } from 'mysql2/promise';
import type { StoredMethod } from '../domain/payment.js';

export interface GiftCardSale {
  id: string;
  venue_id: string;
  gift_card_id: string;
  method: StoredMethod;
  amount_cents: number;
  sold_by: string;
  sold_by_name: string;
}

/** Stores the sale of a card once. False when the card already has one. */
export async function insertGiftCardSale(tx: PoolConnection, sale: GiftCardSale): Promise<boolean> {
  const [result] = await tx.query<ResultSetHeader>('INSERT IGNORE INTO gift_card_sales SET ?', [sale]);
  return result.affectedRows === 1;
}
