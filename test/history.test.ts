import { randomUUID } from 'node:crypto';
import { expectMatchesOpenApi, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { asStaff, STAFF_ID, startIdentity, testApp, VENUE_ID, type Identity } from './helpers.js';

let mysql: MysqlHandle;
let db: TestDatabase;
let identity: Identity;
let service: string;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  identity = await startIdentity();
  service = await identity.signService('payments.history');
});

afterAll(async () => {
  await identity.close();
  await db.drop();
  await mysql.stop();
});

beforeEach(async () => {
  for (const table of ['refunds', 'payments']) await db.pool.query(`DELETE FROM ${table}`);
});

const ID_A = '00000000-0000-4000-8000-00000000000a';
const ID_B = '00000000-0000-4000-8000-00000000000b';
const ID_C = '00000000-0000-4000-8000-00000000000c';
const ORDER = '33333333-3333-4333-8333-333333333333';

async function insertPayment(id: string, createdAt: string, venueId = VENUE_ID, amount = 1000, method = 'cash') {
  await db.pool.query(
    `INSERT INTO payments (id, venue_id, order_id, method, amount_cents, change_cents, taken_by, taken_by_name, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, 'Uxía Test', ?)`,
    [id, venueId, ORDER, method, amount, STAFF_ID, new Date(createdAt)],
  );
}

async function insertRefund(paymentId: string, amount: number, createdAt: string) {
  const id = randomUUID();
  await db.pool.query(
    `INSERT INTO refunds (id, venue_id, payment_id, order_id, method, amount_cents, reason, refunded_by, refunded_by_name, created_at)
     VALUES (?, ?, ?, ?, 'cash', ?, 'Plato frío', ?, 'Uxía Test', ?)`,
    [id, VENUE_ID, paymentId, ORDER, amount, STAFF_ID, new Date(createdAt)],
  );
  return id;
}

const history = (query = '', token: string | null = service) => {
  const req = request(testApp(identity, db.pool)).get(`/internal/payments/history${query}`);
  return token === null ? req : req.set('Authorization', `Bearer ${token}`);
};

describe('GET /internal/payments/history', () => {
  it('answers every payment ordered by id with its refunds, as the contract says', async () => {
    await insertPayment(ID_B, '2026-12-10T12:00:00Z', VENUE_ID, 2000, 'card_terminal');
    await insertPayment(ID_A, '2026-12-10T10:00:00Z');
    const refundId = await insertRefund(ID_A, 300, '2026-12-11T11:00:00Z');

    const res = await history();

    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'payments', 'getInternalPaymentsHistory');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      payments: [
        {
          payment_id: ID_A,
          venue_id: VENUE_ID,
          order_id: ORDER,
          method: 'cash',
          amount_cents: 1000,
          change_cents: 0,
          business_date: '2026-12-10',
          created_at: '2026-12-10T10:00:00.000Z',
          refunds: [
            {
              refund_id: refundId,
              amount_cents: 300,
              business_date: '2026-12-11',
              created_at: '2026-12-11T11:00:00.000Z',
            },
          ],
        },
        {
          payment_id: ID_B,
          venue_id: VENUE_ID,
          order_id: ORDER,
          method: 'card_terminal',
          amount_cents: 2000,
          change_cents: 0,
          business_date: '2026-12-10',
          created_at: '2026-12-10T12:00:00.000Z',
          refunds: [],
        },
      ],
      next_cursor: null,
    });
  });

  it('answers an empty page when nothing was paid', async () => {
    const res = await history();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ payments: [], next_cursor: null });
  });

  it('gives the payment before 02:00 Madrid to the previous business day, for the payment and for its refunds', async () => {
    await insertPayment(ID_A, '2026-12-10T00:30:00Z');
    await insertRefund(ID_A, 100, '2026-12-10T01:30:00Z');

    const [payment] = (await history()).body.payments;

    expect(payment.business_date).toBe('2026-12-09');
    expect(payment.refunds[0].business_date).toBe('2026-12-10');
  });

  it('lists the refunds of a payment oldest first', async () => {
    await insertPayment(ID_A, '2026-12-10T10:00:00Z');
    const late = await insertRefund(ID_A, 100, '2026-12-10T15:00:00Z');
    const early = await insertRefund(ID_A, 200, '2026-12-10T14:00:00Z');

    const [payment] = (await history()).body.payments;

    expect(payment.refunds.map((refund: { refund_id: string }) => refund.refund_id)).toEqual([early, late]);
  });

  it('includes the payments of every venue', async () => {
    const other = '99999999-9999-4999-8999-999999999999';
    await insertPayment(ID_A, '2026-12-10T10:00:00Z', other);
    await insertPayment(ID_B, '2026-12-10T10:00:00Z');

    const res = await history();

    expect(res.body.payments.map((payment: { venue_id: string }) => payment.venue_id)).toEqual([other, VENUE_ID]);
  });

  it('pages with limit and after, and ends with a null cursor', async () => {
    await insertPayment(ID_A, '2026-12-10T10:00:00Z');
    await insertPayment(ID_B, '2026-12-10T10:00:00Z');
    await insertPayment(ID_C, '2026-12-10T10:00:00Z');

    const first = await history('?limit=2');
    expect(first.body.payments.map((payment: { payment_id: string }) => payment.payment_id)).toEqual([ID_A, ID_B]);
    expect(first.body.next_cursor).toBe(ID_B);

    const second = await history(`?limit=2&after=${String(first.body.next_cursor)}`);
    expect(second.body.payments.map((payment: { payment_id: string }) => payment.payment_id)).toEqual([ID_C]);
    expect(second.body.next_cursor).toBeNull();
  });

  it('ends with a null cursor when the last page is exactly full', async () => {
    await insertPayment(ID_A, '2026-12-10T10:00:00Z');
    await insertPayment(ID_B, '2026-12-10T10:00:00Z');

    const res = await history('?limit=2');

    expect(res.body.payments).toHaveLength(2);
    expect(res.body.next_cursor).toBeNull();
  });

  it.each(['?limit=0', '?limit=501', '?limit=abc', '?limit=1.5', `?after=${'x'.repeat(65)}`])(
    'refuses the query %s with validation_error',
    async (query) => {
      const res = await history(query);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('validation_error');
    },
  );

  it('treats a SQL fragment in after as a plain cursor', async () => {
    await insertPayment(ID_A, '2026-12-10T10:00:00Z');
    const res = await history(`?after=${encodeURIComponent("1' OR '1'='1")}`);
    expect(res.status).toBe(200);
    expect(res.body.payments).toEqual([]);
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS total FROM payments');
    expect(Number(rows[0]?.['total'])).toBe(1);
  });

  it('answers 401 without a token', async () => {
    const res = await history('', null);
    expect(res.status).toBe(401);
  });

  it('answers 401 for a token that is not signed by identity', async () => {
    const res = await history('', 'not-a-token');
    expect(res.status).toBe(401);
  });

  it('answers 403 for a service token without payments.history', async () => {
    const res = await history('', await identity.signService('orders.total'));
    expect(res.status).toBe(403);
  });

  it('answers 401 for a staff cookie, even with every payments permission', async () => {
    const staff = await identity.sign(['payments.collect', 'payments.comp', 'payments.refund', 'shifts.manage']);
    const res = await asStaff(testApp(identity, db.pool), 'get', '/internal/payments/history', staff);
    expect(res.status).toBe(401);
  });

  it('answers 401 for a staff token sent as a bearer', async () => {
    const staff = await identity.sign(['payments.collect']);
    const res = await history('', staff);
    expect(res.status).toBe(401);
  });
});
