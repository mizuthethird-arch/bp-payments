import { createHmac, randomUUID } from 'node:crypto';
import { withTransaction } from '@barpraza/service-kit';
import { expectMatchesOpenApi, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGiftCards } from '../src/application/gift-cards.service.js';
import { createOnlinePayments } from '../src/application/online-payments.service.js';
import type { ReadOrderTotal } from '../src/application/payments.service.js';
import { createRefundsService } from '../src/application/refunds.service.js';
import { createPaymentsSim } from '../src/infrastructure/payments-sim.js';
import type { PaymentProvider } from '../src/ports/payment-provider.js';
import {
  asStaff,
  openTestShift,
  ORDER_ID,
  STAFF_ID,
  startIdentity,
  tableOrder,
  testApp,
  VENUE_ID,
  type Identity,
} from './helpers.js';

const SECRET = 'gift-test-secret';
const CARD = '77777777-7777-4777-8777-777777777777';

let mysql: MysqlHandle;
let db: TestDatabase;
let identity: Identity;
let staff: string;
const openSession = vi.fn<PaymentProvider['openSession']>();
const notUsed = () => Promise.reject(new Error('not used'));
const provider: PaymentProvider = {
  name: 'sim',
  verifyWebhook: createPaymentsSim({ url: 'http://sim.invalid', webhookSecret: SECRET }).verifyWebhook,
  openSession,
  refund: notUsed,
  openSetup: notUsed,
  detachCard: notUsed,
};

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  identity = await startIdentity();
  staff = await identity.sign(['payments.collect', 'payments.refund', 'shifts.manage']);
});
afterAll(async () => {
  await identity.close();
  await db.drop();
  await mysql.stop();
});
beforeEach(async () => {
  const tables = ['refunds', 'payment_sessions', 'payments', 'gift_card_sales', 'provider_events', 'outbox', 'comps'];
  for (const table of tables) await db.pool.query(`DELETE FROM ${table}`);
  await db.pool.query('DELETE FROM bill_splits');
  await openTestShift(db.pool);
  openSession
    .mockReset()
    .mockImplementation(() => Promise.resolve({ id: `cs_${randomUUID()}`, url: 'https://pay.bp.localhost/s/1' }));
});

const app = (pages: PaymentProvider | null = provider, readOrder: ReadOrderTotal = tableOrder) =>
  testApp(identity, db.pool, readOrder, undefined, pages);
const post = async (path: string, body: object, application = app(), scope = 'payments.gift') =>
  request(application)
    .post(path)
    .set('Authorization', `Bearer ${await identity.signService(scope, 'growth')}`)
    .send({ venue_id: VENUE_ID, ...body });
const openPage = (application = app(), id = CARD) =>
  post(`/internal/gift-cards/${id}/session`, { amount_cents: 3000 }, application);
const sale = { amount_cents: 3000, method: 'cash', staff_id: STAFF_ID, staff_name: 'Uxía Test' };
const sell = (body: object = {}) => post(`/internal/gift-cards/${CARD}/sale`, { ...sale, ...body });
const pay = (max_cents: number, payment_id: string = randomUUID(), application = app(), id = ORDER_ID) =>
  post(`/internal/orders/${id}/gift-payments`, { payment_id, max_cents }, application);
const code = (res: { status: number; body: { error?: { code: string } } }) => [res.status, res.body.error?.code];

async function events(type: string): Promise<Record<string, unknown>[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT payload FROM outbox WHERE type = ?', [type]);
  return rows.map((row) => (row['payload'] as { data: Record<string, unknown> }).data);
}

async function webhook(type: string, id = `evt_${randomUUID()}`) {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT provider_session_id FROM payment_sessions');
  const at = String(Math.floor(Date.now() / 1000));
  const text = JSON.stringify({
    id,
    type,
    created: Number(at),
    data: {
      session_id: rows[0]?.['provider_session_id'] as string,
      amount_cents: 3000,
      currency: 'EUR',
      method: 'bizum',
    },
  });
  const signature = createHmac('sha256', SECRET).update(`${at}.${text}`).digest('hex');
  return request(app())
    .post('/api/v1/webhooks/payments/sim')
    .set('Content-Type', 'application/json')
    .set('X-Sim-Signature', `t=${at},v1=${signature}`)
    .send(text);
}

describe('the payment page of a gift card', () => {
  it('opens once per card and comes back to the page of the card', async () => {
    const res = await openPage();
    expect(res.status).toBe(201);
    expectMatchesOpenApi(res, 'payments', 'postInternalGiftCardsByIdSession');
    expect((await openPage()).body).toEqual(res.body);
    expect(openSession).toHaveBeenCalledOnce();
    expect(openSession).toHaveBeenCalledWith({
      amountCents: 3000,
      returnUrl: `https://bp.localhost/tarjeta-regalo?id=${CARD}`,
    });
  });

  it('publishes gift_card.paid once, and only for a succeeded webhook', async () => {
    await openPage();
    expect(await events('gift_card.paid')).toEqual([]);
    expect((await webhook('payment.succeeded', 'evt_1')).status).toBe(200);
    await webhook('payment.succeeded', 'evt_1');
    await webhook('payment.succeeded', 'evt_2');
    const paid = await events('gift_card.paid');
    expect(paid).toEqual([{ gift_card_id: CARD, payment_id: expect.any(String), amount_cents: 3000 }]);
    expect(await events('payment.succeeded')).toEqual([]);
    const [sales] = await db.pool.query<RowDataPacket[]>('SELECT method, amount_cents FROM gift_card_sales');
    expect(sales).toEqual([{ method: 'bizum', amount_cents: 3000 }]);
  });

  it('publishes nothing for a failed payment', async () => {
    await openPage();
    await webhook('payment.failed');
    const [rows] = await db.pool.query<RowDataPacket[]>('SELECT type FROM outbox');
    expect(rows).toEqual([]);
  });

  it('is not the payment of an order', async () => {
    await openPage();
    expect((await request(app()).post(`/api/v1/orders/${CARD}/payment-intent`)).status).toBe(404);
  });

  it('answers 503 with online payments off and 502 when the provider fails', async () => {
    const off = await openPage(app(null));
    expect(code(off)).toEqual([503, 'online_payments_off']);
    openSession.mockRejectedValueOnce(new Error('down'));
    const failed = await openPage();
    expect(code(failed)).toEqual([502, 'provider_error']);
    for (const res of [off, failed]) expectMatchesOpenApi(res, 'payments', 'postInternalGiftCardsByIdSession');
    expect((await openPage()).status).toBe(201);
  });
});

describe('a gift card sold at the bar', () => {
  const shift = async () =>
    (await asStaff(app(), 'get', '/api/v1/shifts/current', staff)).body.shift as {
      expected_cash_cents: number;
      totals: { cash_cents: number; card_terminal_cents: number };
    };

  it('counts once in the open shift, by its method', async () => {
    expect((await sell()).status).toBe(204);
    expect((await sell()).status).toBe(204);
    expect(await shift()).toMatchObject({ expected_cash_cents: 3000, totals: { cash_cents: 3000 } });
    await post(`/internal/gift-cards/${randomUUID()}/sale`, { ...sale, method: 'card_terminal', amount_cents: 500 });
    expect((await shift()).totals).toMatchObject({ cash_cents: 3000, card_terminal_cents: 500 });
    expect((await events('audit.entry')).length).toBe(2);
  });

  it('needs an open shift', async () => {
    await db.pool.query('DELETE FROM shifts');
    const res = await sell();
    expect(code(res)).toEqual([409, 'no_open_shift']);
    expectMatchesOpenApi(res, 'payments', 'postInternalGiftCardsByIdSale');
  });
});

describe('an order paid with a gift card', () => {
  it('takes at most what is left to pay and says what remains', async () => {
    const first = await pay(2000);
    expect(first.status).toBe(201);
    expectMatchesOpenApi(first, 'payments', 'postInternalOrdersByIdGiftPayments');
    expect(first.body).toMatchObject({ amount_cents: 2000, left_to_pay_cents: 750 });
    expect((await pay(2000)).body).toMatchObject({ amount_cents: 750, left_to_pay_cents: 0 });
    expect(code(await pay(2000))).toEqual([409, 'nothing_to_pay']);
    expect((await events('payment.succeeded')).map(({ method }) => method)).toEqual(['gift_card', 'gift_card']);
  });

  it('pays once for the same payment_id', async () => {
    const id = randomUUID();
    const first = await pay(2000, id);
    expect((await pay(2000, id)).body).toEqual(first.body);
    expect(await events('payment.succeeded')).toHaveLength(1);
  });

  it('never pays more than the order when two cards arrive together', async () => {
    const answers = await Promise.all([pay(2750), pay(2750)]);
    expect(answers.map(({ status }) => status).sort()).toEqual([201, 409]);
  });

  it('leaves the rest for cash and stays out of the shift', async () => {
    await pay(2000);
    const cash = await asStaff(app(), 'post', `/api/v1/orders/${ORDER_ID}/payments`, staff)
      .set('Idempotency-Key', randomUUID())
      .send({ method: 'cash', amount_cents: 750 });
    expect(cash.status).toBe(201);
    const shift = await asStaff(app(), 'get', '/api/v1/shifts/current', staff);
    expect(shift.body.shift.totals.cash_cents).toBe(750);
  });

  it('is refused while the order is paid online or split, and for a wrong or cancelled order', async () => {
    const online = createOnlinePayments({ provider, returnUrl: 'https://bp.localhost' });
    await withTransaction(db.pool, (tx) => online.request(tx, VENUE_ID, { order_id: ORDER_ID, amount_cents: 2750 }));
    expect(code(await pay(2000))).toEqual([409, 'nothing_to_pay']);
    await db.pool.query('DELETE FROM payment_sessions');
    await asStaff(app(), 'post', `/api/v1/orders/${ORDER_ID}/split`, staff)
      .set('Idempotency-Key', randomUUID())
      .send({ mode: 'equal', people: 2 });
    expect(code(await pay(2000))).toEqual([409, 'split_open']);
    expect(code(await pay(2000, randomUUID(), app(), randomUUID()))).toEqual([404, 'not_found']);
    const cancelled = app(provider, () =>
      Promise.resolve({ total_cents: 2750, venue_id: VENUE_ID, status: 'cancelled', items: [] }),
    );
    expect(code(await pay(2000, randomUUID(), cancelled))).toEqual([409, 'order_cancelled']);
    const down = app(provider, () => Promise.reject(new Error('down')));
    expect(code(await pay(2000, randomUUID(), down))).toEqual([503, 'order_total_unavailable']);
    expect(await events('payment.succeeded')).toEqual([]);
  });

  it('gives the money back to the cards when the order is cancelled, once, without the provider', async () => {
    await pay(2000);
    await asStaff(app(), 'post', `/api/v1/orders/${ORDER_ID}/payments`, staff)
      .set('Idempotency-Key', randomUUID())
      .send({ method: 'cash', amount_cents: 750 });
    const giftCards = createGiftCards({
      readOrderTotal: tableOrder,
      refunds: createRefundsService({ provider: null }),
    });
    const cancel = () => withTransaction(db.pool, (tx) => giftCards.returnToCards(tx, VENUE_ID, ORDER_ID));
    await cancel();
    await cancel();
    expect(await events('payment.refunded')).toMatchObject([{ method: 'gift_card', amount_cents: 2000 }]);
  });

  it('is retried when a refund is refused', async () => {
    await pay(2000);
    const refund = () => Promise.resolve({ refused: { status: 500, code: 'x', message: 'no refund' } });
    const giftCards = createGiftCards({ readOrderTotal: tableOrder, refunds: { refund } });
    await expect(withTransaction(db.pool, (tx) => giftCards.returnToCards(tx, VENUE_ID, ORDER_ID))).rejects.toThrow(
      'no refund',
    );
  });

  it('is refunded on request also with online payments off', async () => {
    const { body } = await pay(2000);
    const online = createOnlinePayments({ provider: null, returnUrl: 'https://bp.localhost' });
    await withTransaction(db.pool, (tx) =>
      online.refundRequested(tx, VENUE_ID, {
        order_id: ORDER_ID,
        payment_id: body.payment_id as string,
        amount_cents: 2000,
        reason: 'payment_after_cancel',
      }),
    );
    expect(await events('payment.refunded')).toHaveLength(1);
  });
});

describe('who may move the money of gift cards', () => {
  const routes = [
    [`/internal/gift-cards/${CARD}/session`, { amount_cents: 3000 }],
    [`/internal/gift-cards/${CARD}/sale`, sale],
    [`/internal/orders/${ORDER_ID}/gift-payments`, { payment_id: randomUUID(), max_cents: 100 }],
  ] as const;

  it.each(routes)('%s needs a payments.gift token and refuses cookies and wrong bodies', async (path, body) => {
    expect((await request(app()).post(path).send(body)).status).toBe(401);
    expect((await post(path, body, app(), 'payments.history')).status).toBe(403);
    expect((await asStaff(app(), 'post', path, staff).send(body)).status).toBe(403);
    expect(code(await post(path, { ...body, extra: 1 }))).toEqual([422, 'validation_error']);
    expect(code(await post(path.replace(/[0-9a-f-]{36}/, 'nope'), body))).toEqual([422, 'validation_error']);
  });
});
