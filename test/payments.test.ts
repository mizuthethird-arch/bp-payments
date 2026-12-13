import { randomUUID } from 'node:crypto';
import { expectMatchesOpenApi, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  asStaff,
  ORIGIN,
  STAFF_ID,
  openTestShift,
  startIdentity,
  testApp,
  VENUE_ID,
  type Identity,
} from './helpers.js';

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

async function outbox(type: string): Promise<Record<string, unknown>[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>(
    'SELECT payload FROM outbox WHERE type = ? ORDER BY occurred_at',
    [type],
  );
  return rows.map((row) => (typeof row['payload'] === 'string' ? JSON.parse(row['payload']) : row['payload']));
}

const pay = (orderId: string, body: object, key = randomUUID(), token = collector) =>
  asStaff(testApp(identity, db.pool), 'post', `/api/v1/orders/${orderId}/payments`, token)
    .set('Idempotency-Key', key)
    .send(body);

describe('POST /api/v1/orders/:id/payments', () => {
  it('records a cash payment with its change and announces payment.succeeded', async () => {
    const orderId = randomUUID();
    const res = await pay(orderId, { method: 'cash', amount_cents: 1250, tendered_cents: 2000 });
    expect(res.status).toBe(201);
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdPayments');
    expect(res.body).toMatchObject({
      order_id: orderId,
      method: 'cash',
      amount_cents: 1250,
      tendered_cents: 2000,
      change_cents: 750,
      status: 'succeeded',
      taken_by: STAFF_ID,
      taken_by_name: 'Uxía Test',
    });
    const [event] = await outbox('payment.succeeded');
    expect(event).toMatchObject({
      type: 'payment.succeeded',
      producer: 'payments',
      venue_id: VENUE_ID,
      data: { payment_id: res.body.id, order_id: orderId, method: 'cash', amount_cents: 1250 },
    });
    const [entry] = await outbox('audit.entry');
    expect(entry).toMatchObject({ data: { action: 'payments.recorded', entity_id: res.body.id } });
  });

  it('refuses a payment with 409 no_open_shift when no shift is open and records nothing', async () => {
    await db.pool.query('DELETE FROM shifts');
    const res = await pay(randomUUID(), { method: 'cash', amount_cents: 500 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('no_open_shift');
    expect(await outbox('payment.succeeded')).toHaveLength(0);
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT id FROM payments');
    expect(rows).toHaveLength(0);
  });

  it('refuses a payment once the open shift is closed', async () => {
    await db.pool.query('UPDATE shifts SET closed_at = CURRENT_TIMESTAMP(3)');
    const res = await pay(randomUUID(), { method: 'card_terminal', amount_cents: 500 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('no_open_shift');
  });

  it('ignores the open shift of another venue', async () => {
    await db.pool.query('UPDATE shifts SET venue_id = UUID()');
    const res = await pay(randomUUID(), { method: 'cash', amount_cents: 500 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('no_open_shift');
  });

  it('records a card-terminal payment for the exact amount', async () => {
    const res = await pay(randomUUID(), { method: 'card_terminal', amount_cents: 1800 });
    expect(res.status).toBe(201);
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdPayments');
    expect(res.body).toMatchObject({ method: 'card_terminal', tendered_cents: null, change_cents: 0 });
  });

  it('records a payment once when the same key is sent twice', async () => {
    const orderId = randomUUID();
    const key = randomUUID();
    const first = await pay(orderId, { method: 'cash', amount_cents: 500 }, key);
    const again = await pay(orderId, { method: 'cash', amount_cents: 500 }, key);
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(first.body.id);
    expect(await outbox('payment.succeeded')).toHaveLength(1);
  });

  it('refuses the same key with another body', async () => {
    const orderId = randomUUID();
    const key = randomUUID();
    await pay(orderId, { method: 'cash', amount_cents: 500 }, key);
    const res = await pay(orderId, { method: 'cash', amount_cents: 600 }, key);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('idempotency_key_reused');
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdPayments');
  });

  it('refuses a request without an Idempotency-Key', async () => {
    const res = await asStaff(
      testApp(identity, db.pool),
      'post',
      `/api/v1/orders/${randomUUID()}/payments`,
      collector,
    ).send({ method: 'cash', amount_cents: 500 });
    expect(res.status).toBe(400);
  });

  it.each([
    ['a zero amount', { method: 'cash', amount_cents: 0 }],
    ['a negative amount', { method: 'cash', amount_cents: -100 }],
    ['decimals', { method: 'cash', amount_cents: 12.5 }],
    ['an amount over 10,000 euros', { method: 'card_terminal', amount_cents: 1_000_001 }],
    ['an amount as text', { method: 'cash', amount_cents: '500' }],
    ['an unknown method', { method: 'bizum', amount_cents: 500 }],
    ['an unknown field', { method: 'cash', amount_cents: 500, discount: 100 }],
    ['cash below the amount', { method: 'cash', amount_cents: 500, tendered_cents: 400 }],
    ['a tendered amount on the card terminal', { method: 'card_terminal', amount_cents: 500, tendered_cents: 500 }],
  ])('refuses %s and records nothing', async (_name, body) => {
    const res = await pay(randomUUID(), body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdPayments');
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM payments');
    expect(Number(rows[0]?.['n'])).toBe(0);
    expect(await outbox('payment.succeeded')).toHaveLength(0);
  });

  it('answers 404 for an order id that is not a UUID', async () => {
    const res = await pay("1' OR '1'='1", { method: 'cash', amount_cents: 500 });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
  });

  it('refuses a staff member without payments.collect', async () => {
    const cook = await identity.sign(['console.status']);
    const res = await pay(randomUUID(), { method: 'cash', amount_cents: 500 }, randomUUID(), cook);
    expect(res.status).toBe(403);
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdPayments');
  });

  it('refuses a request without a session', async () => {
    const res = await request(testApp(identity, db.pool))
      .post(`/api/v1/orders/${randomUUID()}/payments`)
      .set('Origin', ORIGIN)
      .set('Idempotency-Key', randomUUID())
      .send({ method: 'cash', amount_cents: 500 });
    expect(res.status).toBe(401);
  });

  it('refuses a write without the CSRF header', async () => {
    const res = await request(testApp(identity, db.pool))
      .post(`/api/v1/orders/${randomUUID()}/payments`)
      .set('Origin', ORIGIN)
      .set('Idempotency-Key', randomUUID())
      .set('Cookie', `__Host-bp_s_at=${collector}; __Host-bp_csrf=x`)
      .send({ method: 'cash', amount_cents: 500 });
    expect(res.status).toBe(403);
  });

  it('refuses a write without an Origin header', async () => {
    const res = await request(testApp(identity, db.pool))
      .post(`/api/v1/orders/${randomUUID()}/payments`)
      .set('X-CSRF-Token', 'x')
      .set('Idempotency-Key', randomUUID())
      .set('Cookie', `__Host-bp_s_at=${collector}; __Host-bp_csrf=x`)
      .send({ method: 'cash', amount_cents: 500 });
    expect(res.status).toBe(403);
  });

  it('uses the user id and an empty name when the token has no staff id or name', async () => {
    const bare = await identity.sign(['payments.collect'], {});
    const res = await pay(randomUUID(), { method: 'cash', amount_cents: 500 }, randomUUID(), bare);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ taken_by: 'user-1', taken_by_name: '' });
  });
});

describe('GET /api/v1/orders/:id/payments', () => {
  it('lists the payments of one order, oldest first, with the paid total', async () => {
    const orderId = randomUUID();
    await pay(orderId, { method: 'cash', amount_cents: 700 });
    await pay(orderId, { method: 'card_terminal', amount_cents: 1100 });
    await pay(randomUUID(), { method: 'cash', amount_cents: 999 });
    const res = await asStaff(testApp(identity, db.pool), 'get', `/api/v1/orders/${orderId}/payments`, collector);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.paid_cents).toBe(1800);
    expectMatchesOpenApi(res, 'payments', 'getOrdersByIdPayments');
    expect(res.body.items.map((p: { method: string }) => p.method)).toEqual(['cash', 'card_terminal']);
  });

  it('gives an empty list for an order without payments', async () => {
    const orderId = randomUUID();
    const res = await asStaff(testApp(identity, db.pool), 'get', `/api/v1/orders/${orderId}/payments`, collector);
    expect(res.body).toEqual({ order_id: orderId, paid_cents: 0, refunded_cents: 0, items: [] });
  });

  it('never shows the payments of another venue', async () => {
    const orderId = randomUUID();
    await pay(orderId, { method: 'cash', amount_cents: 700 });
    const other = await identity.sign(['payments.collect'], { venue_id: randomUUID(), stf: STAFF_ID, name: 'X' });
    const res = await asStaff(testApp(identity, db.pool), 'get', `/api/v1/orders/${orderId}/payments`, other);
    expect(res.body.items).toEqual([]);
  });

  it('answers 404 for an order id that is not a UUID', async () => {
    const res = await asStaff(testApp(identity, db.pool), 'get', '/api/v1/orders/abc/payments', collector);
    expect(res.status).toBe(404);
    expectMatchesOpenApi(res, 'payments', 'getOrdersByIdPayments');
  });

  it('answers /readyz when MySQL and RabbitMQ answer', async () => {
    expect((await request(testApp(identity, db.pool)).get('/readyz')).status).toBe(200);
  });
});
