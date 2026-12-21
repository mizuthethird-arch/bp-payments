import { randomUUID } from 'node:crypto';
import { createBroker, createOutbox, createRelay, withTransaction, type Broker } from '@barpraza/service-kit';
import {
  BAR_PRAZA_VENUE_ID,
  startMysql,
  startRabbit,
  type MysqlHandle,
  type RabbitHandle,
  type TestDatabase,
} from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createErasure } from '../src/application/erasure.service.js';
import { consumeErasure } from '../src/consumers/erasure.js';

const VENUE = BAR_PRAZA_VENUE_ID;
const ORDER_A = '11111111-1111-4111-8111-111111111111';
const ORDER_B = '22222222-2222-4222-8222-222222222222';

let mysql: MysqlHandle;
let rabbit: RabbitHandle;
let db: TestDatabase;
let broker: Broker;
const cards = { eraseCustomer: vi.fn(() => Promise.resolve()) };
const erasure = createErasure(cards);

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  rabbit = await startRabbit();
  broker = createBroker(rabbit.url, { declareExchanges: true });
});
afterAll(async () => {
  await broker.close();
  await rabbit.stop();
  await db.drop();
  await mysql.stop();
});
beforeEach(async () => {
  for (const table of ['bill_split_parts', 'bill_splits', 'outbox']) await db.pool.query(`DELETE FROM ${table}`);
});

async function split(orderId: string, labels: (string | null)[]): Promise<void> {
  const id = randomUUID();
  await db.pool.query(
    `INSERT INTO bill_splits (id, venue_id, order_id, mode, total_cents, created_by, created_by_name) VALUES (?, ?, ?, 'equal', 2000, ?, 'Sala')`,
    [id, VENUE, orderId, randomUUID()],
  );
  for (const [position, label] of labels.entries()) {
    await db.pool.query(
      'INSERT INTO bill_split_parts (id, split_id, position, label, amount_cents) VALUES (?, ?, ?, ?, 1000)',
      [randomUUID(), id, position + 1, label],
    );
  }
}

async function labels(): Promise<Record<string, unknown>[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>(
    'SELECT s.order_id, p.label, p.amount_cents FROM bill_split_parts p JOIN bill_splits s ON s.id = p.split_id ORDER BY s.order_id, p.position',
  );
  return rows.map((row) => ({ ...row }));
}

async function replies(): Promise<Record<string, unknown>[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>("SELECT payload FROM outbox WHERE type = 'erasure.done'");
  return rows.map((row) => {
    const payload = typeof row['payload'] === 'string' ? JSON.parse(row['payload']) : row['payload'];
    return (payload as { data: Record<string, unknown> }).data;
  });
}

const erase = (orderIds: string[], requestId = 'req-1', customerId: string | null = null) =>
  withTransaction(db.pool, (tx) =>
    erasure.erase(tx, VENUE, { customer_id: customerId, request_id: requestId, order_ids: orderIds }),
  );

describe('erasing a customer in payments', () => {
  it('removes the saved cards of the customer, and of nobody for a guest', async () => {
    cards.eraseCustomer.mockClear();
    await erase([], 'req-cards', 'cust-1');
    await erase([], 'req-guest', null);
    expect(cards.eraseCustomer).toHaveBeenCalledTimes(1);
    expect(cards.eraseCustomer).toHaveBeenCalledWith(expect.anything(), VENUE, 'cust-1');
  });

  it('takes the names off the parts of the splits of their orders and keeps the amounts', async () => {
    await split(ORDER_A, ['Ana', null]);
    await split(ORDER_B, ['Luis']);
    await erase([ORDER_A]);
    expect(await labels()).toEqual([
      { order_id: ORDER_A, label: null, amount_cents: 1000 },
      { order_id: ORDER_A, label: null, amount_cents: 1000 },
      { order_id: ORDER_B, label: 'Luis', amount_cents: 1000 },
    ]);
  });

  it('answers erasure.done, also when the customer has no orders and when the event repeats', async () => {
    await erase([], 'req-2');
    await erase([ORDER_A], 'req-2');
    expect(await replies()).toEqual([
      { request_id: 'req-2', service: 'payments' },
      { request_id: 'req-2', service: 'payments' },
    ]);
  });
});

describe('customer.erasure_requested', () => {
  it('is read from the broker and answered', async () => {
    await split(ORDER_A, ['Ana']);
    const onError = vi.fn();
    const consumer = await consumeErasure({ broker, pool: db.pool, erasure, onError });
    const customers = createOutbox({ producer: 'customers', venueId: VENUE });
    await withTransaction(db.pool, async (tx) => {
      await customers.enqueue(tx, 'customer.erasure_requested', {
        customer_id: 'user-1',
        request_id: 'req-3',
        due_at: '2027-01-13T12:00:00.000Z',
        order_ids: [ORDER_A],
      });
    });
    const relay = createRelay({ pool: db.pool, broker, onError });
    relay.start();
    await vi.waitFor(async () => expect((await labels())[0]?.['label']).toBeNull(), { timeout: 10_000 });
    await vi.waitFor(async () => expect(await replies()).toContainEqual({ request_id: 'req-3', service: 'payments' }), {
      timeout: 10_000,
    });
    expect(onError).not.toHaveBeenCalled();
    await relay.stop();
    await consumer.stop();
  });
});
