import type { DbPool } from '@barpraza/service-kit';
import type { ResultSetHeader } from 'mysql2';

/** Deletes the removed cards when the provider deleted them more than the days ago. */
export async function forgetRemovedCards(pool: DbPool, days: number, now = new Date()): Promise<{ cards: number }> {
  const [result] = await pool.query<ResultSetHeader>(
    'DELETE FROM saved_payment_methods WHERE detached_at < DATE_SUB(?, INTERVAL ? DAY)',
    [now, days],
  );
  return { cards: result.affectedRows };
}
