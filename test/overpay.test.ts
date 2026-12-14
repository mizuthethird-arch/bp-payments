import { randomUUID } from 'node:crypto';
import { expectMatchesOpenApi, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ReadOrderTotal } from '../src/application/payments.service.js';
import { asStaff, openTestShift, startIdentity, testApp, VENUE_ID, type Identity } from './helpers.js';

let mysql: MysqlHandle;
let db: TestDatabase;
let identity: Identity;
let collector: string;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  identity = await startIdentity();
  collector = await identity.sign(['payments.collect']);
});

afterAll(async () => {
  await identity.close();
  await db.drop();
  await mysql.stop();
});

beforeEach(async () => {
  for (const table of ['payments', 'bill_splits', 'comps', 'order_locks', 'outbox', 'idempotency_keys'])
    await db.pool.query(`DELETE FROM ${table}`);
  await openTestShift(db.pool);
});

const orderOf =
  (total_cents: number, venue_id = VENUE_ID): ReadOrderTotal =>
  () =>
    Promise.resolve({ total_cents, venue_id, status: 'new', items: [] });

const pay = (readOrderTotal: ReadOrderTotal, orderId: string, body: object, key = randomUUID()) =>
  asStaff(testApp(identity, db.pool, readOrderTotal), 'post', `/api/v1/orders/${orderId}/payments`, collector)
    .set('Idempotency-Key', key)
    .send(body);

async function count(table: string): Promise<number> {
  const [rows] = await db.pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${table}`);
  return Number(rows[0]?.['n']);
}

async function recordsNothing(): Promise<void> {
  expect(await count('payments')).toBe(0);
  expect(await count('outbox')).toBe(0);
  expect(await count('idempotency_keys')).toBe(0);
}

describe('overpay check', () => {
  it('refuses a card payment above the order total', async () => {
    const res = await pay(orderOf(1000), randomUUID(), { method: 'card_terminal', amount_cents: 1001 });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({
      error: { code: 'validation_error', message: 'The payment is above what is left to pay' },
    });
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdPayments');
    await recordsNothing();
  });

  it('refuses a cash payment above the order total, whatever is tendered', async () => {
    const res = await pay(orderOf(1000), randomUUID(), { method: 'cash', amount_cents: 1001, tendered_cents: 2000 });
    expect(res.status).toBe(422);
    await recordsNothing();
  });

  it('refuses a payment on a cancelled order', async () => {
    const cancelled: ReadOrderTotal = () =>
      Promise.resolve({ total_cents: 1000, venue_id: VENUE_ID, status: 'cancelled', items: [] });
    const res = await pay(cancelled, randomUUID(), { method: 'cash', amount_cents: 500 });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: { code: 'order_cancelled', message: 'The order is cancelled, nothing can be charged' },
    });
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdPayments');
    await recordsNothing();
  });

  it('accepts a payment of exactly the order total', async () => {
    const res = await pay(orderOf(1000), randomUUID(), { method: 'card_terminal', amount_cents: 1000 });
    expect(res.status).toBe(201);
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdPayments');
  });

  it('accepts cash tendered above the total when the amount is the total', async () => {
    const res = await pay(orderOf(1000), randomUUID(), { method: 'cash', amount_cents: 1000, tendered_cents: 2000 });
    expect(res.status).toBe(201);
    expect(res.body.change_cents).toBe(1000);
  });

  it('refuses a second payment that takes the sum above the total', async () => {
    const orderId = randomUUID();
    expect((await pay(orderOf(1000), orderId, { method: 'cash', amount_cents: 600 })).status).toBe(201);
    const res = await pay(orderOf(1000), orderId, { method: 'cash', amount_cents: 401 });
    expect(res.status).toBe(422);
    expect(await count('payments')).toBe(1);
    expect(await count('outbox')).toBe(2);
  });

  it('accepts a partial payment and then the exact remainder', async () => {
    const orderId = randomUUID();
    expect((await pay(orderOf(1000), orderId, { method: 'cash', amount_cents: 600 })).status).toBe(201);
    expect((await pay(orderOf(1000), orderId, { method: 'card_terminal', amount_cents: 400 })).status).toBe(201);
    expect(await count('payments')).toBe(2);
  });

  it('does not count the payments of another order', async () => {
    await pay(orderOf(1000), randomUUID(), { method: 'cash', amount_cents: 1000 });
    const res = await pay(orderOf(1000), randomUUID(), { method: 'cash', amount_cents: 1000 });
    expect(res.status).toBe(201);
  });

  it('answers 404 for an unknown order and records nothing', async () => {
    const res = await pay(() => Promise.resolve(null), randomUUID(), { method: 'cash', amount_cents: 500 });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdPayments');
    await recordsNothing();
  });

  it('answers 404 for an order of another venue and records nothing', async () => {
    const res = await pay(orderOf(1000, randomUUID()), randomUUID(), { method: 'cash', amount_cents: 500 });
    expect(res.status).toBe(404);
    await recordsNothing();
  });

  it('answers 503 and records nothing when the total cannot be read', async () => {
    const down: ReadOrderTotal = () => Promise.reject(new Error('connect ECONNREFUSED 10.0.0.1:3000'));
    const res = await pay(down, randomUUID(), { method: 'cash', amount_cents: 500 });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      error: { code: 'order_total_unavailable', message: 'The order total could not be checked, try again' },
    });
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdPayments');
    await recordsNothing();
  });

  it('lets the same key succeed after a 503', async () => {
    const key = randomUUID();
    const orderId = randomUUID();
    const down: ReadOrderTotal = () => Promise.reject(new Error('down'));
    expect((await pay(down, orderId, { method: 'cash', amount_cents: 500 }, key)).status).toBe(503);
    expect((await pay(orderOf(1000), orderId, { method: 'cash', amount_cents: 500 }, key)).status).toBe(201);
  });

  it('answers a replay of an accepted payment from the stored answer, without asking ordering', async () => {
    const orderId = randomUUID();
    const key = randomUUID();
    const first = await pay(orderOf(1000), orderId, { method: 'cash', amount_cents: 1000 }, key);
    const down: ReadOrderTotal = () => Promise.reject(new Error('down'));
    const again = await pay(down, orderId, { method: 'cash', amount_cents: 1000 }, key);
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(first.body.id);
    expect(await count('payments')).toBe(1);
  });

  it('does not ask ordering about a body that is invalid', async () => {
    let asked = false;
    const spy: ReadOrderTotal = () => {
      asked = true;
      return Promise.resolve(null);
    };
    const res = await pay(spy, randomUUID(), { method: 'cash', amount_cents: 0 });
    expect(res.status).toBe(400);
    expect(asked).toBe(false);
  });
});
