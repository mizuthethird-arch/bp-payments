import { AppError, withTransaction, type createAuth, type DbPool } from '@barpraza/service-kit';
import type { Express, RequestHandler, Response } from 'express';
import { z } from 'zod';
import type { GiftCardsService } from '../application/gift-cards.service.js';
import type { OnlinePayments } from '../application/online-payments.service.js';
import type { Refused } from '../application/order.js';
import { MAX_AMOUNT_CENTS } from '../domain/payment.js';
import { refuse } from './body.js';

export interface GiftCardRouteDeps {
  pool: DbPool;
  giftCards: GiftCardsService;
  online: OnlinePayments;
  auth: Pick<ReturnType<typeof createAuth>, 'requireService'>;
}

const cents = z.number().int().min(1).max(MAX_AMOUNT_CENTS);
const chargeInput = z.strictObject({ venue_id: z.uuid(), amount_cents: cents });
const saleInput = chargeInput.extend({
  method: z.enum(['cash', 'card_terminal']),
  staff_id: z.string().min(1).max(36),
  staff_name: z.string().min(1).max(120),
});
const paymentInput = z.strictObject({ venue_id: z.uuid(), payment_id: z.uuid(), max_cents: cents });

const refuseCookies: RequestHandler = (req, res, next) => {
  if (req.headers.cookie !== undefined) throw new AppError('forbidden', 'Forbidden');
  res.setHeader('Cache-Control', 'no-store');
  next();
};

/** Reads the id of the path and the body; answers 422 and gives null when one is wrong. */
function read<T>(schema: z.ZodType<T>, id: unknown, body: unknown, res: Response): { id: string; body: T } | null {
  const input = z.object({ id: z.uuid(), body: schema }).safeParse({ id, body });
  if (input.success) return input.data as { id: string; body: T };
  refuse(res, 422, 'validation_error', 'The id or the body does not match the contract');
  return null;
}

const sendRefusal = (res: Response, { refused }: Refused): void =>
  refuse(res, refused.status, refused.code, refused.message);

/** Registers the payment page, the sale and the spending of a gift card, for bp-growth (payments.gift). */
export function registerGiftCardRoutes(app: Express, { pool, giftCards, online, auth }: GiftCardRouteDeps): void {
  const service = [refuseCookies, auth.requireService('payments.gift')];

  app.post('/internal/gift-cards/:id/session', ...service, async (req, res) => {
    const input = read(chargeInput, req.params['id'], req.body, res);
    if (input === null) return;
    const { venue_id, amount_cents } = input.body;
    const result = await withTransaction(pool, (tx) => online.sellGiftCard(tx, venue_id, input.id, amount_cents));
    if ('refused' in result) sendRefusal(res, result);
    else res.status(201).json(result);
  });

  app.post('/internal/gift-cards/:id/sale', ...service, async (req, res) => {
    const input = read(saleInput, req.params['id'], req.body, res);
    if (input === null) return;
    const { venue_id, staff_id, staff_name, method, amount_cents } = input.body;
    const actor = {
      venueId: venue_id,
      staffId: staff_id,
      name: staff_name,
      requestId: req.get('x-request-id') ?? input.id,
    };
    const result = await withTransaction(pool, (tx) => giftCards.sell(tx, actor, input.id, { method, amount_cents }));
    if (result === null) res.status(204).end();
    else sendRefusal(res, result);
  });

  app.post('/internal/orders/:id/gift-payments', ...service, async (req, res) => {
    const input = read(paymentInput, req.params['id'], req.body, res);
    if (input === null) return;
    const { venue_id, payment_id, max_cents } = input.body;
    const result = await withTransaction(pool, (tx) =>
      giftCards.pay(tx, venue_id, input.id, { payment_id, max_cents }),
    );
    if ('refused' in result) sendRefusal(res, result);
    else res.status(201).json(result);
  });
}
