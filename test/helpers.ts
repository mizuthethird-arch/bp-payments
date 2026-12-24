import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createAuth, createLogger, type Broker, type DbPool } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID } from '@barpraza/testing';
import type { Express } from 'express';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import { buildApp } from '../src/app.js';
import { createBillService } from '../src/application/bill.service.js';
import { createGiftCards } from '../src/application/gift-cards.service.js';
import { createHistoryService } from '../src/application/history.service.js';
import { createPaymentsService, type ReadOrderTotal } from '../src/application/payments.service.js';
import { createRefundsService } from '../src/application/refunds.service.js';
import { createShiftsService } from '../src/application/shifts.service.js';
import { createSavedCards } from '../src/application/saved-cards.service.js';
import { createOnlinePayments } from '../src/application/online-payments.service.js';
import type { PaymentProvider } from '../src/ports/payment-provider.js';

export const ORIGIN = 'https://bp.localhost';
export const CSRF = 'payments-csrf';
export const STAFF_ID = '22222222-2222-4222-8222-222222222222';
export const VENUE_ID = BAR_PRAZA_VENUE_ID;
const ISSUER = 'https://identity.test';

export const broker = {
  channel: () => Promise.resolve({ close: () => Promise.resolve() }),
} as unknown as Broker;

/** A local JWKS server that signs staff tokens shaped like the ones identity issues. */
export async function startIdentity() {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    auth: createAuth({
      jwksUrl: url,
      issuer: ISSUER,
      staffCookie: '__Host-bp_s_at',
      customerCookie: '__Host-bp_c_at',
      denylist: { has: () => Promise.resolve(false) },
    }),
    sign: (permissions: string[], extra: Record<string, unknown> = { stf: STAFF_ID, name: 'Uxía Test' }) =>
      new SignJWT({ venue_id: VENUE_ID, role: 'staff', permissions, ...extra })
        .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
        .setIssuer(ISSUER)
        .setAudience('staff')
        .setSubject('user-1')
        .setExpirationTime('10m')
        .sign(privateKey),
    signCustomer: (sub: string) =>
      new SignJWT({})
        .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
        .setIssuer(ISSUER)
        .setAudience('customer')
        .setSubject(sub)
        .setExpirationTime('10m')
        .sign(privateKey),
    signService: (scope: string, sub = 'reports') =>
      new SignJWT({ scope })
        .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
        .setIssuer(ISSUER)
        .setAudience('service')
        .setSubject(sub)
        .setExpirationTime('10m')
        .sign(privateKey),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export type Identity = Awaited<ReturnType<typeof startIdentity>>;

/** An ordering stand-in where every order is of this venue and big enough for any payment. */
export const anyOrder: ReadOrderTotal = () =>
  Promise.resolve({ total_cents: 1_000_000, venue_id: VENUE_ID, status: 'new', items: [] });

/** The app under test, wired like main.ts. */
export function testApp(
  identity: Identity,
  pool: DbPool,
  readOrderTotal: ReadOrderTotal = anyOrder,
  now: () => Date = () => new Date(),
  provider: PaymentProvider | null = null,
): Express {
  const refunds = createRefundsService({ provider });
  return buildApp({
    serviceName: 'bp-payments',
    pool,
    logger: createLogger('silent'),
    broker,
    payments: createPaymentsService({ pool, readOrderTotal }),
    bills: createBillService({ pool, readOrderTotal }),
    refunds,
    giftCards: createGiftCards({ readOrderTotal, refunds }),
    online: createOnlinePayments({ provider, returnUrl: 'https://bp.localhost' }),
    provider,
    cards: createSavedCards({ pool, provider, returnUrl: 'https://public.bp.localhost/cuenta' }),
    venueId: VENUE_ID,
    shifts: createShiftsService({ pool, now }),
    history: createHistoryService({ pool }),
    auth: identity.auth,
    staffCookie: '__Host-bp_s_at',
    csrfCookie: '__Host-bp_csrf',
    csrfAllowedOrigins: [ORIGIN],
  });
}

/** A request with a staff session and a valid CSRF pair. */
export function asStaff(app: Express, method: 'get' | 'post' | 'delete', path: string, token: string) {
  const agent = request(app);
  return agent[method](path)
    .set('Origin', ORIGIN)
    .set('X-CSRF-Token', CSRF)
    .set('Cookie', `__Host-bp_s_at=${token}; __Host-bp_csrf=${CSRF}`);
}

export const ORDER_ID = '33333333-3333-4333-8333-333333333333';
export const PULPO = { id: '44444444-4444-4444-8444-444444444441', name: 'Pulpo á feira', qty: 1, price_cents: 1900 };
export const VINO = { id: '44444444-4444-4444-8444-444444444442', name: 'Albariño copa', qty: 2, price_cents: 350 };
export const PAN = { id: '44444444-4444-4444-8444-444444444443', name: 'Pan de Cea', qty: 1, price_cents: 150 };

/** An ordering stand-in with one order of this venue: pulpo, two albariños and bread, 27,50 euros. */
export const tableOrder: ReadOrderTotal = (orderId) =>
  Promise.resolve(
    orderId === ORDER_ID ? { total_cents: 2750, venue_id: VENUE_ID, status: 'new', items: [PULPO, VINO, PAN] } : null,
  );

/** Leaves the venue with one open shift and nothing else, so payments can be taken. */
export async function openTestShift(pool: DbPool): Promise<void> {
  await pool.query('DELETE FROM shifts');
  await pool.query(
    `INSERT INTO shifts (id, venue_id, business_date, opened_by, opened_by_name, float_cents)
     VALUES (UUID(), ?, CURDATE(), ?, 'Uxía Test', 0)`,
    [VENUE_ID, STAFF_ID],
  );
}
