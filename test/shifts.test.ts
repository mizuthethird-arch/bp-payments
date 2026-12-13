import { randomUUID } from 'node:crypto';
import { expectMatchesOpenApi, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { asStaff, ORDER_ID, startIdentity, STAFF_ID, testApp, VENUE_ID, type Identity } from './helpers.js';

let mysql: MysqlHandle;
let db: TestDatabase;
let identity: Identity;
let manager: string;
let owner: string;
let floor: string;
let kitchen: string;
let clock = new Date('2026-06-14T18:00:00Z');

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  identity = await startIdentity();
  manager = await identity.sign(['shifts.manage', 'payments.collect']);
  owner = await identity.sign(['shifts.manage', 'payments.collect', 'payments.refund', 'payments.comp']);
  floor = await identity.sign(['payments.collect', 'orders.view']);
  kitchen = await identity.sign(['console.status', 'orders.view']);
});

afterAll(async () => {
  await identity.close();
  await db.drop();
  await mysql.stop();
});

beforeEach(async () => {
  clock = new Date('2026-06-14T18:00:00Z');
  for (const table of [
    'shifts',
    'refunds',
    'payments',
    'bill_splits',
    'comps',
    'order_locks',
    'outbox',
    'idempotency_keys',
  ]) {
    await db.pool.query(`DELETE FROM ${table}`);
  }
});

const app = () => testApp(identity, db.pool, undefined, () => clock);
const open = (body: object = { float_cents: 10000 }, token = manager, key = randomUUID()) =>
  asStaff(app(), 'post', '/api/v1/shifts', token).set('Idempotency-Key', key).send(body);
const close = (id: string, body: object, token = manager, key = randomUUID()) =>
  asStaff(app(), 'post', `/api/v1/shifts/${id}/close`, token).set('Idempotency-Key', key).send(body);
const current = (token = manager) => asStaff(app(), 'get', '/api/v1/shifts/current', token);

async function openShift(float = 10000): Promise<string> {
  const res = await open({ float_cents: float });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

const payRequest = (amount: number, method: 'cash' | 'card_terminal' = 'cash') =>
  asStaff(app(), 'post', `/api/v1/orders/${ORDER_ID}/payments`, manager)
    .set('Idempotency-Key', randomUUID())
    .send({ method, amount_cents: amount });

async function pay(amount: number, method: 'cash' | 'card_terminal' = 'cash'): Promise<string> {
  const res = await payRequest(amount, method);
  expect(res.status).toBe(201);
  return res.body.id as string;
}

const refund = (paymentId: string, amount: number) =>
  asStaff(app(), 'post', `/api/v1/payments/${paymentId}/refunds`, owner)
    .set('Idempotency-Key', randomUUID())
    .send({ amount_cents: amount, reason: 'Plato frío' });

async function events(type: string): Promise<Record<string, unknown>[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>(
    'SELECT payload FROM outbox WHERE type = ? ORDER BY occurred_at',
    [type],
  );
  return rows.map((row) => (typeof row['payload'] === 'string' ? JSON.parse(row['payload']) : row['payload']));
}

async function shiftRows(): Promise<RowDataPacket[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT * FROM shifts ORDER BY opened_at');
  return rows;
}

describe('POST /api/v1/shifts', () => {
  it('opens a shift with a float and audits it', async () => {
    const res = await open({ float_cents: 10000 });
    expect(res.status).toBe(201);
    expectMatchesOpenApi(res, 'payments', 'postShifts');
    expect(res.body).toMatchObject({
      business_date: '2026-06-14',
      status: 'open',
      opened_by: STAFF_ID,
      opened_by_name: 'Uxía Test',
      float_cents: 10000,
      expected_cash_cents: 10000,
      totals: {
        cash_cents: 0,
        card_terminal_cents: 0,
        comped_cents: 0,
        cash_refunded_cents: 0,
        card_terminal_refunded_cents: 0,
      },
      closed_by: null,
      closed_by_name: null,
      closed_at: null,
      counted_cash_cents: null,
      difference_cents: null,
      note: null,
    });
    const entry = (await events('audit.entry')).at(-1);
    expect(entry).toMatchObject({
      data: {
        action: 'shifts.opened',
        entity: 'shift',
        entity_id: res.body.id,
        data: { business_date: '2026-06-14', float_cents: '10000' },
      },
    });
    expect(await events('shift.closed')).toHaveLength(0);
  });

  it('accepts a float of zero and the highest float', async () => {
    expect((await open({ float_cents: 0 })).status).toBe(201);
    await db.pool.query('DELETE FROM shifts');
    expect((await open({ float_cents: 1_000_000 })).status).toBe(201);
  });

  it('gives the night after midnight to the previous business day', async () => {
    clock = new Date('2026-06-14T23:30:00Z');
    expect((await open()).body.business_date).toBe('2026-06-14');
  });

  it('starts a new business day at 02:00 Madrid', async () => {
    clock = new Date('2026-06-15T00:00:00Z');
    expect((await open()).body.business_date).toBe('2026-06-15');
  });

  it('keeps the winter offset (UTC+1) for the business day', async () => {
    clock = new Date('2026-01-10T00:30:00Z');
    expect((await open()).body.business_date).toBe('2026-01-09');
  });

  it('gives the night the clocks go forward to the previous day until 02:00', async () => {
    clock = new Date('2026-03-29T00:30:00Z');
    expect((await open()).body.business_date).toBe('2026-03-28');
  });

  it('gives the night the clocks go back to the previous day until 02:00', async () => {
    clock = new Date('2026-10-24T23:59:00Z');
    expect((await open()).body.business_date).toBe('2026-10-24');
  });

  it('refuses a second shift on the same business day with 409 shift_already_open', async () => {
    await openShift();
    const res = await open({ float_cents: 5000 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('shift_already_open');
    expectMatchesOpenApi(res, 'payments', 'postShifts');
    expect(await shiftRows()).toHaveLength(1);
  });

  it('refuses to open again on a day that already had its shift, closed or not', async () => {
    const id = await openShift();
    await close(id, { counted_cash_cents: 10000 });
    const res = await open();
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('shift_already_open');
    expect(await shiftRows()).toHaveLength(1);
  });

  it('refuses a new day while the shift of the day before is still open', async () => {
    await openShift();
    clock = new Date('2026-06-15T10:00:00Z');
    const res = await open();
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('shift_already_open');
  });

  it('opens the next day once the shift of the day before is closed', async () => {
    const id = await openShift();
    await close(id, { counted_cash_cents: 10000 });
    clock = new Date('2026-06-15T10:00:00Z');
    expect((await open()).status).toBe(201);
    expect(await shiftRows()).toHaveLength(2);
  });

  it('creates one shift when requests arrive at the same time', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => open()));
    const statuses = results.map((res) => res.status).sort();
    expect(statuses).toEqual([201, 409, 409, 409, 409, 409, 409, 409]);
    expect(await shiftRows()).toHaveLength(1);
    expect(
      (await events('audit.entry')).filter((e) => (e['data'] as { action: string }).action === 'shifts.opened'),
    ).toHaveLength(1);
  });

  it('answers the same shift again for the same Idempotency-Key and body', async () => {
    const key = randomUUID();
    const first = await open({ float_cents: 8000 }, manager, key);
    const again = await open({ float_cents: 8000 }, manager, key);
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    expect(await shiftRows()).toHaveLength(1);
  });

  it('answers 422 idempotency_key_reused for the same key with another body', async () => {
    const key = randomUUID();
    await open({ float_cents: 8000 }, manager, key);
    const res = await open({ float_cents: 9000 }, manager, key);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('idempotency_key_reused');
  });

  it('answers 400 without an Idempotency-Key', async () => {
    const res = await asStaff(app(), 'post', '/api/v1/shifts', manager).send({ float_cents: 100 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('bad_request');
  });

  it.each([
    ['negative cents', { float_cents: -1 }],
    ['fractional cents', { float_cents: 10.5 }],
    ['cents as text', { float_cents: '100' }],
    ['no float', {}],
    ['a float above the limit', { float_cents: 1_000_001 }],
    ['not a number', { float_cents: null }],
    ['an unknown field', { float_cents: 100, note: 'x' }],
  ])('refuses %s with 400 validation_error and records nothing', async (_name, body) => {
    const res = await open(body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
    expectMatchesOpenApi(res, 'payments', 'postShifts');
    expect(await shiftRows()).toHaveLength(0);
  });
});

describe('GET /api/v1/shifts/current', () => {
  it('answers shift null when no shift was opened', async () => {
    const res = await current();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ shift: null });
    expect(res.headers['cache-control']).toBe('no-store');
    expectMatchesOpenApi(res, 'payments', 'getShiftsCurrent');
  });

  it('shows the totals by method while the shift is open', async () => {
    await openShift(10000);
    const cash = await pay(2000);
    await pay(1500, 'card_terminal');
    await refund(cash, 300);
    const card = await pay(250, 'card_terminal');
    await refund(card, 100);
    await asStaff(app(), 'post', `/api/v1/orders/${ORDER_ID}/comps`, owner)
      .set('Idempotency-Key', randomUUID())
      .send({ kind: 'amount', amount_cents: 500, reason: 'bar_error' });
    const res = await current();
    expectMatchesOpenApi(res, 'payments', 'getShiftsCurrent');
    expect(res.body.shift).toMatchObject({
      status: 'open',
      float_cents: 10000,
      expected_cash_cents: 11700,
      totals: {
        cash_cents: 2000,
        card_terminal_cents: 1750,
        comped_cents: 500,
        cash_refunded_cents: 300,
        card_terminal_refunded_cents: 100,
      },
    });
  });

  it('does not count what was recorded before the shift opened', async () => {
    await openShift(10000);
    const before = await pay(900);
    await db.pool.query('UPDATE payments SET created_at = created_at - INTERVAL 1 HOUR WHERE id = ?', [before]);
    await pay(100);
    expect((await current()).body.shift.totals.cash_cents).toBe(100);
  });

  it('counts a refund taken during the shift of a payment taken before it', async () => {
    await openShift(10000);
    const before = await pay(900);
    await db.pool.query('UPDATE payments SET created_at = created_at - INTERVAL 1 HOUR WHERE id = ?', [before]);
    await refund(before, 400);
    expect((await current()).body.shift).toMatchObject({
      expected_cash_cents: 9600,
      totals: { cash_cents: 0, cash_refunded_cents: 400 },
    });
  });

  it('refuses payments while no shift is open', async () => {
    const res = await payRequest(500);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('no_open_shift');
    expect((await current()).body).toEqual({ shift: null });
  });

  it('shows the shift of today after it closed', async () => {
    const id = await openShift();
    await close(id, { counted_cash_cents: 10000 });
    const res = await current();
    expect(res.body.shift).toMatchObject({ id, status: 'closed', counted_cash_cents: 10000, difference_cents: 0 });
  });

  it('keeps showing a shift of an earlier day that was never closed', async () => {
    const id = await openShift();
    clock = new Date('2026-06-16T12:00:00Z');
    expect((await current()).body.shift).toMatchObject({ id, status: 'open', business_date: '2026-06-14' });
  });

  it('shows no shift on a later day once the one before is closed', async () => {
    const id = await openShift();
    await close(id, { counted_cash_cents: 10000 });
    clock = new Date('2026-06-15T12:00:00Z');
    expect((await current()).body).toEqual({ shift: null });
  });

  it('does not show a shift of another venue', async () => {
    await db.pool.query(
      `INSERT INTO shifts (id, venue_id, business_date, opened_by, opened_by_name, float_cents)
       VALUES (?, ?, '2026-06-14', ?, 'Otra persona', 5000)`,
      [randomUUID(), randomUUID(), STAFF_ID],
    );
    expect((await current()).body).toEqual({ shift: null });
  });
});

describe('POST /api/v1/shifts/:id/close', () => {
  it('closes with the exact cash, no note, and announces shift.closed', async () => {
    const id = await openShift(10000);
    await pay(2000);
    await pay(1500, 'card_terminal');
    const res = await close(id, { counted_cash_cents: 12000 });
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'payments', 'postShiftsByIdClose');
    expect(res.body).toMatchObject({
      id,
      status: 'closed',
      expected_cash_cents: 12000,
      counted_cash_cents: 12000,
      difference_cents: 0,
      note: null,
      closed_by: STAFF_ID,
      closed_by_name: 'Uxía Test',
      totals: { cash_cents: 2000, card_terminal_cents: 1500 },
    });
    expect(res.body.closed_at).toEqual(expect.any(String));
    const [event] = await events('shift.closed');
    expect(event).toMatchObject({
      producer: 'payments',
      venue_id: VENUE_ID,
      data: { shift_id: id, expected_cash_cents: 12000, counted_cash_cents: 12000 },
    });
    const entry = (await events('audit.entry')).at(-1);
    expect(entry).toMatchObject({
      data: {
        action: 'shifts.closed',
        entity: 'shift',
        entity_id: id,
        data: {
          business_date: '2026-06-14',
          expected_cash_cents: '12000',
          counted_cash_cents: '12000',
          difference_cents: '0',
        },
      },
    });
  });

  it('subtracts the cash refunds from the expected cash', async () => {
    const id = await openShift(10000);
    const cash = await pay(2000);
    await refund(cash, 500);
    const res = await close(id, { counted_cash_cents: 11500 });
    expect(res.body).toMatchObject({ expected_cash_cents: 11500, difference_cents: 0 });
  });

  it('closes a shortage with a note', async () => {
    const id = await openShift(10000);
    const res = await close(id, { counted_cash_cents: 9800, note: '  Faltan 2 euros del cambio  ' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ difference_cents: -200, note: 'Faltan 2 euros del cambio' });
    const entry = (await events('audit.entry')).at(-1) as { data: { data: Record<string, string> } };
    expect(entry.data.data).toMatchObject({ difference_cents: '-200', note: 'Faltan 2 euros del cambio' });
  });

  it('closes an overage with a note', async () => {
    const id = await openShift(10000);
    const res = await close(id, { counted_cash_cents: 10350, note: 'Propina en la caja' });
    expect(res.body).toMatchObject({ difference_cents: 350, note: 'Propina en la caja' });
  });

  it('keeps a note even when the count matches', async () => {
    const id = await openShift(10000);
    expect((await close(id, { counted_cash_cents: 10000, note: 'Todo bien' })).body.note).toBe('Todo bien');
  });

  it('refuses a difference without a note with 422 note_required and leaves the shift open', async () => {
    const id = await openShift(10000);
    const res = await close(id, { counted_cash_cents: 9000 });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('note_required');
    expectMatchesOpenApi(res, 'payments', 'postShiftsByIdClose');
    expect((await current()).body.shift).toMatchObject({ id, status: 'open' });
    expect(await events('shift.closed')).toHaveLength(0);
  });

  it('closes after the retry with a note', async () => {
    const id = await openShift(10000);
    await close(id, { counted_cash_cents: 9000 });
    expect((await close(id, { counted_cash_cents: 9000, note: 'Retirada para el banco' })).status).toBe(200);
  });

  it('refuses payments after the shift closed and keeps its totals', async () => {
    const id = await openShift(10000);
    await close(id, { counted_cash_cents: 10000 });
    const refusal = await payRequest(700);
    expect(refusal.status).toBe(409);
    expect(refusal.body.error.code).toBe('no_open_shift');
    const res = await current();
    expect(res.body.shift).toMatchObject({ id, expected_cash_cents: 10000, totals: { cash_cents: 0 } });
  });

  it('answers 409 shift_closed for a shift that is already closed', async () => {
    const id = await openShift();
    await close(id, { counted_cash_cents: 10000 });
    const res = await close(id, { counted_cash_cents: 10000 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('shift_closed');
    expectMatchesOpenApi(res, 'payments', 'postShiftsByIdClose');
    expect(await events('shift.closed')).toHaveLength(1);
  });

  it('closes once when requests arrive at the same time', async () => {
    const id = await openShift();
    const results = await Promise.all(Array.from({ length: 6 }, () => close(id, { counted_cash_cents: 10000 })));
    expect(results.map((res) => res.status).sort()).toEqual([200, 409, 409, 409, 409, 409]);
    expect(await events('shift.closed')).toHaveLength(1);
  });

  it('answers the same close again for the same Idempotency-Key and body', async () => {
    const id = await openShift();
    const key = randomUUID();
    const first = await close(id, { counted_cash_cents: 10000 }, manager, key);
    const again = await close(id, { counted_cash_cents: 10000 }, manager, key);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(await events('shift.closed')).toHaveLength(1);
  });

  it('answers 422 idempotency_key_reused for the same key with another body', async () => {
    const id = await openShift();
    const key = randomUUID();
    await close(id, { counted_cash_cents: 10000 }, manager, key);
    const res = await close(id, { counted_cash_cents: 9000, note: 'Otro' }, manager, key);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('idempotency_key_reused');
  });

  it('answers 400 without an Idempotency-Key', async () => {
    const id = await openShift();
    const res = await asStaff(app(), 'post', `/api/v1/shifts/${id}/close`, manager).send({ counted_cash_cents: 10000 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('bad_request');
  });

  it.each([
    ['negative cents', { counted_cash_cents: -1 }],
    ['fractional cents', { counted_cash_cents: 99.5 }],
    ['cents as text', { counted_cash_cents: '100' }],
    ['no count', {}],
    ['a count above the limit', { counted_cash_cents: 100_000_001 }],
    ['a note that is too short', { counted_cash_cents: 10000, note: 'ab' }],
    ['a blank note', { counted_cash_cents: 9000, note: '     ' }],
    ['a note that is too long', { counted_cash_cents: 9000, note: 'x'.repeat(201) }],
    ['an unknown field', { counted_cash_cents: 10000, float_cents: 1 }],
  ])('refuses %s with 400 validation_error and leaves the shift open', async (_name, body) => {
    const id = await openShift();
    const res = await close(id, body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
    expect((await shiftRows())[0]?.['closed_at']).toBeNull();
  });

  it('answers 404 for an unknown shift and for an id that is not a UUID', async () => {
    expect((await close(randomUUID(), { counted_cash_cents: 100 })).status).toBe(404);
    const res = await close('not-a-uuid', { counted_cash_cents: 100 });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
    expectMatchesOpenApi(res, 'payments', 'postShiftsByIdClose');
  });

  it('answers 404 for a shift of another venue', async () => {
    const id = randomUUID();
    await db.pool.query(
      `INSERT INTO shifts (id, venue_id, business_date, opened_by, opened_by_name, float_cents)
       VALUES (?, ?, '2026-06-14', ?, 'Otra persona', 5000)`,
      [id, randomUUID(), STAFF_ID],
    );
    expect((await close(id, { counted_cash_cents: 5000 })).status).toBe(404);
  });
});

describe('who may manage shifts', () => {
  const routes: [string, (token?: string) => Promise<request.Response>][] = [
    ['GET /shifts/current', (token = manager) => current(token)],
    ['POST /shifts', (token = manager) => open({ float_cents: 100 }, token)],
    ['POST /shifts/{id}/close', (token = manager) => close(randomUUID(), { counted_cash_cents: 100 }, token)],
  ];

  it.each(routes)('%s lets the manager through', async (_name, call) => {
    expect((await call(manager)).status).toBeLessThan(500);
    expect((await call(manager)).status).not.toBe(403);
  });

  it.each(routes)('%s refuses floor staff and kitchen with 403, never cached', async (_name, call) => {
    for (const token of [floor, kitchen]) {
      const res = await call(token);
      expect(res.status).toBe(403);
      expect(res.headers['cache-control']).toBe('no-store');
    }
    expect(await shiftRows()).toHaveLength(0);
  });

  it('refuses requests without a session with 401', async () => {
    const id = randomUUID();
    expect((await request(app()).get('/api/v1/shifts/current')).status).toBe(401);
    expect(
      (await request(app()).post('/api/v1/shifts').set('Idempotency-Key', id).send({ float_cents: 1 })).status,
    ).toBe(401);
    expect(
      (
        await request(app())
          .post(`/api/v1/shifts/${id}/close`)
          .set('Idempotency-Key', id)
          .send({ counted_cash_cents: 1 })
      ).status,
    ).toBe(401);
  });

  it('refuses a state change without the CSRF token', async () => {
    const withoutCsrf = request(app())
      .post('/api/v1/shifts')
      .set('Origin', 'https://bp.localhost')
      .set('Cookie', `__Host-bp_s_at=${manager}`)
      .set('Idempotency-Key', randomUUID());
    expect((await withoutCsrf.send({ float_cents: 100 })).status).toBe(403);
    expect(await shiftRows()).toHaveLength(0);
  });

  it('keeps tokens and cookies out of the audit entries', async () => {
    const id = await openShift();
    await close(id, { counted_cash_cents: 10000 });
    const text = JSON.stringify(await events('audit.entry'));
    expect(text).not.toContain(manager);
    expect(text).not.toContain('__Host-bp');
  });
});
