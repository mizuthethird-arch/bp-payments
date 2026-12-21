import { createAuth, createLogger, type DbPool } from '@barpraza/service-kit';
import {
  checkPermissionMatrix,
  permissionCases,
  routesMissingFromContract,
  startTestJwks,
  type TestJwks,
} from '@barpraza/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createBillService } from '../src/application/bill.service.js';
import { createHistoryService } from '../src/application/history.service.js';
import { createPaymentsService } from '../src/application/payments.service.js';
import { createRefundsService } from '../src/application/refunds.service.js';
import { createShiftsService } from '../src/application/shifts.service.js';
import { createOnlinePayments } from '../src/application/online-payments.service.js';
import { anyOrder, broker, ORIGIN } from './helpers.js';

const pool = { query: () => Promise.resolve([[{ ok: 1 }], []]) } as unknown as DbPool;

let jwks: TestJwks;
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  jwks = await startTestJwks();
  app = buildApp({
    serviceName: 'bp-payments',
    pool,
    logger: createLogger('silent'),
    broker,
    payments: createPaymentsService({ pool, readOrderTotal: anyOrder }),
    bills: createBillService({ pool, readOrderTotal: anyOrder }),
    refunds: createRefundsService({ provider: null }),
    online: createOnlinePayments({ provider: null, returnUrl: ORIGIN }),
    provider: null,
    shifts: createShiftsService({ pool, now: () => new Date() }),
    history: createHistoryService({ pool }),
    auth: createAuth({ jwksUrl: `${jwks.url}/jwks`, issuer: jwks.issuer }),
    staffCookie: 'bp_staff',
    csrfCookie: 'bp_csrf',
    csrfAllowedOrigins: [ORIGIN],
  });
});
afterAll(() => jwks.close());

describe('permission matrix generated from payments.yaml', () => {
  it('has cases for the guarded routes', () => {
    expect(permissionCases('payments').length).toBeGreaterThan(0);
  });

  it('refuses every caller the contract does not allow', async () => {
    expect(await checkPermissionMatrix(app, 'payments', jwks)).toEqual([]);
  });

  it('registers no route the contract does not declare', () => {
    expect(routesMissingFromContract(app, 'payments')).toEqual([]);
  });
});
