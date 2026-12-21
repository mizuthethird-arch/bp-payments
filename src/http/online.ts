import { rawBodyOf, withTransaction, type DbPool } from '@barpraza/service-kit';
import type { Express } from 'express';
import { z } from 'zod';
import type { OnlinePayments } from '../application/online-payments.service.js';
import type { SavedCards } from '../application/saved-cards.service.js';
import type { PaymentProvider } from '../ports/payment-provider.js';
import { refuse } from './body.js';

const orderId = z.uuid();
const webhookEvent = z.object({
  id: z.string().min(1).max(100),
  type: z.enum(['payment.succeeded', 'payment.failed', 'refund.succeeded']),
  created: z.number().int(),
  data: z.object({
    session_id: z.string().min(1).max(100),
    amount_cents: z.number().int().min(0),
    currency: z.literal('EUR'),
    method: z.enum(['card', 'bizum', 'wallet']).optional(),
    reason: z.string().max(200).optional(),
  }),
});

const setupEvent = z.object({
  id: z.string().min(1).max(100),
  type: z.literal('setup.succeeded'),
  created: z.number().int(),
  data: z.object({
    setup_id: z.string().min(1).max(100),
    payment_method: z.object({
      id: z.string().min(1).max(100),
      brand: z.string().min(1).max(20),
      last4: z.string().regex(/^[0-9]{4}$/),
    }),
  }),
});

type WebhookPayment = z.infer<typeof webhookEvent>;

export interface OnlineRouteDeps {
  pool: DbPool;
  online: OnlinePayments;
  cards: SavedCards;
  provider: PaymentProvider | null;
}

/** Registers the payment session of an order (public) and the signed webhook of the payment provider. */
export function registerOnlineRoutes(app: Express, { pool, online, cards, provider }: OnlineRouteDeps): void {
  app.post('/api/v1/orders/:id/payment-intent', async (req, res) => {
    const id = String(req.params['id']);
    const session = orderId.safeParse(id).success ? await online.sessionOf(pool, id) : null;
    if (session === null) {
      refuse(res, 404, 'not_found', 'No online payment for this order yet');
      return;
    }
    res.json({
      session_id: session.id,
      order_id: session.order_id,
      status: session.status,
      amount_cents: session.amount_cents,
      currency: 'EUR',
      redirect_url: session.redirect_url,
    });
  });

  app.post('/api/v1/webhooks/payments/:provider', async (req, res) => {
    const signature = req.header('x-sim-signature');
    if (signature === undefined) {
      refuse(res, 401, 'unauthorized', 'The webhook carries no signature');
      return;
    }
    if (provider === null || req.params['provider'] !== provider.name) {
      refuse(res, 404, 'not_found', 'No such payment provider');
      return;
    }
    if (!provider.verifyWebhook(rawBodyOf(req), signature)) {
      refuse(res, 400, 'bad_signature', 'The webhook signature is missing, wrong or too old');
      return;
    }
    const setup = setupEvent.safeParse(req.body);
    const event = webhookEvent.safeParse(req.body);
    const payment = event.success ? event.data : null;
    if (!setup.success && payment === null) {
      refuse(res, 400, 'validation_error', 'The body is not a payment provider event');
      return;
    }
    const result = await withTransaction(pool, (tx) =>
      setup.success ? cards.onSetupWebhook(tx, setup.data) : online.onWebhook(tx, payment as WebhookPayment),
    );
    if (result === 'unknown_session') refuse(res, 404, 'not_found', 'No such payment session');
    else res.json({ received: true });
  });
}
