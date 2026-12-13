import { AppError, idempotent, type DbPool } from '@barpraza/service-kit';
import type { Express, RequestHandler, Response } from 'express';
import { z } from 'zod';
import type { ShiftsService } from '../application/shifts.service.js';
import { MAX_COUNTED_CENTS, MAX_FLOAT_CENTS } from '../domain/shift.js';
import { actorOf } from './actor.js';
import { Refusal, refuse } from './body.js';
import { retryOnDeadlock } from './deadlock.js';
import type { Guards } from './guards.js';

const openInput = z.strictObject({ float_cents: z.number().int().min(0).max(MAX_FLOAT_CENTS) });
const closeInput = z.strictObject({
  counted_cash_cents: z.number().int().min(0).max(MAX_COUNTED_CENTS),
  note: z.string().trim().min(3).max(200).optional(),
});
const shiftId = z.uuid();
const OPEN_MESSAGE = `float_cents is whole cents from 0 to ${String(MAX_FLOAT_CENTS)}`;
const CLOSE_MESSAGE = `counted_cash_cents is whole cents from 0 to ${String(MAX_COUNTED_CENTS)} and note is 3 to 200 characters`;

export interface ShiftRouteDeps {
  pool: DbPool;
  service: ShiftsService;
  guards: Guards;
}

/** Registers the current shift, opening a shift with a float and closing it with the cash counted (shifts.manage). */
export function registerShiftRoutes(app: Express, { pool, service, guards }: ShiftRouteDeps): void {
  const answer =
    (handler: RequestHandler): RequestHandler =>
    (req, res, next) =>
      handler(req, res, (error?: unknown) => {
        if (error instanceof Refusal) refuse(res, error.status, error.code, error.message);
        else next(error);
      });

  app.get('/api/v1/shifts/current', guards.shifter, async (req, res) => {
    res.json(await service.current(actorOf(req, res, guards.staffCookie).venueId));
  });

  const open = retryOnDeadlock(
    idempotent(pool, 'payments.shift.open', async (req, tx) => {
      const body = openInput.safeParse(req.body);
      if (!body.success) throw new AppError('validation_error', OPEN_MESSAGE);
      const result = await service.open(tx, actorOf(req, req.res as Response, guards.staffCookie), body.data);
      if ('refused' in result) throw new Refusal(result.refused.status, result.refused.code, result.refused.message);
      return { status: 201, body: result };
    }),
  );
  app.post('/api/v1/shifts', guards.shifter, guards.csrf, answer(open));

  const close = retryOnDeadlock(
    idempotent(pool, 'payments.shift.close', async (req, tx) => {
      const body = closeInput.safeParse(req.body);
      if (!body.success) throw new AppError('validation_error', CLOSE_MESSAGE);
      const actor = actorOf(req, req.res as Response, guards.staffCookie);
      const result = await service.close(tx, actor, String(req.params['id']), body.data);
      if ('refused' in result) throw new Refusal(result.refused.status, result.refused.code, result.refused.message);
      return { status: 200, body: result };
    }),
  );
  app.post(
    '/api/v1/shifts/:id/close',
    guards.shifter,
    guards.csrf,
    (req, res, next) => {
      if (shiftId.safeParse(req.params['id']).success) next();
      else refuse(res, 404, 'not_found', 'No such shift');
    },
    answer(close),
  );
}
