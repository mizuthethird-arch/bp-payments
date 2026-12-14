import { randomUUID } from 'node:crypto';
import { expectMatchesOpenApi, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ReadOrderTotal } from '../src/application/payments.service.js';
import {
  asStaff,
  ORDER_ID,
  PAN,
  PULPO,
  openTestShift,
  startIdentity,
  tableOrder,
  testApp,
  VINO,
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
  for (const table of ['payments', 'bill_splits', 'comps', 'order_locks', 'outbox', 'idempotency_keys']) {
    await db.pool.query(`DELETE FROM ${table}`);
  }
  await openTestShift(db.pool);
});

const app = (read: ReadOrderTotal = tableOrder) => testApp(identity, db.pool, read);
const split = (body: object, key = randomUUID(), token = collector, read?: ReadOrderTotal, orderId = ORDER_ID) =>
  asStaff(app(read), 'post', `/api/v1/orders/${orderId}/split`, token).set('Idempotency-Key', key).send(body);
const pay = (body: object, token = collector) =>
  asStaff(app(), 'post', `/api/v1/orders/${ORDER_ID}/payments`, token).set('Idempotency-Key', randomUUID()).send(body);
const bill = () => asStaff(app(), 'get', `/api/v1/orders/${ORDER_ID}/bill`, collector);

async function count(table: string, where = '1 = 1'): Promise<number> {
  const [rows] = await db.pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`);
  return Number(rows[0]?.['n']);
}

const amounts = (parts: { amount_cents: number }[]) => parts.map((part) => part.amount_cents);

describe('POST /api/v1/orders/:id/split', () => {
  it('splits equally and gives the first part the cents left over', async () => {
    const res = await split({ mode: 'equal', people: 4 });
    expect(res.status).toBe(201);
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdSplit');
    expect(res.body).toMatchObject({ order_id: ORDER_ID, mode: 'equal', total_cents: 2750, status: 'open' });
    expect(amounts(res.body.parts)).toEqual([689, 687, 687, 687]);
    expect(res.body.parts.map((part: { position: number }) => part.position)).toEqual([1, 2, 3, 4]);
    expect(res.body.parts[0]).toMatchObject({ label: null, lines: null, payment_id: null });
  });

  it('splits by amount when the parts add up to what is left', async () => {
    const res = await split({ mode: 'amount', amounts_cents: [2000, 750] });
    expect(res.status).toBe(201);
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdSplit');
    expect(amounts(res.body.parts)).toEqual([2000, 750]);
  });

  it('refuses amounts that do not add up', async () => {
    const res = await split({ mode: 'amount', amounts_cents: [2000, 749] });
    expect(res.status).toBe(422);
    expect(res.body.error).toEqual({
      code: 'validation_error',
      message: 'The parts must add up to what is left to pay',
    });
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdSplit');
    expect(await count('bill_splits')).toBe(0);
  });

  it('splits by items, one part per group', async () => {
    const res = await split({
      mode: 'items',
      groups: [
        {
          label: 'Cuenta A',
          lines: [
            { line_id: PULPO.id, qty: 1 },
            { line_id: VINO.id, qty: 1 },
          ],
        },
        {
          lines: [
            { line_id: VINO.id, qty: 1 },
            { line_id: PAN.id, qty: 1 },
          ],
        },
      ],
    });
    expect(res.status).toBe(201);
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdSplit');
    expect(amounts(res.body.parts)).toEqual([2250, 500]);
    expect(res.body.parts[0]).toMatchObject({ label: 'Cuenta A' });
    expect(res.body.parts[1]).toMatchObject({ label: null });
    expect(res.body.parts[1].lines).toEqual([
      { line_id: VINO.id, qty: 1 },
      { line_id: PAN.id, qty: 1 },
    ]);
  });

  it('refuses items that leave a line out', async () => {
    const res = await split({
      mode: 'items',
      groups: [{ lines: [{ line_id: PULPO.id, qty: 1 }] }, { lines: [{ line_id: PAN.id, qty: 1 }] }],
    });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toBe('Every line must be assigned once');
  });

  it('refuses items on an order that already has a payment', async () => {
    expect((await pay({ method: 'cash', amount_cents: 100 })).status).toBe(201);
    const res = await split({
      mode: 'items',
      groups: [
        {
          lines: [
            { line_id: PULPO.id, qty: 1 },
            { line_id: VINO.id, qty: 1 },
          ],
        },
        {
          lines: [
            { line_id: VINO.id, qty: 1 },
            { line_id: PAN.id, qty: 1 },
          ],
        },
      ],
    });
    expect(res.status).toBe(422);
  });

  it('splits only what is left after a payment', async () => {
    await pay({ method: 'cash', amount_cents: 750 });
    const res = await split({ mode: 'equal', people: 2 });
    expect(res.status).toBe(201);
    expect(res.body.total_cents).toBe(2000);
    expect(amounts(res.body.parts)).toEqual([1000, 1000]);
  });

  it('refuses a split when nothing is left to pay', async () => {
    await pay({ method: 'card_terminal', amount_cents: 2750 });
    const res = await split({ mode: 'equal', people: 2 });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toBe('There is nothing left to pay');
  });

  it('replaces the open split while none of its parts is paid', async () => {
    const first = await split({ mode: 'equal', people: 2 });
    const second = await split({ mode: 'equal', people: 3 });
    expect(second.status).toBe(201);
    expect(await count('bill_splits', "status = 'cancelled'")).toBe(1);
    expect(await count('bill_splits', "status = 'open'")).toBe(1);
    expect((await bill()).body.split.id).toBe(second.body.id);
    expect(first.body.id).not.toBe(second.body.id);
  });

  it('refuses a new split once a part is paid', async () => {
    const first = await split({ mode: 'equal', people: 2 });
    await pay({ method: 'cash', amount_cents: 1375, split_part_id: first.body.parts[0].id });
    const res = await split({ mode: 'equal', people: 3 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('split_in_progress');
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdSplit');
  });

  it('records one split when the same key is sent twice', async () => {
    const key = randomUUID();
    const first = await split({ mode: 'equal', people: 2 }, key);
    const again = await split({ mode: 'equal', people: 2 }, key);
    expect(again.body.id).toBe(first.body.id);
    expect(await count('bill_splits')).toBe(1);
  });

  it('writes an audit entry', async () => {
    await split({ mode: 'equal', people: 2 });
    expect(await count('outbox', "type = 'audit.entry'")).toBe(1);
  });

  it.each([
    ['one person', { mode: 'equal', people: 1 }],
    ['thirteen people', { mode: 'equal', people: 13 }],
    ['people with decimals', { mode: 'equal', people: 2.5 }],
    ['an unknown mode', { mode: 'random', people: 2 }],
    ['one amount only', { mode: 'amount', amounts_cents: [2750] }],
    ['a zero amount', { mode: 'amount', amounts_cents: [2750, 0] }],
    ['one group only', { mode: 'items', groups: [{ lines: [{ line_id: PULPO.id, qty: 1 }] }] }],
    [
      'a line id that is not a uuid',
      { mode: 'items', groups: [{ lines: [{ line_id: 'x', qty: 1 }] }, { lines: [{ line_id: 'y', qty: 1 }] }] },
    ],
    ['an unknown field', { mode: 'equal', people: 2, extra: true }],
    ['no body', {}],
  ])('refuses %s with 400 and records nothing', async (_name, body) => {
    const res = await split(body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdSplit');
    expect(await count('bill_splits')).toBe(0);
  });

  it('answers 404 for an unknown order and for an order id that is not a uuid', async () => {
    expect((await split({ mode: 'equal', people: 2 }, randomUUID(), collector, undefined, randomUUID())).status).toBe(
      404,
    );
    expect((await split({ mode: 'equal', people: 2 }, randomUUID(), collector, undefined, "1' OR '1'='1")).status).toBe(
      404,
    );
  });

  it('answers 404 for an order of another venue', async () => {
    const elsewhere: ReadOrderTotal = () =>
      Promise.resolve({ total_cents: 2750, venue_id: randomUUID(), status: 'new', items: [] });
    const res = await split({ mode: 'equal', people: 2 }, randomUUID(), collector, elsewhere);
    expect(res.status).toBe(404);
    expect(await count('bill_splits')).toBe(0);
  });

  it('answers 503 when ordering cannot be read and records nothing', async () => {
    const down: ReadOrderTotal = () => Promise.reject(new Error('down'));
    const res = await split({ mode: 'equal', people: 2 }, randomUUID(), collector, down);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('order_total_unavailable');
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdSplit');
    expect(await count('bill_splits')).toBe(0);
  });

  it('refuses a request without an Idempotency-Key, a CSRF pair, a session or payments.collect', async () => {
    const noKey = await asStaff(app(), 'post', `/api/v1/orders/${ORDER_ID}/split`, collector).send({
      mode: 'equal',
      people: 2,
    });
    expect(noKey.status).toBe(400);
    const noCsrf = await request(app())
      .post(`/api/v1/orders/${ORDER_ID}/split`)
      .set('Cookie', `__Host-bp_s_at=${collector}`)
      .set('Idempotency-Key', randomUUID())
      .send({ mode: 'equal', people: 2 });
    expect(noCsrf.status).toBe(403);
    const anonymous = await request(app()).post(`/api/v1/orders/${ORDER_ID}/split`).send({ mode: 'equal', people: 2 });
    expect(anonymous.status).toBe(401);
    const cook = await identity.sign(['console.status']);
    expect((await split({ mode: 'equal', people: 2 }, randomUUID(), cook)).status).toBe(403);
    expect(await count('bill_splits')).toBe(0);
  });
});

describe('paying the parts of a split', () => {
  it('pays a part with exactly its amount, links the payment and settles the split with the last part', async () => {
    const made = await split({ mode: 'equal', people: 2 });
    const [first, second] = made.body.parts;
    const one = await pay({ method: 'cash', amount_cents: 1375, tendered_cents: 2000, split_part_id: first.id });
    expect(one.status).toBe(201);
    expectMatchesOpenApi(one, 'payments', 'postOrdersByIdPayments');
    expect(one.body.split_part_id).toBe(first.id);
    const half = (await bill()).body;
    expect(half.split.parts[0].payment_id).toBe(one.body.id);
    expect(half).toMatchObject({ paid_cents: 1375, due_cents: 1375, split: { status: 'open' } });
    const two = await pay({ method: 'card_terminal', amount_cents: 1375, split_part_id: second.id });
    expect(two.status).toBe(201);
    const done = (await bill()).body;
    expect(done).toMatchObject({ paid_cents: 2750, due_cents: 0, split: null });
    expect(await count('bill_splits', "status = 'settled'")).toBe(1);
  });

  it('refuses a part paid with another amount', async () => {
    const made = await split({ mode: 'equal', people: 2 });
    const res = await pay({ method: 'cash', amount_cents: 1374, split_part_id: made.body.parts[0].id });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toBe('The payment must be the amount of the part');
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdPayments');
    expect(await count('payments')).toBe(0);
  });

  it('refuses a part that is already paid', async () => {
    const made = await split({ mode: 'equal', people: 2 });
    const part = made.body.parts[0];
    await pay({ method: 'cash', amount_cents: 1375, split_part_id: part.id });
    const res = await pay({ method: 'cash', amount_cents: 1375, split_part_id: part.id });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('part_paid');
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdPayments');
    expect(await count('payments')).toBe(1);
  });

  it('lets only one of two payments for the same part win', async () => {
    const made = await split({ mode: 'equal', people: 2 });
    const part = made.body.parts[0];
    const results = await Promise.all([
      pay({ method: 'cash', amount_cents: 1375, split_part_id: part.id }),
      pay({ method: 'card_terminal', amount_cents: 1375, split_part_id: part.id }),
    ]);
    expect(results.map((res) => res.status).sort()).toEqual([201, 409]);
    expect(await count('payments')).toBe(1);
  });

  it('refuses a free payment while a split is open', async () => {
    await split({ mode: 'equal', people: 2 });
    const res = await pay({ method: 'cash', amount_cents: 500 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('split_open');
    expect(await count('payments')).toBe(0);
  });

  it('refuses a part that does not exist, is from a cancelled split or has no split', async () => {
    expect((await pay({ method: 'cash', amount_cents: 500, split_part_id: randomUUID() })).status).toBe(404);
    const made = await split({ mode: 'equal', people: 2 });
    await asStaff(app(), 'delete', `/api/v1/orders/${ORDER_ID}/split`, collector);
    const stale = await pay({ method: 'cash', amount_cents: 1375, split_part_id: made.body.parts[0].id });
    expect(stale.status).toBe(404);
  });

  it('refuses a split_part_id that is not a uuid', async () => {
    const res = await pay({ method: 'cash', amount_cents: 500, split_part_id: 'abc' });
    expect(res.status).toBe(400);
  });

  it('never lets the parts add up to more than the order total', async () => {
    const made = await split({ mode: 'equal', people: 3 });
    for (const part of made.body.parts) {
      expect((await pay({ method: 'cash', amount_cents: part.amount_cents, split_part_id: part.id })).status).toBe(201);
    }
    const total = (await bill()).body;
    expect(total.paid_cents).toBe(2750);
    expect((await pay({ method: 'cash', amount_cents: 1 })).status).toBe(422);
  });
});

describe('DELETE /api/v1/orders/:id/split', () => {
  const cancel = (token = collector) => asStaff(app(), 'delete', `/api/v1/orders/${ORDER_ID}/split`, token);

  it('cancels the open split and lets the bill be paid freely again', async () => {
    await split({ mode: 'equal', people: 2 });
    const res = await cancel();
    expect(res.status).toBe(204);
    expect((await bill()).body.split).toBeNull();
    expect((await pay({ method: 'cash', amount_cents: 500 })).status).toBe(201);
    expect(await count('outbox', "type = 'audit.entry'")).toBeGreaterThanOrEqual(3);
  });

  it('answers 404 when there is no open split', async () => {
    const res = await cancel();
    expect(res.status).toBe(404);
    expectMatchesOpenApi(res, 'payments', 'deleteOrdersByIdSplit');
  });

  it('refuses to cancel once a part is paid', async () => {
    const made = await split({ mode: 'equal', people: 2 });
    await pay({ method: 'cash', amount_cents: 1375, split_part_id: made.body.parts[0].id });
    const res = await cancel();
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('split_in_progress');
    expectMatchesOpenApi(res, 'payments', 'deleteOrdersByIdSplit');
  });

  it('refuses a missing CSRF pair, a missing session and another permission', async () => {
    await split({ mode: 'equal', people: 2 });
    const noCsrf = await request(app())
      .delete(`/api/v1/orders/${ORDER_ID}/split`)
      .set('Cookie', `__Host-bp_s_at=${collector}`);
    expect(noCsrf.status).toBe(403);
    expect((await request(app()).delete(`/api/v1/orders/${ORDER_ID}/split`)).status).toBe(401);
    expect((await cancel(await identity.sign(['console.status']))).status).toBe(403);
    expect((await bill()).body.split).not.toBeNull();
  });

  it('answers 404 for an order id that is not a uuid', async () => {
    const res = await asStaff(app(), 'delete', '/api/v1/orders/not-a-uuid/split', collector);
    expect(res.status).toBe(404);
  });
});

describe('another venue', () => {
  it('cannot read or pay a split of this venue', async () => {
    const made = await split({ mode: 'equal', people: 2 });
    const otherVenue = randomUUID();
    await db.pool.query(
      `INSERT INTO shifts (id, venue_id, business_date, opened_by, opened_by_name, float_cents)
       VALUES (UUID(), ?, CURDATE(), UUID(), 'Otra', 0)`,
      [otherVenue],
    );
    const other = await identity.sign(['payments.collect'], {
      venue_id: otherVenue,
      stf: randomUUID(),
      name: 'Otra',
    });
    const res = await pay({ method: 'cash', amount_cents: 1375, split_part_id: made.body.parts[0].id }, other);
    expect(res.status).toBe(404);
  });
});
