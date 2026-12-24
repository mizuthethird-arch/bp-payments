import { createService, pingBroker, pingDb, type Broker, type DbPool, type createAuth } from '@barpraza/service-kit';
import type { Express } from 'express';
import type { Logger } from 'pino';
import type { GiftCardsService } from './application/gift-cards.service.js';
import type { HistoryService } from './application/history.service.js';
import type { BillService } from './application/bill.service.js';
import type { PaymentsService } from './application/payments.service.js';
import type { RefundsService } from './application/refunds.service.js';
import type { ShiftsService } from './application/shifts.service.js';
import { registerCustomerDataRoutes } from './http/customer-data.js';
import { registerBillRoutes } from './http/bill.js';
import { createGuards, type GuardDeps } from './http/guards.js';
import { registerGiftCardRoutes } from './http/gift-cards.js';
import { registerHistoryRoutes } from './http/history.js';
import { registerPaymentRoutes } from './http/payments.js';
import { registerOnlineRoutes } from './http/online.js';
import { registerRefundRoutes } from './http/refunds.js';
import type { OnlinePayments } from './application/online-payments.service.js';
import type { PaymentProvider } from './ports/payment-provider.js';
import type { SavedCards } from './application/saved-cards.service.js';
import { registerCardRoutes } from './http/cards.js';
import { registerShiftRoutes } from './http/shifts.js';

export interface AppDeps extends GuardDeps {
  auth: GuardDeps['auth'] & Pick<ReturnType<typeof createAuth>, 'requireService' | 'requireCustomer'>;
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
  giftCards: GiftCardsService;
  provider: PaymentProvider | null;
  cards: SavedCards;
  venueId: string;
}

/** Builds bp-payments: the health routes of service-kit (/readyz checks MySQL and RabbitMQ), the payment routes, the bill, split and comp routes, the refund route, the shift routes, the payment history and the data of a customer for services, the online payment session, the provider webhook, the saved cards of a customer and the money of the gift cards. */
export function buildApp(deps: AppDeps): Express {
  return createService({
    serviceName: deps.serviceName,
    logger: deps.logger,
    ping: () => pingDb(deps.pool),
    pingBroker: () => pingBroker(deps.broker),
    routes: (app) => {
      const guards = createGuards(deps);
      registerPaymentRoutes(app, { pool: deps.pool, service: deps.payments, guards });
      registerBillRoutes(app, { pool: deps.pool, service: deps.bills, guards, auth: deps.auth });
      registerRefundRoutes(app, { pool: deps.pool, service: deps.refunds, guards });
      registerShiftRoutes(app, { pool: deps.pool, service: deps.shifts, guards });
      registerHistoryRoutes(app, deps.history, deps.auth);
      registerCustomerDataRoutes(app, deps);
      registerOnlineRoutes(app, { pool: deps.pool, online: deps.online, cards: deps.cards, provider: deps.provider });
      registerGiftCardRoutes(app, deps);
      registerCardRoutes(app, { cards: deps.cards, auth: deps.auth, csrf: guards.csrf, venueId: deps.venueId });
    },
  });
}
