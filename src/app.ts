import { createService, pingBroker, pingDb, type Broker, type DbPool } from '@barpraza/service-kit';
import type { Express } from 'express';
import type { Logger } from 'pino';
import type { PaymentsService } from './application/payments.service.js';
import { createGuards, type GuardDeps } from './http/guards.js';
import { registerPaymentRoutes } from './http/payments.js';

export interface AppDeps extends GuardDeps {
  serviceName: string;
  pool: DbPool;
  logger: Logger;
  broker: Broker;
  payments: PaymentsService;
}

/** Builds bp-payments: the health routes of service-kit (/readyz checks MySQL and RabbitMQ) and the payment routes. */
export function buildApp(deps: AppDeps): Express {
  return createService({
    serviceName: deps.serviceName,
    logger: deps.logger,
    ping: () => pingDb(deps.pool),
    pingBroker: () => pingBroker(deps.broker),
    routes: (app) => {
      registerPaymentRoutes(app, { pool: deps.pool, service: deps.payments, guards: createGuards(deps) });
    },
  });
}
