import { createService, pingBroker, pingDb, type Broker, type DbPool, type createAuth } from '@barpraza/service-kit';
import type { Express } from 'express';
import type { Logger } from 'pino';
import type { HistoryService } from './application/history.service.js';
import type { BillService } from './application/bill.service.js';
import type { PaymentsService } from './application/payments.service.js';
import type { RefundsService } from './application/refunds.service.js';
import type { ShiftsService } from './application/shifts.service.js';
import { registerBillRoutes } from './http/bill.js';
import { createGuards, type GuardDeps } from './http/guards.js';
import { registerHistoryRoutes } from './http/history.js';
import { registerPaymentRoutes } from './http/payments.js';
import { registerOnlineRoutes } from './http/online.js';
import { registerRefundRoutes } from './http/refunds.js';
import type { OnlinePayments } from './application/online-payments.service.js';
import type { PaymentProvider } from './ports/payment-provider.js';
import { registerShiftRoutes } from './http/shifts.js';

export interface AppDeps extends GuardDeps {
  auth: GuardDeps['auth'] & Pick<ReturnType<typeof createAuth>, 'requireService'>;
  serviceName: string;
  pool: DbPool;
  logger: Logger;
  broker: Broker;
  payments: PaymentsService;
  bills: BillService;
  refunds: RefundsService;
  shifts: ShiftsService;
  history: HistoryService;
  online: OnlinePayments;
  provider: PaymentProvider | null;
}

/** Builds bp-payments: the health routes of service-kit (/readyz checks MySQL and RabbitMQ), the payment routes, the bill, split and comp routes, the refund route, the shift routes, the payment history for services, the online payment session and the provider webhook. */
export function buildApp(deps: AppDeps): Express {
  return createService({
    serviceName: deps.serviceName,
    logger: deps.logger,
    ping: () => pingDb(deps.pool),
    pingBroker: () => pingBroker(deps.broker),
    routes: (app) => {
      const guards = createGuards(deps);
      registerPaymentRoutes(app, { pool: deps.pool, service: deps.payments, guards });
      registerBillRoutes(app, { pool: deps.pool, service: deps.bills, guards });
      registerRefundRoutes(app, { pool: deps.pool, service: deps.refunds, guards });
      registerShiftRoutes(app, { pool: deps.pool, service: deps.shifts, guards });
      registerHistoryRoutes(app, deps.history, deps.auth);
      registerOnlineRoutes(app, { pool: deps.pool, online: deps.online, provider: deps.provider });
    },
  });
}
