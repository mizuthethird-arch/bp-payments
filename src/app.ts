import { createService, pingBroker, pingDb, type Broker, type DbPool } from '@barpraza/service-kit';
import type { Express } from 'express';
import type { Logger } from 'pino';
import { registerRoutes } from './http/routes.js';

/** Builds the Express app of the service: health routes from service-kit (/readyz checks MySQL and RabbitMQ) plus the service routes. */
export function buildApp(serviceName: string, pool: DbPool, logger: Logger, broker: Broker): Express {
  return createService({
    serviceName,
    logger,
    ping: () => pingDb(pool),
    pingBroker: () => pingBroker(broker),
    routes: registerRoutes(pool),
  });
}
