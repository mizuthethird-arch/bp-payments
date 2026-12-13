import { randomUUID } from 'node:crypto';
import { expectMatchesOpenApi, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  asStaff,
  ORDER_ID,
  openTestShift,
  startIdentity,
  STAFF_ID,
  testApp,
  VENUE_ID,
  type Identity,
} from './helpers.js';

let mysql: MysqlHandle;
let db: TestDatabase;
let identity: Identity;
let owner: string;
let collector: string;

const now = () => Math.floor(Date.now() / 1000);

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  identity = await startIdentity();
  owner = await identity.sign(['payments.collect', 'payments.refund']);
  collector = await identity.sign(['payments.collect']);
});

afterAll(async () => {
  await identity.close();
  await db.drop();
  await mysql.stop();
});

beforeEach(async () => {
  for (const table of ['refunds', 'payments', 'bill_splits', 'comps', 'order_locks', 'outbox', 'idempotency_keys']) {
    await db.pool.query(`DELETE FROM ${table}`);
  }
  await openTestShift(db.pool);
});

const app = () => testApp(identity, db.pool);

async function pay(amount: number, method: 'cash' | 'card_terminal' = 'cash', orderId = ORDER_ID): Promise<string> {
  const res = await asStaff(app(), 'post', `/api/v1/orders/${orderId}/payments`, collector)
    .set('Idempotency-Key', randomUUID())
    .send({ method, amount_cents: amount });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

const refund = (paymentId: string, body: object, token = owner, key = randomUUID()) =>
  asStaff(app(), 'post', `/api/v1/payments/${paymentId}/refunds`, token).set('Idempotency-Key', key).send(body);

const payments = (orderId = ORDER_ID) => asStaff(app(), 'get', `/api/v1/orders/${orderId}/payments`, collector);

async function events(type: string): Promise<Record<string, unknown>[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>(
    'SELECT payload FROM outbox WHERE type = ? ORDER BY occurred_at',
    [type],
  );
  return rows.map((row) => (typeof row['payload'] === 'string' ? JSON.parse(row['payload']) : row['payload']));
}

async function refundedTotal(paymentId: string): Promise<number> {
  const [rows] = await db.pool.query<RowDataPacket[]>(
    'SELECT COALESCE(SUM(amount_cents), 0) AS total FROM refunds WHERE payment_id = ?',
    [paymentId],
  );
  return Number(rows[0]?.['total']);
}

describe('POST /api/v1/payments/:id/refunds', () => {
  it('refunds part of a cash payment and announces payment.refunded', async () => {
    const paymentId = await pay(2000);
    const res = await refund(paymentId, { amount_cents: 500, reason: 'Plato frío' });
    expect(res.status).toBe(201);
    expectMatchesOpenApi(res, 'payments', 'postPaymentsByIdRefunds');
    expect(res.body).toMatchObject({
      payment_id: paymentId,
      order_id: ORDER_ID,
      method: 'cash',
      amount_cents: 500,
      reason: 'Plato frío',
      refunded_by: STAFF_ID,
      refunded_by_name: 'Uxía Test',
    });
    const [event] = await events('payment.refunded');
    expect(event).toMatchObject({
      producer: 'payments',
      venue_id: VENUE_ID,
      data: { refund_id: res.body.id, payment_id: paymentId, order_id: ORDER_ID, method: 'cash', amount_cents: 500 },
    });
    const entry = (await events('audit.entry')).at(-1);
    expect(entry).toMatchObject({ data: { action: 'payments.refunded', entity: 'refund', entity_id: res.body.id } });
  });

  it('refunds a card-terminal payment in full', async () => {
    const paymentId = await pay(1500, 'card_terminal');
    const res = await refund(paymentId, { amount_cents: 1500, reason: 'Pedido cancelado' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ method: 'card_terminal', amount_cents: 1500 });
  });

  it('adds several partial refunds up to the paid amount and refuses the next cent', async () => {
    const paymentId = await pay(1000);
    expect((await refund(paymentId, { amount_cents: 400, reason: 'Primera parte' })).status).toBe(201);
    expect((await refund(paymentId, { amount_cents: 600, reason: 'Segunda parte' })).status).toBe(201);
    const over = await refund(paymentId, { amount_cents: 1, reason: 'Un céntimo más' });
    expect(over.status).toBe(422);
    expect(over.body.error).toMatchObject({ code: 'validation_error' });
    expectMatchesOpenApi(over, 'payments', 'postPaymentsByIdRefunds');
    expect(await refundedTotal(paymentId)).toBe(1000);
  });

  it('refuses a refund above what was paid and records nothing', async () => {
    const paymentId = await pay(1000);
    const res = await refund(paymentId, { amount_cents: 1001, reason: 'Demasiado' });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toBe('The refund is above what is left to refund of the payment');
    expect(await refundedTotal(paymentId)).toBe(0);
    expect(await events('payment.refunded')).toHaveLength(0);
  });

  it('never refunds more than was paid when requests arrive at the same time', async () => {
    const paymentId = await pay(2000);
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        refund(paymentId, { amount_cents: 600, reason: `Petición ${String(index)}` }),
      ),
    );
    const statuses = results.map((res) => res.status).sort();
    expect(statuses.filter((status) => status === 201)).toHaveLength(3);
    expect(statuses.filter((status) => status === 422)).toHaveLength(5);
    expect(await refundedTotal(paymentId)).toBe(1800);
    expect(await events('payment.refunded')).toHaveLength(3);
  });

  it('lets only one of two parallel refunds of the whole payment through', async () => {
    const paymentId = await pay(1000);
    const [first, second] = await Promise.all([
      refund(paymentId, { amount_cents: 1000, reason: 'Primera' }),
      refund(paymentId, { amount_cents: 1000, reason: 'Segunda' }),
    ]);
    expect([first.status, second.status].sort()).toEqual([201, 422]);
    expect(await refundedTotal(paymentId)).toBe(1000);
  });

  it('answers the same refund again for the same Idempotency-Key and body', async () => {
    const paymentId = await pay(1000);
    const key = randomUUID();
    const first = await refund(paymentId, { amount_cents: 300, reason: 'Una vez' }, owner, key);
    const again = await refund(paymentId, { amount_cents: 300, reason: 'Una vez' }, owner, key);
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    expect(await refundedTotal(paymentId)).toBe(300);
  });

  it('answers 422 idempotency_key_reused for the same key with another body', async () => {
    const paymentId = await pay(1000);
    const key = randomUUID();
    await refund(paymentId, { amount_cents: 300, reason: 'Una vez' }, owner, key);
    const res = await refund(paymentId, { amount_cents: 200, reason: 'Una vez' }, owner, key);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('idempotency_key_reused');
  });

  it('answers 400 without an Idempotency-Key', async () => {
    const paymentId = await pay(1000);
    const res = await asStaff(app(), 'post', `/api/v1/payments/${paymentId}/refunds`, owner).send({
      amount_cents: 100,
      reason: 'Sin clave',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('bad_request');
  });

  it.each([
    ['zero cents', { amount_cents: 0, reason: 'Cero' }],
    ['negative cents', { amount_cents: -5, reason: 'Negativo' }],
    ['fractional cents', { amount_cents: 10.5, reason: 'Decimal' }],
    ['cents as text', { amount_cents: '100', reason: 'Texto' }],
    ['no reason', { amount_cents: 100 }],
    ['a reason that is too short', { amount_cents: 100, reason: 'ab' }],
    ['a blank reason', { amount_cents: 100, reason: '     ' }],
    ['a reason that is too long', { amount_cents: 100, reason: 'x'.repeat(201) }],
    ['an unknown field', { amount_cents: 100, reason: 'Campo extra', method: 'cash' }],
  ])('refuses %s with 400 and records nothing', async (_name, body) => {
    const paymentId = await pay(1000);
    const res = await refund(paymentId, body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
    expect(await refundedTotal(paymentId)).toBe(0);
  });

  it('trims the reason', async () => {
    const paymentId = await pay(1000);
    const res = await refund(paymentId, { amount_cents: 100, reason: '  Con espacios  ' });
    expect(res.body.reason).toBe('Con espacios');
  });

  it('answers 404 for an unknown payment and for an id that is not a UUID', async () => {
    expect((await refund(randomUUID(), { amount_cents: 100, reason: 'No existe' })).status).toBe(404);
    const res = await refund('not-a-uuid', { amount_cents: 100, reason: 'No es UUID' });
    expect(res.status).toBe(404);
    expectMatchesOpenApi(res, 'payments', 'postPaymentsByIdRefunds');
  });

  it('answers 404 for a payment of another venue', async () => {
    const paymentId = randomUUID();
    await db.pool.query(
      `INSERT INTO payments (id, venue_id, order_id, method, amount_cents, taken_by, taken_by_name)
       VALUES (?, ?, ?, 'cash', 1000, ?, 'Otra persona')`,
      [paymentId, randomUUID(), ORDER_ID, STAFF_ID],
    );
    const res = await refund(paymentId, { amount_cents: 100, reason: 'Otro local' });
    expect(res.status).toBe(404);
    expect(await refundedTotal(paymentId)).toBe(0);
  });

  it('refuses staff without payments.refund, the floor included', async () => {
    const paymentId = await pay(1000);
    const res = await refund(paymentId, { amount_cents: 100, reason: 'Sin permiso' }, collector);
    expect(res.status).toBe(403);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(await refundedTotal(paymentId)).toBe(0);
  });

  it('refuses a request without a session', async () => {
    const paymentId = await pay(1000);
    const res = await request(app())
      .post(`/api/v1/payments/${paymentId}/refunds`)
      .set('Idempotency-Key', randomUUID())
      .send({ amount_cents: 100, reason: 'Sin sesión' });
    expect(res.status).toBe(401);
  });

  it('refuses a request without the CSRF token', async () => {
    const paymentId = await pay(1000);
    const res = await request(app())
      .post(`/api/v1/payments/${paymentId}/refunds`)
      .set('Origin', 'https://bp.localhost')
      .set('Cookie', `__Host-bp_s_at=${owner}`)
      .set('Idempotency-Key', randomUUID())
      .send({ amount_cents: 100, reason: 'Sin CSRF' });
    expect(res.status).toBe(403);
    expect(await refundedTotal(paymentId)).toBe(0);
  });

  describe('sessions signed in with a PIN', () => {
    const pin = (issuedAt: number | undefined) =>
      identity.sign(['payments.collect', 'payments.refund'], {
        stf: STAFF_ID,
        name: 'Uxía Test',
        amr: 'pin',
        ...(issuedAt === undefined ? {} : { iat: issuedAt }),
      });

    it('refunds within 5 minutes of the sign-in', async () => {
      const paymentId = await pay(1000);
      const res = await refund(paymentId, { amount_cents: 100, reason: 'PIN reciente' }, await pin(now() - 60));
      expect(res.status).toBe(201);
    });

    it('asks to sign in again once the PIN session is older than 5 minutes', async () => {
      const paymentId = await pay(1000);
      const res = await refund(paymentId, { amount_cents: 100, reason: 'PIN antiguo' }, await pin(now() - 301));
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('reauth_required');
      expectMatchesOpenApi(res, 'payments', 'postPaymentsByIdRefunds');
      expect(await refundedTotal(paymentId)).toBe(0);
    });

    it('asks to sign in again when the token carries no issue time', async () => {
      const paymentId = await pay(1000);
      const res = await refund(paymentId, { amount_cents: 100, reason: 'PIN sin hora' }, await pin(undefined));
      expect(res.body.error.code).toBe('reauth_required');
    });

    it('does not ask a password session to sign in again, however old', async () => {
      const paymentId = await pay(1000);
      const token = await identity.sign(['payments.refund'], {
        stf: STAFF_ID,
        name: 'Uxía Test',
        amr: 'password',
        iat: now() - 3600,
      });
      expect((await refund(paymentId, { amount_cents: 100, reason: 'Contraseña' }, token)).status).toBe(201);
    });
  });
});

describe('refunds in the payments of an order', () => {
  it('shows refunded_cents on each payment and on the order, without reopening the order', async () => {
    const first = await pay(1000);
    await pay(500, 'card_terminal');
    await refund(first, { amount_cents: 250, reason: 'Parte' });
    await refund(first, { amount_cents: 100, reason: 'Otra parte' });
    const res = await payments();
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'payments', 'getOrdersByIdPayments');
    expect(res.body).toMatchObject({ paid_cents: 1500, refunded_cents: 350 });
    expect(res.body.items.map((item: { refunded_cents: number }) => item.refunded_cents)).toEqual([350, 0]);
  });

  it('shows zero refunded for an order with no refunds', async () => {
    await pay(500);
    expect((await payments()).body).toMatchObject({ paid_cents: 500, refunded_cents: 0 });
  });
});
