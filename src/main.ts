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
import { createGiftCards } from './application/gift-cards.service.js';
import { createHistoryService } from './application/history.service.js';
import { createPaymentsService } from './application/payments.service.js';
import { createRefundsService } from './application/refunds.service.js';
import { forgetRemovedCards } from './application/retention.js';
import { createShiftsService } from './application/shifts.service.js';
import { loadPaymentsConfig } from './config.js';
import { consumeErasure } from './consumers/erasure.js';
import { consumeOnline } from './consumers/online.js';
import { createOnlinePayments } from './application/online-payments.service.js';
import { createSavedCards } from './application/saved-cards.service.js';
import { startDailyJob } from './infrastructure/daily-job.js';
import { providerFor } from './infrastructure/providers.js';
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
  customerCookie: config.CUSTOMER_COOKIE,
  denylist: createSessionDenylist(valkey),
  identityUrl: config.IDENTITY_URL,
  clientId: 'payments',
  clientSecret: config.SERVICE_CLIENT_SECRET,
});
const readOrderTotal = createOrderTotalReader({
  orderingUrl: config.ORDERING_URL,
  getServiceToken: auth.getServiceToken,
});
const provider = providerFor(config);
const online = createOnlinePayments({ provider, returnUrl: config.PAYMENTS_RETURN_URL });
const refunds = createRefundsService({ provider });
const giftCards = createGiftCards({ readOrderTotal, refunds });
const cards = createSavedCards({ pool, provider, returnUrl: config.CARD_SETUP_RETURN_URL });
const detachJob = setInterval(() => {
  cards.detachRemoved().catch((error: unknown) => logger.error({ err: error }, 'card detach job failed'));
}, 60_000);
detachJob.unref();
const retention = startDailyJob({
  name: 'retention',
  isOn: config.RETENTION === 'on',
  logger,
  run: () => forgetRemovedCards(pool, config.REMOVED_CARD_RETENTION_DAYS),
});
const relay = createRelay({ pool, broker, onError: (error) => logger.error({ err: error }, 'outbox relay failed') });
relay.start();
const erasure = await consumeErasure({
  broker,
  pool,
  erasure: createErasure(cards),
  onError: (error) => logger.error({ err: error }, 'erasure failed'),
});

const onlineEvents = await consumeOnline({
  broker,
  pool,
  online,
  giftCards,
  onError: (error) => logger.error({ err: error }, 'online payment event failed'),
});

const app = buildApp({
  serviceName: config.SERVICE_NAME,
  pool,
  logger,
  broker,
  payments: createPaymentsService({ pool, readOrderTotal }),
  bills: createBillService({ pool, readOrderTotal }),
  refunds,
  online,
  giftCards,
  provider,
  cards,
  venueId: config.VENUE_ID,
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
  consumers: [
    relay,
    erasure,
    onlineEvents,
    { stop: () => Promise.resolve(clearInterval(detachJob)) },
    retention,
    { stop: () => broker.close() },
    { stop: async () => valkey.disconnect() },
  ],
});
