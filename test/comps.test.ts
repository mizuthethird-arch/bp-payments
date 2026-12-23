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
  STAFF_ID,
  tableOrder,
  testApp,
  VENUE_ID,
  VINO,
  type Identity,
} from './helpers.js';

let mysql: MysqlHandle;
let db: TestDatabase;
let identity: Identity;
let owner: string;
let collector: string;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  identity = await startIdentity();
  owner = await identity.sign(['payments.collect', 'payments.comp']);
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
const comp = (body: object, token = owner, key = randomUUID(), read?: ReadOrderTotal, orderId = ORDER_ID) =>
  asStaff(app(read), 'post', `/api/v1/orders/${orderId}/comps`, token).set('Idempotency-Key', key).send(body);
const pay = (body: object) =>
  asStaff(app(), 'post', `/api/v1/orders/${ORDER_ID}/payments`, collector)
    .set('Idempotency-Key', randomUUID())
    .send(body);
const bill = () => asStaff(app(), 'get', `/api/v1/orders/${ORDER_ID}/bill`, collector);

async function events(type: string): Promise<Record<string, unknown>[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>(
    'SELECT payload FROM outbox WHERE type = ? ORDER BY occurred_at',
    [type],
  );
  return rows.map((row) => (typeof row['payload'] === 'string' ? JSON.parse(row['payload']) : row['payload']));
}

async function count(table: string): Promise<number> {
  const [rows] = await db.pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${table}`);
  return Number(rows[0]?.['n']);
}

describe('POST /api/v1/orders/:id/comps', () => {
  it('comps lines by their price and announces payment.comped', async () => {
    const res = await comp({ kind: 'lines', lines: [{ line_id: VINO.id, qty: 1 }], reason: 'regular_customer' });
    expect(res.status).toBe(201);
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdComps');
    expect(res.body).toMatchObject({
      order_id: ORDER_ID,
      kind: 'lines',
      amount_cents: 350,
      reason: 'regular_customer',
      lines: [{ line_id: VINO.id, qty: 1 }],
      given_by: STAFF_ID,
      given_by_name: 'Uxía Test',
    });
    const [event] = await events('payment.comped');
    expect(event).toMatchObject({
      producer: 'payments',
      data: {
        comp_id: res.body.id,
        order_id: ORDER_ID,
        kind: 'lines',
        amount_cents: 350,
        reason: 'regular_customer',
        settled: false,
      },
    });
    const [entry] = await events('audit.entry');
    expect(entry).toMatchObject({ data: { action: 'payments.comped', entity_id: res.body.id } });
  });

  it('comps a percent of what is left, rounded down', async () => {
    const res = await comp({ kind: 'percent', percent: 15, reason: 'long_wait' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ kind: 'percent', amount_cents: 412, lines: null });
  });

  it('comps an amount', async () => {
    const res = await comp({ kind: 'amount', amount_cents: 500, reason: 'bar_error' });
    expect(res.status).toBe(201);
    expect(res.body.amount_cents).toBe(500);
  });

  it('settles the order when the comp takes everything off', async () => {
    const res = await comp({ kind: 'percent', percent: 100, reason: 'staff' });
    expect(res.status).toBe(201);
    expect(res.body.amount_cents).toBe(2750);
    const [event] = await events('payment.comped');
    expect(event).toMatchObject({ data: { settled: true } });
    expect((await bill()).body).toMatchObject({ comped_cents: 2750, due_cents: 0 });
  });

  it('works on what is left after a payment, never above it', async () => {
    await pay({ method: 'cash', amount_cents: 2000 });
    expect((await comp({ kind: 'amount', amount_cents: 751, reason: 'staff' })).status).toBe(422);
    const ok = await comp({ kind: 'percent', percent: 50, reason: 'staff' });
    expect(ok.body.amount_cents).toBe(375);
  });

  it('does not comp the same units twice', async () => {
    const first = await comp({ kind: 'lines', lines: [{ line_id: VINO.id, qty: 2 }], reason: 'staff' });
    expect(first.status).toBe(201);
    const again = await comp({ kind: 'lines', lines: [{ line_id: VINO.id, qty: 1 }], reason: 'staff' });
    expect(again.status).toBe(422);
    expect(again.body.error.message).toBe('A line has fewer units left than asked');
    expectMatchesOpenApi(again, 'payments', 'postOrdersByIdComps');
  });

  it.each([
    ['a line that is not in the order', { kind: 'lines', lines: [{ line_id: randomUUID(), qty: 1 }], reason: 'staff' }],
    ['an amount above what is left', { kind: 'amount', amount_cents: 2751, reason: 'staff' }],
    ['a percent that comes to nothing', { kind: 'percent', percent: 1, reason: 'staff' }],
  ])('refuses %s with 422 and records nothing', async (_name, body) => {
    if (body.kind === 'percent') await pay({ method: 'cash', amount_cents: 2701 });
    const before = await count('comps');
    const res = await comp(body);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('validation_error');
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdComps');
    expect(await count('comps')).toBe(before);
    expect(await events('payment.comped')).toHaveLength(0);
  });

  it.each([
    ['no reason', { kind: 'amount', amount_cents: 100 }],
    ['an unknown reason', { kind: 'amount', amount_cents: 100, reason: 'friend' }],
    ['a zero amount', { kind: 'amount', amount_cents: 0, reason: 'staff' }],
    ['decimals', { kind: 'amount', amount_cents: 1.5, reason: 'staff' }],
    ['a percent of 0', { kind: 'percent', percent: 0, reason: 'staff' }],
    ['a percent of 101', { kind: 'percent', percent: 101, reason: 'staff' }],
    ['no lines', { kind: 'lines', lines: [], reason: 'staff' }],
    ['a line quantity of 0', { kind: 'lines', lines: [{ line_id: PULPO.id, qty: 0 }], reason: 'staff' }],
    ['an unknown kind', { kind: 'free', reason: 'staff' }],
    ['an unknown field', { kind: 'amount', amount_cents: 100, reason: 'staff', admin: true }],
  ])('refuses %s with 400', async (_name, body) => {
    const res = await comp(body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdComps');
    expect(await count('comps')).toBe(0);
  });

  it('refuses while a split is open', async () => {
    await asStaff(app(), 'post', `/api/v1/orders/${ORDER_ID}/split`, collector)
      .set('Idempotency-Key', randomUUID())
      .send({ mode: 'equal', people: 2 });
    const res = await comp({ kind: 'amount', amount_cents: 100, reason: 'staff' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('split_open');
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdComps');
  });

  it('records one comp when the same key is sent twice', async () => {
    const key = randomUUID();
    const body = { kind: 'amount', amount_cents: 100, reason: 'staff' };
    const first = await comp(body, owner, key);
    const again = await comp(body, owner, key);
    expect(again.body.id).toBe(first.body.id);
    expect(await count('comps')).toBe(1);
    expect(await events('payment.comped')).toHaveLength(1);
  });

  it('is only for staff with payments.comp', async () => {
    const res = await comp({ kind: 'amount', amount_cents: 100, reason: 'staff' }, collector);
    expect(res.status).toBe(403);
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdComps');
    expect(await count('comps')).toBe(0);
    const bareOwner = await identity.sign(['payments.comp']);
    expect((await comp({ kind: 'amount', amount_cents: 100, reason: 'staff' }, bareOwner)).status).toBe(201);
  });

  it('refuses a request without a session, a CSRF pair or an Idempotency-Key', async () => {
    const body = { kind: 'amount', amount_cents: 100, reason: 'staff' };
    expect((await request(app()).post(`/api/v1/orders/${ORDER_ID}/comps`).send(body)).status).toBe(401);
    const noCsrf = await request(app())
      .post(`/api/v1/orders/${ORDER_ID}/comps`)
      .set('Cookie', `__Host-bp_s_at=${owner}`)
      .set('Idempotency-Key', randomUUID())
      .send(body);
    expect(noCsrf.status).toBe(403);
    const noKey = await asStaff(app(), 'post', `/api/v1/orders/${ORDER_ID}/comps`, owner).send(body);
    expect(noKey.status).toBe(400);
  });

  it('answers 404 for an unknown order, a non-uuid id and another venue, and 503 when ordering is down', async () => {
    const body = { kind: 'amount', amount_cents: 100, reason: 'staff' };
    expect((await comp(body, owner, randomUUID(), undefined, randomUUID())).status).toBe(404);
    expect((await comp(body, owner, randomUUID(), undefined, 'nope')).status).toBe(404);
    const elsewhere: ReadOrderTotal = () =>
      Promise.resolve({ total_cents: 2750, venue_id: randomUUID(), status: 'new', items: [] });
    expect((await comp(body, owner, randomUUID(), elsewhere)).status).toBe(404);
    const cancelled: ReadOrderTotal = () =>
      Promise.resolve({
        total_cents: 2750,
        venue_id: '11111111-1111-1111-1111-111111111111',
        status: 'cancelled',
        items: [],
      });
    expect((await comp(body, owner, randomUUID(), cancelled)).status).toBe(409);
    const down: ReadOrderTotal = () => Promise.reject(new Error('down'));
    const res = await comp(body, owner, randomUUID(), down);
    expect(res.status).toBe(503);
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdComps');
    expect(await count('comps')).toBe(0);
  });
});

describe('payments after comps', () => {
  it('cannot take paid plus comped above the order total', async () => {
    await comp({ kind: 'amount', amount_cents: 750, reason: 'staff' });
    const over = await pay({ method: 'cash', amount_cents: 2001 });
    expect(over.status).toBe(422);
    expect((await pay({ method: 'cash', amount_cents: 2000 })).status).toBe(201);
    expect((await bill()).body).toMatchObject({ paid_cents: 2000, comped_cents: 750, due_cents: 0 });
  });

  it('keeps two parallel comps and payments from going above the total', async () => {
    const results = await Promise.all([
      comp({ kind: 'amount', amount_cents: 2000, reason: 'staff' }),
      pay({ method: 'cash', amount_cents: 2000 }),
    ]);
    expect(results.filter((res) => res.status === 201)).toHaveLength(1);
    const total = (await bill()).body;
    expect(total.paid_cents + total.comped_cents).toBeLessThanOrEqual(2750);
  });
});

describe('GET /api/v1/orders/:id/bill', () => {
  it('shows the total, paid, comped, due, lines, comps and no split', async () => {
    await pay({ method: 'cash', amount_cents: 1000 });
    await comp({ kind: 'lines', lines: [{ line_id: PAN.id, qty: 1 }], reason: 'staff' });
    const res = await bill();
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'payments', 'getOrdersByIdBill');
    expect(res.body).toMatchObject({
      order_id: ORDER_ID,
      total_cents: 2750,
      paid_cents: 1000,
      comped_cents: 150,
      due_cents: 1600,
      split: null,
    });
    expect(res.body.items).toEqual([PULPO, VINO, PAN]);
    expect(res.body.comps).toHaveLength(1);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('answers 404, 503, 401 and 403 like the other routes', async () => {
    const unknown = await asStaff(app(), 'get', `/api/v1/orders/${randomUUID()}/bill`, collector);
    expect(unknown.status).toBe(404);
    expect((await asStaff(app(), 'get', '/api/v1/orders/nope/bill', collector)).status).toBe(404);
    const down = await asStaff(
      app(() => Promise.reject(new Error('down'))),
      'get',
      `/api/v1/orders/${ORDER_ID}/bill`,
      collector,
    );
    expect(down.status).toBe(503);
    expectMatchesOpenApi(down, 'payments', 'getOrdersByIdBill');
    expect((await request(app()).get(`/api/v1/orders/${ORDER_ID}/bill`)).status).toBe(401);
    const cook = await identity.sign(['console.status']);
    expect((await asStaff(app(), 'get', `/api/v1/orders/${ORDER_ID}/bill`, cook)).status).toBe(403);
  });
});

describe('POST /internal/orders/:id/comps', () => {
  const BODY = {
    venue_id: VENUE_ID,
    staff_id: 'owner-1',
    staff_name: 'Manuel Rei',
    comp: { kind: 'amount', amount_cents: 500, reason: 'long_wait' },
  };

  async function approved(body: object = BODY, scope = 'payments.comp', key = randomUUID(), orderId = ORDER_ID) {
    return request(app())
      .post(`/internal/orders/${orderId}/comps`)
      .set('Authorization', `Bearer ${await identity.signService(scope, 'ops')}`)
      .set('Idempotency-Key', key)
      .send(body);
  }

  it('records the comp in the name of the person who approved, once per key', async () => {
    const key = randomUUID();
    const first = await approved(BODY, 'payments.comp', key);
    expect(first.status).toBe(201);
    expectMatchesOpenApi(first, 'payments', 'postInternalOrdersByIdComps');
    expect(first.body).toMatchObject({ amount_cents: 500, given_by: 'owner-1', given_by_name: 'Manuel Rei' });
    expect((await approved(BODY, 'payments.comp', key)).body).toEqual(first.body);
    expect(await count('comps')).toBe(1);
    expect(await events('payment.comped')).toHaveLength(1);
  });

  it('refuses a comp over what is left, and an unknown order', async () => {
    const tooMuch = { ...BODY, comp: { ...BODY.comp, amount_cents: 2751 } };
    expect((await approved(tooMuch)).status).toBe(422);
    expect((await approved(BODY, 'payments.comp', randomUUID(), randomUUID())).status).toBe(404);
    expect((await approved(BODY, 'payments.comp', randomUUID(), 'x')).status).toBe(404);
    expect(await count('comps')).toBe(0);
  });

  it.each([
    ['no approver', { ...BODY, staff_id: '' }],
    ['no comp', { ...BODY, comp: undefined }],
    ['an unknown field', { ...BODY, role: 'owner' }],
  ])('refuses %s with 400', async (_name, body) => {
    expect((await approved(body)).status).toBe(400);
  });

  it('is only for a service token with payments.comp', async () => {
    expect((await approved(BODY, 'payments.history')).status).toBe(403);
    const asOwner = await asStaff(app(), 'post', `/internal/orders/${ORDER_ID}/comps`, owner).send(BODY);
    expect(asOwner.status).toBe(401);
    expect(await count('comps')).toBe(0);
  });
});
