import { AppError, idempotent, type DbPool } from '@barpraza/service-kit';
import type { Express, Response } from 'express';
import { z } from 'zod';
import type { RefundsService } from '../application/refunds.service.js';
import { MAX_AMOUNT_CENTS } from '../domain/payment.js';
import { actorOf } from './actor.js';
import { Refusal, refuse } from './body.js';
import { retryOnDeadlock } from './deadlock.js';
import type { Guards } from './guards.js';

const input = z.strictObject({
  amount_cents: z.number().int().min(1).max(MAX_AMOUNT_CENTS),
  reason: z.string().trim().min(3).max(200),
});
const paymentId = z.uuid();
const BODY_MESSAGE = `amount_cents is whole cents from 1 to ${String(MAX_AMOUNT_CENTS)} and reason is 3 to 200 characters`;

export interface RefundRouteDeps {
  pool: DbPool;
  service: RefundsService;
  guards: Guards;
}

/** Registers refunding a cash or card-terminal payment, in full or in part (payments.refund, owner only). */
export function registerRefundRoutes(app: Express, { pool, service, guards }: RefundRouteDeps): void {
  const record = retryOnDeadlock(
    idempotent(pool, 'payments.refund', async (req, tx) => {
      const body = input.safeParse(req.body);
      if (!body.success) throw new AppError('validation_error', BODY_MESSAGE);
      const actor = actorOf(req, req.res as Response, guards.staffCookie);
      const result = await service.refund(tx, actor, String(req.params['id']), body.data);
      if ('refused' in result) throw new Refusal(result.refused.status, result.refused.code, result.refused.message);
      return { status: 201, body: result };
    }),
  );

  app.post(
    '/api/v1/payments/:id/refunds',
    guards.refunder,
    guards.csrf,
    (req, res, next) => {
      if (paymentId.safeParse(req.params['id']).success) next();
      else refuse(res, 404, 'not_found', 'No such payment');
    },
    (req, res, next) =>
      record(req, res, (error?: unknown) => {
        if (error instanceof Refusal) refuse(res, error.status, error.code, error.message);
        else next(error);
      }),
  );
}
