import { randomUUID } from 'node:crypto';
import { startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { forgetRemovedCards } from '../src/application/retention.js';
import { VENUE_ID } from './helpers.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-20T10:00:00.000Z');
const LIMIT = new Date(NOW.getTime() - 30 * DAY_MS);
const PAST_LIMIT = new Date(LIMIT.getTime() - 1);
const LONG_AGO = new Date('2025-01-01T10:00:00.000Z');

let mysql: MysqlHandle;
let db: TestDatabase;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
});
afterAll(async () => {
  await db.drop();
  await mysql.stop();
});
beforeEach(() => db.pool.query('DELETE FROM saved_payment_methods'));

const saveCard = (name: string, removed_at: Date | null, detached_at: Date | null) =>
  db.pool.query('INSERT INTO saved_payment_methods SET ?', [
    {
      id: randomUUID(),
      venue_id: VENUE_ID,
      customer_id: randomUUID(),
      provider: 'sim',
      provider_pm_id: name,
      brand: 'visa',
      last4: '4242',
      created_at: LONG_AGO,
      removed_at,
      detached_at,
    },
  ]);

async function cardsLeft(): Promise<string[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>(
    'SELECT provider_pm_id FROM saved_payment_methods ORDER BY provider_pm_id',
  );
  return rows.map((row) => String(row['provider_pm_id']));
}

describe('forgetRemovedCards', () => {
  it('deletes the cards detached before the limit and counts them', async () => {
    await saveCard('pm_old', LONG_AGO, LONG_AGO);
    await saveCard('pm_past_limit', LONG_AGO, PAST_LIMIT);
    expect(await forgetRemovedCards(db.pool, 30, NOW)).toEqual({ cards: 2 });
    expect(await cardsLeft()).toEqual([]);
  });

  it('keeps active cards, cards the provider still holds and cards detached at the limit or later', async () => {
    await saveCard('pm_active', null, null);
    await saveCard('pm_at_limit', LONG_AGO, LIMIT);
    await saveCard('pm_held', LONG_AGO, null);
    await saveCard('pm_old', LONG_AGO, LONG_AGO);
    await saveCard('pm_recent', LONG_AGO, NOW);
    expect(await forgetRemovedCards(db.pool, 30, NOW)).toEqual({ cards: 1 });
    expect(await cardsLeft()).toEqual(['pm_active', 'pm_at_limit', 'pm_held', 'pm_recent']);
  });

  it('uses the days it is given', async () => {
    await saveCard('pm_past_limit', LONG_AGO, PAST_LIMIT);
    expect(await forgetRemovedCards(db.pool, 31, NOW)).toEqual({ cards: 0 });
    expect(await forgetRemovedCards(db.pool, 30, NOW)).toEqual({ cards: 1 });
  });

  it('counts 0 on a second run', async () => {
    await saveCard('pm_old', LONG_AGO, LONG_AGO);
    await forgetRemovedCards(db.pool, 30, NOW);
    expect(await forgetRemovedCards(db.pool, 30, NOW)).toEqual({ cards: 0 });
  });

  it('counts from the current time by default', async () => {
    await saveCard('pm_old', LONG_AGO, new Date(Date.now() - 31 * DAY_MS));
    await saveCard('pm_recent', LONG_AGO, new Date(Date.now() - 29 * DAY_MS));
    expect(await forgetRemovedCards(db.pool, 30)).toEqual({ cards: 1 });
    expect(await cardsLeft()).toEqual(['pm_recent']);
  });
});
