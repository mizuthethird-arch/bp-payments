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
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createOnlinePayments } from '../src/application/online-payments.service.js';
import { consumeOnline } from '../src/consumers/online.js';
import type { PaymentProvider } from '../src/ports/payment-provider.js';

const ORDER = '66666666-6666-4666-8666-666666666666';
const provider: PaymentProvider = {
  name: 'sim',
  verifyWebhook: () => true,
  openSession: () => Promise.resolve({ id: 'cs_consumer', url: 'https://pay.bp.localhost/s/cs_consumer' }),
  refund: () => Promise.resolve({ id: 're_consumer' }),
  openSetup: () => Promise.reject(new Error('not used')),
  detachCard: () => Promise.reject(new Error('not used')),
};

const returnToCards = vi.fn(() => Promise.resolve());

let mysql: MysqlHandle;
let rabbit: RabbitHandle;
let db: TestDatabase;
let broker: Broker;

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

describe('consumeOnline', () => {
  it('opens a provider session when ordering asks for a payment', async () => {
    const errors: unknown[] = [];
    const consumer = await consumeOnline({
      broker,
      pool: db.pool,
      online: createOnlinePayments({ provider, returnUrl: 'https://bp.localhost' }),
      giftCards: { returnToCards },
      onError: (error) => errors.push(error),
      queue: 'payments.online.consumer-test',
    });
    const outbox = createOutbox({ producer: 'ordering', venueId: BAR_PRAZA_VENUE_ID });
    await withTransaction(db.pool, (tx) =>
      outbox.enqueue(tx, 'payment.requested', { order_id: ORDER, amount_cents: 1500 }),
    );
    const relay = createRelay({ pool: db.pool, broker, onError: (error) => errors.push(error) });
    relay.start();
    await vi.waitFor(
      async () => {
        const [rows] = await db.pool.query<RowDataPacket[]>('SELECT status FROM payment_sessions WHERE order_id = ?', [
          ORDER,
        ]);
        expect(rows[0]?.['status']).toBe('open');
      },
      { timeout: 20_000, interval: 200 },
    );
    await withTransaction(db.pool, (tx) =>
      outbox.enqueue(tx, 'payment.refund_requested', {
        order_id: ORDER,
        payment_id: '77777777-7777-4777-8777-777777777777',
        amount_cents: 1500,
        reason: 'payment_after_timeout',
      }),
    );
    await vi.waitFor(
      async () => {
        const [rows] = await db.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM inbox');
        expect(Number(rows[0]?.['n'])).toBe(2);
      },
      { timeout: 20_000, interval: 200 },
    );
    await withTransaction(db.pool, (tx) =>
      outbox.enqueue(tx, 'order.cancelled', { order_id: ORDER, reason: null, cancelled_by: null }),
    );
    await vi.waitFor(
      () => expect(returnToCards).toHaveBeenCalledExactlyOnceWith(expect.anything(), BAR_PRAZA_VENUE_ID, ORDER),
      { timeout: 20_000, interval: 200 },
    );
    await relay.stop();
    await consumer.stop();
    expect(errors).toEqual([]);
  });
});
