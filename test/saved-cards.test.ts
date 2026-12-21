import { createHmac, randomUUID } from 'node:crypto';
import { expectMatchesOpenApi, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import { withTransaction } from '@barpraza/service-kit';
import type { RowDataPacket } from 'mysql2';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSavedCards } from '../src/application/saved-cards.service.js';
import { createPaymentsSim } from '../src/infrastructure/payments-sim.js';
import type { PaymentProvider } from '../src/ports/payment-provider.js';
import { startIdentity, testApp, VENUE_ID, type Identity } from './helpers.js';

const SECRET = 'cards-test-secret';
const ORIGIN = 'https://bp.localhost';
const CSRF = 'csrf-token';
const ANA = '55555555-5555-4555-8555-555555555551';
const LUIS = '55555555-5555-4555-8555-555555555552';
const sim = createPaymentsSim({ url: 'http://sim.invalid', webhookSecret: SECRET });

/** A provider that answers like the simulator, remembers what it was asked and can fail its detaches. */
function fakeProvider() {
  const detached: string[] = [];
  const state = { failDetach: false };
  const provider: PaymentProvider = {
    name: 'sim',
    verifyWebhook: sim.verifyWebhook,
    openSession: () => Promise.reject(new Error('not used')),
    refund: () => Promise.reject(new Error('not used')),
    openSetup: () => {
      const id = `seti_${randomUUID()}`;
      return Promise.resolve({ id, url: `https://pay.bp.localhost/setup/${id}` });
    },
    detachCard: (id) => {
      if (state.failDetach) return Promise.reject(new Error('payments-sim answered 503'));
      detached.push(id);
      return Promise.resolve();
    },
  };
  return { provider, detached, state };
}

let mysql: MysqlHandle;
let db: TestDatabase;
let identity: Identity;
let fake: ReturnType<typeof fakeProvider>;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  identity = await startIdentity();
});

afterAll(async () => {
  await identity.close();
  await db.drop();
  await mysql.stop();
});

beforeEach(async () => {
  for (const table of ['saved_payment_methods', 'card_setups', 'provider_events', 'outbox']) {
    await db.pool.query(`DELETE FROM ${table}`);
  }
  fake = fakeProvider();
});

const app = (provider: PaymentProvider | null = fake.provider) =>
  testApp(identity, db.pool, undefined, undefined, provider);

async function asCustomer(
  method: 'get' | 'post' | 'delete',
  path: string,
  customerId: string,
  application = app(),
  csrf = true,
) {
  const token = await identity.signCustomer(customerId);
  const agent = request(application);
  let call = agent[method](`/api/v1${path}`).set('Cookie', `__Host-bp_c_at=${token}; __Host-bp_csrf=${CSRF}`);
  if (csrf) call = call.set('Origin', ORIGIN).set('X-CSRF-Token', CSRF);
  return call;
}

const signed = (text: string) => {
  const at = Math.floor(Date.now() / 1000);
  return `t=${String(at)},v1=${createHmac('sha256', SECRET)
    .update(`${String(at)}.${text}`)
    .digest('hex')}`;
};

function webhook(event: object, application = app()) {
  const text = JSON.stringify(event);
  return request(application)
    .post('/api/v1/webhooks/payments/sim')
    .set('Content-Type', 'application/json')
    .set('X-Sim-Signature', signed(text))
    .send(text);
}

const setupSucceeded = (setupId: string, card = { id: `pm_${randomUUID()}`, brand: 'visa', last4: '4242' }) => ({
  id: `evt_${randomUUID()}`,
  type: 'setup.succeeded',
  created: Math.floor(Date.now() / 1000),
  data: { setup_id: setupId, payment_method: card },
});

async function providerSetupId(): Promise<string> {
  const [rows] = await db.pool.query<RowDataPacket[]>(
    'SELECT provider_setup_id FROM card_setups ORDER BY created_at DESC LIMIT 1',
  );
  return String(rows[0]?.['provider_setup_id']);
}

/** Saves one card for the customer through the setup route and the webhook. Answers the card id. */
async function saveCard(customerId: string, card?: { id: string; brand: string; last4: string }): Promise<string> {
  await asCustomer('post', '/me/payment-methods/setup', customerId);
  await webhook(setupSucceeded(await providerSetupId(), card));
  const list = await asCustomer('get', '/me/payment-methods', customerId);
  return String((list.body as { payment_methods: { id: string }[] }).payment_methods[0]?.id);
}

async function outbox(type: string): Promise<Record<string, unknown>[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT payload FROM outbox WHERE type = ? ORDER BY id', [type]);
  return rows.map((row) => {
    const payload = typeof row['payload'] === 'string' ? JSON.parse(row['payload']) : row['payload'];
    return (payload as { data: Record<string, unknown> }).data;
  });
}

describe('POST /me/payment-methods/setup', () => {
  it('opens a provider setup page for the signed-in customer', async () => {
    const response = await asCustomer('post', '/me/payment-methods/setup', ANA);
    expect(response.status).toBe(201);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body.redirect_url).toMatch(/^https:\/\/pay\.bp\.localhost\/setup\/seti_/);
    expectMatchesOpenApi(response, 'payments', 'postMePaymentMethodsSetup');
  });

  it('answers 503 when online payments are off', async () => {
    const response = await asCustomer('post', '/me/payment-methods/setup', ANA, app(null));
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe('online_payments_off');
  });

  it('refuses without a customer session', async () => {
    const response = await request(app()).post('/api/v1/me/payment-methods/setup');
    expect(response.status).toBe(401);
  });

  it('refuses a staff token in the customer cookie', async () => {
    const staff = await identity.sign(['payments.collect']);
    const response = await request(app())
      .post('/api/v1/me/payment-methods/setup')
      .set('Cookie', `__Host-bp_c_at=${staff}; __Host-bp_csrf=${CSRF}`)
      .set('Origin', ORIGIN)
      .set('X-CSRF-Token', CSRF);
    expect(response.status).toBe(401);
  });

  it('refuses without the CSRF pair', async () => {
    const response = await asCustomer('post', '/me/payment-methods/setup', ANA, app(), false);
    expect(response.status).toBe(403);
  });
});

describe('setup.succeeded webhook', () => {
  it('stores brand, last 4 and the provider reference and publishes payment_method.saved', async () => {
    await saveCard(ANA, { id: 'pm_ana', brand: 'mastercard', last4: '4444' });
    const list = await asCustomer('get', '/me/payment-methods', ANA);
    expect(list.status).toBe(200);
    expect(list.headers['cache-control']).toBe('no-store');
    expect(list.body.payment_methods).toEqual([
      { id: expect.any(String), brand: 'mastercard', last4: '4444', created_at: expect.any(String) },
    ]);
    expectMatchesOpenApi(list, 'payments', 'getMePaymentMethods');
    expect(await outbox('payment_method.saved')).toEqual([
      { customer_id: ANA, provider_pm_id: 'pm_ana', brand: 'mastercard', last4: '4444' },
    ]);
  });

  it('applies a repeated event once', async () => {
    await asCustomer('post', '/me/payment-methods/setup', ANA);
    const event = setupSucceeded(await providerSetupId());
    expect((await webhook(event)).status).toBe(200);
    expect((await webhook(event)).status).toBe(200);
    expect(await outbox('payment_method.saved')).toHaveLength(1);
  });

  it('saves one card per setup, even for a second event id', async () => {
    await asCustomer('post', '/me/payment-methods/setup', ANA);
    const setupId = await providerSetupId();
    await webhook(setupSucceeded(setupId));
    await webhook(setupSucceeded(setupId));
    expect((await asCustomer('get', '/me/payment-methods', ANA)).body.payment_methods).toHaveLength(1);
  });

  it('keeps a provider reference once across setups', async () => {
    const card = { id: 'pm_same', brand: 'visa', last4: '4242' };
    await saveCard(ANA, card);
    await saveCard(ANA, card);
    expect(await outbox('payment_method.saved')).toHaveLength(1);
  });

  it('answers 404 for a setup payments never opened', async () => {
    expect((await webhook(setupSucceeded('seti_unknown'))).status).toBe(404);
  });

  it('refuses a card event with a full card number', async () => {
    await asCustomer('post', '/me/payment-methods/setup', ANA);
    const event = setupSucceeded(await providerSetupId(), { id: 'pm_1', brand: 'visa', last4: '4242424242424242' });
    expect((await webhook(event)).status).toBe(400);
  });
});

describe('GET /me/payment-methods', () => {
  it('lists only the cards of the signed-in customer, newest first', async () => {
    await saveCard(ANA, { id: 'pm_a1', brand: 'visa', last4: '4242' });
    await saveCard(ANA, { id: 'pm_a2', brand: 'mastercard', last4: '4444' });
    await saveCard(LUIS, { id: 'pm_l1', brand: 'visa', last4: '1111' });
    const list = await asCustomer('get', '/me/payment-methods', ANA);
    expect(list.body.payment_methods.map((card: { last4: string }) => card.last4)).toEqual(['4444', '4242']);
  });

  it('answers an empty list to a customer with no cards', async () => {
    expect((await asCustomer('get', '/me/payment-methods', ANA)).body).toEqual({ payment_methods: [] });
  });

  it('refuses without a customer session', async () => {
    expect((await request(app()).get('/api/v1/me/payment-methods')).status).toBe(401);
  });
});

describe('DELETE /me/payment-methods/{id}', () => {
  it('hides the card, publishes payment_method.removed and detaches it at the provider', async () => {
    const id = await saveCard(ANA, { id: 'pm_gone', brand: 'visa', last4: '4242' });
    const response = await asCustomer('delete', `/me/payment-methods/${id}`, ANA);
    expect(response.status).toBe(204);
    expectMatchesOpenApi(response, 'payments', 'deleteMePaymentMethodsById');
    expect((await asCustomer('get', '/me/payment-methods', ANA)).body.payment_methods).toEqual([]);
    expect(await outbox('payment_method.removed')).toEqual([{ customer_id: ANA, provider_pm_id: 'pm_gone' }]);
    expect(fake.detached).toEqual(['pm_gone']);
  });

  it('answers 404, not 403, for the card of another customer, and keeps it', async () => {
    const id = await saveCard(ANA);
    expect((await asCustomer('delete', `/me/payment-methods/${id}`, LUIS)).status).toBe(404);
    expect((await asCustomer('get', '/me/payment-methods', ANA)).body.payment_methods).toHaveLength(1);
  });

  it('answers 404 for a card removed before and for an id that is not a uuid', async () => {
    const id = await saveCard(ANA);
    await asCustomer('delete', `/me/payment-methods/${id}`, ANA);
    expect((await asCustomer('delete', `/me/payment-methods/${id}`, ANA)).status).toBe(404);
    expect((await asCustomer('delete', '/me/payment-methods/not-a-uuid', ANA)).status).toBe(404);
  });

  it('refuses without the CSRF pair', async () => {
    const id = await saveCard(ANA);
    expect((await asCustomer('delete', `/me/payment-methods/${id}`, ANA, app(), false)).status).toBe(403);
  });

  it('hides the card when the provider detach fails and the job detaches it later', async () => {
    const id = await saveCard(ANA, { id: 'pm_retry', brand: 'visa', last4: '4242' });
    fake.state.failDetach = true;
    expect((await asCustomer('delete', `/me/payment-methods/${id}`, ANA)).status).toBe(204);
    expect((await asCustomer('get', '/me/payment-methods', ANA)).body.payment_methods).toEqual([]);
    const cards = createSavedCards({ pool: db.pool, provider: fake.provider, returnUrl: 'https://x.test' });
    await cards.detachRemoved();
    const [failed] = await db.pool.query<RowDataPacket[]>(
      'SELECT detach_attempts, detached_at FROM saved_payment_methods',
    );
    expect(Number(failed[0]?.['detach_attempts'])).toBe(2);
    expect(failed[0]?.['detached_at']).toBeNull();
    fake.state.failDetach = false;
    await cards.detachRemoved();
    await cards.detachRemoved();
    expect(fake.detached).toEqual(['pm_retry']);
  });
});

describe('erasure of a customer', () => {
  it('hides every card, publishes payment_method.removed for each and leaves other customers alone', async () => {
    await saveCard(ANA, { id: 'pm_e1', brand: 'visa', last4: '4242' });
    await saveCard(ANA, { id: 'pm_e2', brand: 'visa', last4: '1111' });
    await saveCard(LUIS, { id: 'pm_l', brand: 'visa', last4: '2222' });
    const cards = createSavedCards({ pool: db.pool, provider: fake.provider, returnUrl: 'https://x.test' });
    await withTransaction(db.pool, (tx) => cards.eraseCustomer(tx, VENUE_ID, ANA));
    await withTransaction(db.pool, (tx) => cards.eraseCustomer(tx, VENUE_ID, ANA));
    expect((await asCustomer('get', '/me/payment-methods', ANA)).body.payment_methods).toEqual([]);
    expect((await asCustomer('get', '/me/payment-methods', LUIS)).body.payment_methods).toHaveLength(1);
    expect((await outbox('payment_method.removed')).map((data) => data['provider_pm_id']).sort()).toEqual([
      'pm_e1',
      'pm_e2',
    ]);
    await cards.detachRemoved();
    expect(fake.detached.sort()).toEqual(['pm_e1', 'pm_e2']);
  });

  it('never calls a provider when online payments are off', async () => {
    const cards = createSavedCards({ pool: db.pool, provider: null, returnUrl: 'https://x.test' });
    await db.pool.query(
      `INSERT INTO saved_payment_methods (id, venue_id, customer_id, provider, provider_pm_id, brand, last4, removed_at)
       VALUES (UUID(), ?, ?, 'sim', 'pm_off', 'visa', '4242', NOW(3))`,
      [VENUE_ID, ANA],
    );
    await cards.detachRemoved();
    expect(fake.detached).toEqual([]);
  });
});
