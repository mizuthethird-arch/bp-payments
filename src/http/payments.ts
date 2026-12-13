import { AppError, idempotent, type DbPool } from '@barpraza/service-kit';
import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import type { PaymentsService } from '../application/payments.service.js';
import { MAX_AMOUNT_CENTS } from '../domain/payment.js';
import { actorOf } from './actor.js';
import { refuse, Refusal } from './body.js';
import type { Guards } from './guards.js';

const cents = z.number().int().min(1).max(MAX_AMOUNT_CENTS);
const input = z.strictObject({
  method: z.enum(['cash', 'card_terminal']),
  amount_cents: cents,
  tendered_cents: cents.optional(),
  split_part_id: z.uuid().optional(),
});
const orderId = z.uuid();
const BODY_MESSAGE = `method is cash or card_terminal, amount_cents and tendered_cents are whole cents from 1 to ${String(MAX_AMOUNT_CENTS)}, split_part_id is the id of a split part`;

export interface PaymentRouteDeps {
  pool: DbPool;
  service: PaymentsService;
  guards: Guards;
}

/** Registers recording a cash or card-terminal payment of an order and listing an order's payments (payments.collect). */
export function registerPaymentRoutes(app: Express, { pool, service, guards }: PaymentRouteDeps): void {
  function orderOf(req: Request, res: Response): string | null {
    const parsed = orderId.safeParse(req.params['id']);
    if (parsed.success) return parsed.data;
    refuse(res, 404, 'not_found', 'No such order');
    return null;
  }

  app.get('/api/v1/orders/:id/payments', guards.collector, async (req, res) => {
    const id = orderOf(req, res);
    if (id === null) return;
    res.json(await service.ofOrder(actorOf(req, res, guards.staffCookie).venueId, id));
  });

  const record = idempotent(pool, 'payments.record', async (req, tx) => {
    const body = input.safeParse(req.body);
    if (!body.success) throw new AppError('validation_error', BODY_MESSAGE);
    const actor = actorOf(req, req.res as Response, guards.staffCookie);
    const result = await service.record(tx, actor, String(req.params['id']), body.data);
    if ('invalid' in result) throw new AppError('validation_error', result.invalid);
    if ('refused' in result) throw new Refusal(result.refused.status, result.refused.code, result.refused.message);
    return { status: 201, body: result };
  });

  app.post(
    '/api/v1/orders/:id/payments',
    guards.collector,
    guards.csrf,
    (req, res, next) => {
      if (orderOf(req, res) !== null) next();
    },
    (req, res, next) =>
      record(req, res, (error?: unknown) => {
        if (error instanceof Refusal) refuse(res, error.status, error.code, error.message);
        else next(error);
      }),
  );
}
