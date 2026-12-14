import {
  createAuth,
  createBroker,
  createLogger,
  createPool,
  createRelay,
  createSessionDenylist,
  listenForShutdown,
} from '@barpraza/service-kit';
import { Redis } from 'ioredis';
import { buildApp } from './app.js';
import { createBillService } from './application/bill.service.js';
import { createErasure } from './application/erasure.service.js';
import { createHistoryService } from './application/history.service.js';
import { createPaymentsService } from './application/payments.service.js';
import { createRefundsService } from './application/refunds.service.js';
import { createShiftsService } from './application/shifts.service.js';
import { loadPaymentsConfig } from './config.js';
import { consumeErasure } from './consumers/erasure.js';
import { createOrderTotalReader } from './infrastructure/ordering-client.js';

const config = loadPaymentsConfig();
const logger = createLogger(config.LOG_LEVEL);
const pool = createPool(config);
const broker = createBroker(config.RABBITMQ_URL);
const valkey = new Redis(config.VALKEY_URL, { maxRetriesPerRequest: 1 });
valkey.on('error', (error) => logger.error({ err: error }, 'valkey failed'));
const auth = createAuth({
  jwksUrl: config.JWKS_URL,
  issuer: config.JWT_ISSUER,
  staffCookie: config.STAFF_COOKIE,
  denylist: createSessionDenylist(valkey),
  identityUrl: config.IDENTITY_URL,
  clientId: 'payments',
  clientSecret: config.SERVICE_CLIENT_SECRET,
});
const readOrderTotal = createOrderTotalReader({
  orderingUrl: config.ORDERING_URL,
  getServiceToken: auth.getServiceToken,
});
const relay = createRelay({ pool, broker, onError: (error) => logger.error({ err: error }, 'outbox relay failed') });
relay.start();
const erasure = await consumeErasure({
  broker,
  pool,
  erasure: createErasure(),
  onError: (error) => logger.error({ err: error }, 'erasure failed'),
});

const app = buildApp({
  serviceName: config.SERVICE_NAME,
  pool,
  logger,
  broker,
  payments: createPaymentsService({ pool, readOrderTotal }),
  bills: createBillService({ pool, readOrderTotal }),
  refunds: createRefundsService(),
  shifts: createShiftsService({ pool, now: () => new Date() }),
  history: createHistoryService({ pool }),
  auth,
  staffCookie: config.STAFF_COOKIE,
  csrfCookie: config.CSRF_COOKIE,
  csrfAllowedOrigins: config.CSRF_ALLOWED_ORIGINS,
});
const server = app.listen(config.PORT, () => {
  logger.info({ port: config.PORT }, 'listening');
});
listenForShutdown({
  server,
  pool,
  logger,
  consumers: [relay, erasure, { stop: () => broker.close() }, { stop: async () => valkey.disconnect() }],
});
