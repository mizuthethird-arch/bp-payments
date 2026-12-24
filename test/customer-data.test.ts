import { randomUUID } from 'node:crypto';
import { expectMatchesOpenApi, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startIdentity, testApp, VENUE_ID, type Identity } from './helpers.js';

const ANA = '55555555-5555-4555-8555-555555555551';
const BEA = '55555555-5555-4555-8555-555555555552';

let mysql: MysqlHandle;
let db: TestDatabase;
let identity: Identity;
let app: ReturnType<typeof testApp>;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  identity = await startIdentity();
  app = testApp(identity, db.pool);
});
afterAll(async () => {
  await identity.close();
  await db.drop();
  await mysql.stop();
});

const insert = (table: string, row: object) => db.pool.query(`INSERT INTO ${table} SET ?`, [row]);

const read = async (customerId: string, scope = 'customers.data', query = '') =>
  request(app)
    .get(`/internal/customers/${customerId}/data${query}`)
    .set('Authorization', `Bearer ${await identity.signService(scope)}`);

const ORDER = '33333333-3333-4333-8333-333333333333';
const OTHER = '33333333-3333-4333-8333-333333333334';

async function addOrder(order_id: string): Promise<void> {
  const [payment, split] = [randomUUID(), randomUUID()];
  const staff = randomUUID();
  await insert('payments', {
    id: payment,
    venue_id: VENUE_ID,
    order_id,
    method: 'cash',
    amount_cents: 2000,
    taken_by: staff,
    taken_by_name: 'Uxía Test',
  });
  await insert('refunds', {
    id: randomUUID(),
    venue_id: VENUE_ID,
    payment_id: payment,
    order_id,
    method: 'cash',
    amount_cents: 500,
    reason: 'Plato frío',
    refunded_by: staff,
    refunded_by_name: 'Uxía Test',
  });
  await insert('bill_splits', {
    id: split,
    venue_id: VENUE_ID,
    order_id,
    mode: 'equal',
    total_cents: 2000,
    created_by: staff,
    created_by_name: 'Uxía Test',
  });
  await insert('bill_split_parts', {
    id: randomUUID(),
    split_id: split,
    position: 1,
    label: 'Ana',
    amount_cents: 1000,
  });
}
const saveCard = (last4: string, removed_at: Date | null) =>
  insert('saved_payment_methods', {
    id: randomUUID(),
    venue_id: VENUE_ID,
    customer_id: ANA,
    provider: 'stripe',
    provider_pm_id: `pm_${last4}`,
    brand: 'visa',
    last4,
    removed_at,
  });

describe('the data of a customer in payments', () => {
  it('answers the payments, refunds and split bills of the given orders and the saved cards', async () => {
    await addOrder(ORDER);
    await addOrder(OTHER);
    await saveCard('4242', null);
    await saveCard('1111', new Date());
    const res = await read(ANA, 'customers.data', `?order_ids=${ORDER}`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expectMatchesOpenApi(res, 'payments', 'getInternalCustomersByIdData');
    expect(res.body).toMatchObject({
      payments: [{ order_id: ORDER, method: 'cash', amount_cents: 2000 }],
      refunds: [{ order_id: ORDER, amount_cents: 500 }],
      split_parts: [{ order_id: ORDER, label: 'Ana', amount_cents: 1000 }],
      saved_cards: [{ brand: 'visa', last4: '4242' }],
    });
    expect((res.body as { payments: unknown[] }).payments).toHaveLength(1);
    expect(JSON.stringify(res.body)).not.toMatch(/Uxía|pm_/);
  });

  it('answers no payment without orders', async () => {
    const empty = { payments: [], refunds: [], split_parts: [], saved_cards: [] };
    expect((await read(BEA)).body).toEqual(empty);
  });

  it('refuses a list of orders that is not a list of ids', async () => {
    expect((await read(ANA, 'customers.data', '?order_ids=a&order_ids=b')).status).toBe(422);
  });

  it('is only for a service token with customers.data', async () => {
    expect((await read(ANA, 'orders.history')).status).toBe(403);
    expect((await request(app).get(`/internal/customers/${ANA}/data`)).status).toBe(401);
  });
});
