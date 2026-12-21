import { createHmac, randomUUID } from 'node:crypto';
import { withTransaction } from '@barpraza/service-kit';
import { expectMatchesOpenApi, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createOnlinePayments } from '../src/application/online-payments.service.js';
import { createPaymentsSim } from '../src/infrastructure/payments-sim.js';
import type { PaymentProvider } from '../src/ports/payment-provider.js';
import { asStaff, ORDER_ID, startIdentity, testApp, VENUE_ID, type Identity } from './helpers.js';

const SECRET = 'online-test-secret';
const sim = createPaymentsSim({ url: 'http://sim.invalid', webhookSecret: SECRET });

/** A provider that answers like the simulator and remembers what it was asked. */
function fakeProvider() {
  const calls = {
    returnUrls: [] as (string | undefined)[],
    open: [] as number[],
    refund: [] as { sessionId: string; amountCents: number }[],
  };
  let failRefund = false;
  const provider: PaymentProvider = {
    name: 'sim',
    verifyWebhook: sim.verifyWebhook,
    openSession: ({ amountCents, returnUrl }) => {
      calls.open.push(amountCents);
      calls.returnUrls.push(returnUrl);
      const id = `cs_${randomUUID()}`;
      return Promise.resolve({ id, url: `https://pay.bp.localhost/s/${id}` });
    },
    refund: (input) => {
      if (failRefund) return Promise.reject(new Error('payments-sim answered 400'));
      calls.refund.push({ sessionId: input.sessionId, amountCents: input.amountCents });
      return Promise.resolve({ id: `re_${randomUUID()}` });
    },
    openSetup: () => Promise.reject(new Error('not used')),
    detachCard: () => Promise.reject(new Error('not used')),
  };
  return { provider, calls, failRefunds: () => (failRefund = true) };
}

let mysql: MysqlHandle;
let db: TestDatabase;
let identity: Identity;
let owner: string;
let fake: ReturnType<typeof fakeProvider>;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  identity = await startIdentity();
  owner = await identity.sign(['payments.collect', 'payments.refund']);
});

afterAll(async () => {
  await identity.close();
  await db.drop();
  await mysql.stop();
});

beforeEach(async () => {
  for (const table of ['refunds', 'payment_sessions', 'payments', 'provider_events', 'outbox', 'idempotency_keys']) {
    await db.pool.query(`DELETE FROM ${table}`);
  }
  fake = fakeProvider();
});

const online = (provider: PaymentProvider | null = fake.provider) =>
  createOnlinePayments({ provider, returnUrl: 'https://bp.localhost' });
const app = (provider: PaymentProvider | null = fake.provider) =>
  testApp(identity, db.pool, undefined, undefined, provider);

const requestPayment = (orderId = ORDER_ID, amount = 2750, provider: PaymentProvider | null = fake.provider) =>
  withTransaction(db.pool, (tx) => online(provider).request(tx, VENUE_ID, { order_id: orderId, amount_cents: amount }));

async function sessionOf(orderId = ORDER_ID): Promise<RowDataPacket> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT * FROM payment_sessions WHERE order_id = ?', [orderId]);
  return rows[0] as RowDataPacket;
}

const signed = (text: string, at = Math.floor(Date.now() / 1000), secret = SECRET) =>
  `t=${String(at)},v1=${createHmac('sha256', secret)
    .update(`${String(at)}.${text}`)
    .digest('hex')}`;

function webhook(event: object, header?: string, provider = 'sim', application = app()) {
  const text = JSON.stringify(event);
  return request(application)
    .post(`/api/v1/webhooks/payments/${provider}`)
    .set('Content-Type', 'application/json')
    .set('X-Sim-Signature', header ?? signed(text))
    .send(text);
}

const event = (type: string, sessionId: string, data: object = {}) => ({
  id: `evt_${randomUUID()}`,
  type,
  created: Math.floor(Date.now() / 1000),
  data: { session_id: sessionId, amount_cents: 2750, currency: 'EUR', ...data },
});

async function outbox(): Promise<{ type: string; data: Record<string, unknown> }[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT type, payload FROM outbox ORDER BY id');
  return rows.map((row) => {
    const payload = (typeof row['payload'] === 'string' ? JSON.parse(row['payload']) : row['payload']) as {
      data: Record<string, unknown>;
    };
    return { type: String(row['type']), data: payload.data };
  });
}

async function count(table: string): Promise<number> {
  const [rows] = await db.pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${table}`);
  return Number(rows[0]?.['n']);
}

describe('payment.requested opens one provider session per order', () => {
  it('opens a session for the order total and keeps it once', async () => {
    await requestPayment();
    await requestPayment();
    expect(fake.calls.open).toEqual([2750]);
    expect(fake.calls.returnUrls).toEqual([`https://bp.localhost/pedido?id=${ORDER_ID}`]);
    const session = await sessionOf();
    expect(session['status']).toBe('open');
    expect(Number(session['amount_cents'])).toBe(2750);
  });

  it('does nothing while online payments are off', async () => {
    await requestPayment(ORDER_ID, 2750, null);
    expect(await count('payment_sessions')).toBe(0);
  });
});

describe('POST /api/v1/orders/:id/payment-intent', () => {
  it('answers the hosted page of the session', async () => {
    await requestPayment();
    const res = await request(app()).post(`/api/v1/orders/${ORDER_ID}/payment-intent`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ order_id: ORDER_ID, status: 'open', amount_cents: 2750, currency: 'EUR' });
    expect(res.body.redirect_url).toMatch(/^https:\/\/pay\.bp\.localhost\/s\/cs_/);
    expectMatchesOpenApi(res, 'payments', 'postOrdersByIdPaymentIntent');
  });

  it('answers 404 before the session exists and for an id that is not a UUID', async () => {
    expect((await request(app()).post(`/api/v1/orders/${ORDER_ID}/payment-intent`)).status).toBe(404);
    const bad = await request(app()).post('/api/v1/orders/nope/payment-intent');
    expect(bad.status).toBe(404);
    expect(bad.body.error.code).toBe('not_found');
  });
});

describe('POST /api/v1/webhooks/payments/:provider', () => {
  it('records the payment once and announces payment.succeeded with the method', async () => {
    await requestPayment();
    const sessionId = String((await sessionOf())['provider_session_id']);
    const success = event('payment.succeeded', sessionId, { method: 'bizum' });
    const res = await webhook(success);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true });
    expect((await webhook(success)).status).toBe(200);

    const [payments] = await db.pool.query<RowDataPacket[]>('SELECT * FROM payments');
    expect(payments).toHaveLength(1);
    expect(payments[0]?.['method']).toBe('bizum');
    expect(Number(payments[0]?.['amount_cents'])).toBe(2750);
    expect((await sessionOf())['status']).toBe('succeeded');
    expect(await outbox()).toEqual([
      {
        type: 'payment.succeeded',
        data: { payment_id: payments[0]?.['id'], order_id: ORDER_ID, method: 'bizum', amount_cents: 2750 },
      },
    ]);
  });

  it('stores a card paid on the page as card_online and a wallet as wallet', async () => {
    await requestPayment();
    await requestPayment('55555555-5555-4555-8555-555555555555', 900);
    await webhook(event('payment.succeeded', String((await sessionOf())['provider_session_id']), { method: 'card' }));
    const other = await sessionOf('55555555-5555-4555-8555-555555555555');
    await webhook(event('payment.succeeded', String(other['provider_session_id']), { method: 'wallet' }));
    const [rows] = await db.pool.query<RowDataPacket[]>(
      'SELECT method, amount_cents FROM payments ORDER BY amount_cents',
    );
    expect(rows.map((row) => [row['method'], Number(row['amount_cents'])])).toEqual([
      ['wallet', 900],
      ['card_online', 2750],
    ]);
  });

  it('announces payment.failed with the reason and ignores a later success of the same session', async () => {
    await requestPayment();
    const sessionId = String((await sessionOf())['provider_session_id']);
    await webhook(event('payment.failed', sessionId, { reason: 'card_declined' }));
    await webhook(event('payment.succeeded', sessionId, { method: 'card' }));
    expect((await sessionOf())['status']).toBe('failed');
    expect(await count('payments')).toBe(0);
    const session = await sessionOf();
    expect(await outbox()).toEqual([
      { type: 'payment.failed', data: { payment_id: session['id'], order_id: ORDER_ID, reason: 'card_declined' } },
    ]);
  });

  it('stores a success that names no method as card_online', async () => {
    await requestPayment();
    await webhook(event('payment.succeeded', String((await sessionOf())['provider_session_id'])));
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT method FROM payments');
    expect(rows[0]?.['method']).toBe('card_online');
  });

  it('knows no session while online payments are off', async () => {
    const result = await withTransaction(db.pool, (tx) =>
      online(null).onWebhook(tx, {
        id: 'evt_off',
        type: 'payment.succeeded',
        data: { session_id: 'cs_x', amount_cents: 1 },
      }),
    );
    expect(result).toBe('unknown_session');
  });

  it('announces payment.failed without a reason as null', async () => {
    await requestPayment();
    await webhook(event('payment.failed', String((await sessionOf())['provider_session_id'])));
    expect((await outbox())[0]?.data['reason']).toBeNull();
  });

  it('acknowledges refund.succeeded without changing anything', async () => {
    await requestPayment();
    const res = await webhook(event('refund.succeeded', String((await sessionOf())['provider_session_id'])));
    expect(res.status).toBe(200);
    expect(await outbox()).toEqual([]);
  });

  it.each([
    ['a wrong signature', signed('{}')],
    ['a stale signature', undefined, -301],
    ['another secret', 'other'],
  ])('answers 400 bad_signature for %s and changes nothing', async (_name, header, age) => {
    await requestPayment();
    const success = event('payment.succeeded', String((await sessionOf())['provider_session_id']), { method: 'card' });
    const text = JSON.stringify(success);
    let value = header;
    if (age !== undefined) value = signed(text, Math.floor(Date.now() / 1000) + age);
    if (header === 'other') value = signed(text, undefined, 'another-secret');
    const res = await webhook(success, value);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('bad_signature');
    expect(await count('payments')).toBe(0);
    expect(await count('provider_events')).toBe(0);
  });

  it('answers 401 unauthorized without a signature header, before anything else', async () => {
    for (const provider of ['sim', 'stripe']) {
      const res = await request(app())
        .post(`/api/v1/webhooks/payments/${provider}`)
        .set('Content-Type', 'application/json')
        .send('{}');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('unauthorized');
    }
  });

  it('answers 400 validation_error for a signed body that is not a provider event', async () => {
    const res = await webhook({ id: 'evt_x', type: 'payment.exploded' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
  });

  it('answers 404 for a provider that is not configured and for an unknown session', async () => {
    expect((await webhook(event('payment.succeeded', 'cs_x'), undefined, 'stripe')).status).toBe(404);
    expect((await webhook(event('payment.succeeded', 'cs_x'), undefined, 'sim', app(null))).status).toBe(404);
    const unknown = await webhook(event('payment.succeeded', 'cs_unknown', { method: 'card' }));
    expect(unknown.status).toBe(404);
    expect(await count('provider_events')).toBe(0);
  });
});

async function paidOnline(): Promise<string> {
  await requestPayment();
  await webhook(event('payment.succeeded', String((await sessionOf())['provider_session_id']), { method: 'card' }));
  await db.pool.query('DELETE FROM outbox');
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT id FROM payments');
  return String(rows[0]?.['id']);
}

const refund = (paymentId: string, body: object, application = app()) =>
  asStaff(application, 'post', `/api/v1/payments/${paymentId}/refunds`, owner)
    .set('Idempotency-Key', randomUUID())
    .send(body);

describe('refunds of online payments', () => {
  it('refunds part of an online payment through the provider, then the rest', async () => {
    const paymentId = await paidOnline();
    const sessionId = String((await sessionOf())['provider_session_id']);
    const first = await refund(paymentId, { amount_cents: 1000, reason: 'Falta un plato' });
    expect(first.status).toBe(201);
    expect(first.body.method).toBe('card_online');
    expect((await refund(paymentId, { amount_cents: 1750, reason: 'Resto' })).status).toBe(201);
    expect(fake.calls.refund).toEqual([
      { sessionId, amountCents: 1000 },
      { sessionId, amountCents: 1750 },
    ]);
    expect((await refund(paymentId, { amount_cents: 1, reason: 'Más' })).status).toBe(422);
    expect(fake.calls.refund).toHaveLength(2);
  });

  it('answers 502 provider_error and records nothing when the provider refuses', async () => {
    const paymentId = await paidOnline();
    fake.failRefunds();
    const res = await refund(paymentId, { amount_cents: 500, reason: 'Falta un plato' });
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('provider_error');
    expect(await count('refunds')).toBe(0);
    expect(await outbox()).toEqual([]);
  });

  it('answers 409 provider_refund_unavailable for an online payment without a session', async () => {
    const paymentId = randomUUID();
    await db.pool.query(
      `INSERT INTO payments (id, venue_id, order_id, method, amount_cents, change_cents, taken_by, taken_by_name)
       VALUES (?, ?, ?, 'bizum', 900, 0, ?, 'Pago online')`,
      [paymentId, VENUE_ID, ORDER_ID, randomUUID()],
    );
    const res = await refund(paymentId, { amount_cents: 500, reason: 'Falta un plato' });
    expect(res.status).toBe(409);
    expect(fake.calls.refund).toEqual([]);
  });

  it('answers 409 provider_refund_unavailable while online payments are off', async () => {
    const paymentId = await paidOnline();
    const res = await refund(paymentId, { amount_cents: 500, reason: 'Falta un plato' }, app(null));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('provider_refund_unavailable');
  });
});

describe('payment.refund_requested gives an online payment back in full', () => {
  const refundRequested = (paymentId: string, amount = 2750) =>
    withTransaction(db.pool, (tx) =>
      online().refundRequested(tx, VENUE_ID, {
        order_id: ORDER_ID,
        payment_id: paymentId,
        amount_cents: amount,
        reason: 'payment_after_timeout',
      }),
    );

  it('refunds through the provider as the system and announces payment.refunded', async () => {
    const paymentId = await paidOnline();
    await refundRequested(paymentId);
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT * FROM refunds');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.['refunded_by_name']).toBe('Sistema');
    expect(Number(rows[0]?.['amount_cents'])).toBe(2750);
    expect(fake.calls.refund).toHaveLength(1);
    expect((await outbox()).map((entry) => entry.type)).toContain('payment.refunded');
  });

  it('refunds only what is left and does nothing for an unknown or settled payment', async () => {
    const paymentId = await paidOnline();
    await refundRequested(paymentId, 9999);
    await refundRequested(paymentId);
    await refundRequested(randomUUID());
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT amount_cents FROM refunds');
    expect(rows.map((row) => Number(row['amount_cents']))).toEqual([2750]);
  });

  it('fails so the consumer retries when the provider refuses', async () => {
    const paymentId = await paidOnline();
    fake.failRefunds();
    await expect(refundRequested(paymentId)).rejects.toThrow('payments-sim answered 400');
  });
});

describe('payment.refund_requested while online payments are off', () => {
  it('fails so the message is parked instead of lost', async () => {
    await expect(
      withTransaction(db.pool, (tx) =>
        online(null).refundRequested(tx, VENUE_ID, {
          order_id: ORDER_ID,
          payment_id: randomUUID(),
          amount_cents: 100,
          reason: 'payment_after_timeout',
        }),
      ),
    ).rejects.toThrow('Online payments are off');
  });
});
