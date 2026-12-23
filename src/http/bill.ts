import { AppError, idempotent, withTransaction, type createAuth, type DbPool } from '@barpraza/service-kit';
import type { PoolConnection } from 'mysql2/promise';
import type { Express, Request, RequestHandler, Response } from 'express';
import { z } from 'zod';
import type { Actor } from '../application/actor.js';
import type { BillService, CompRequest } from '../application/bill.service.js';
import { actorOf } from './actor.js';
import { Refusal, refuse } from './body.js';
import type { Guards } from './guards.js';

const MAX_CENTS = 1_000_000;
const lineQty = z.strictObject({ line_id: z.uuid(), qty: z.number().int().min(1).max(100) });
const splitInput = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('equal'), people: z.number().int().min(2).max(12) }),
  z.strictObject({
    mode: z.literal('amount'),
    amounts_cents: z.array(z.number().int().min(1).max(MAX_CENTS)).min(2).max(12),
  }),
  z.strictObject({
    mode: z.literal('items'),
    groups: z
      .array(z.strictObject({ label: z.string().min(1).max(40).optional(), lines: z.array(lineQty).min(1) }))
      .min(2)
      .max(12),
  }),
]);
const reason = z.enum(['regular_customer', 'long_wait', 'bar_error', 'staff']);
const compInput = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('lines'), lines: z.array(lineQty).min(1), reason }),
  z.strictObject({ kind: z.literal('percent'), percent: z.number().int().min(1).max(100), reason }),
  z.strictObject({ kind: z.literal('amount'), amount_cents: z.number().int().min(1).max(MAX_CENTS), reason }),
]);
const approvedComp = z.strictObject({
  venue_id: z.guid(),
  staff_id: z.string().min(1).max(36),
  staff_name: z.string().min(1).max(120),
  comp: compInput,
});
const orderId = z.uuid();

export interface BillRouteDeps {
  pool: DbPool;
  service: BillService;
  guards: Guards;
  auth: Pick<ReturnType<typeof createAuth>, 'requireService'>;
}

/** Registers the bill of an order, splitting it and cancelling the split (payments.collect), and comps (payments.comp), also the ones another service had approved. */
export function registerBillRoutes(app: Express, { pool, service, guards, auth }: BillRouteDeps): void {
  const actor = (req: Request, res: Response) => actorOf(req, res, guards.staffCookie);

  function orderOf(req: Request, res: Response): string | null {
    const parsed = orderId.safeParse(req.params['id']);
    if (parsed.success) return parsed.data;
    refuse(res, 404, 'not_found', 'No such order');
    return null;
  }

  const knownOrder: RequestHandler = (req, res, next) => {
    if (orderOf(req, res) !== null) next();
  };

  function toNext(res: Response, next: (error?: unknown) => void) {
    return (error?: unknown) => {
      if (error instanceof Refusal) refuse(res, error.status, error.code, error.message);
      else next(error);
    };
  }

  app.get('/api/v1/orders/:id/bill', guards.collector, async (req, res) => {
    const id = orderOf(req, res);
    if (id === null) return;
    const bill = await service.bill(actor(req, res).venueId, id);
    if ('refused' in bill) refuse(res, bill.refused.status, bill.refused.code, bill.refused.message);
    else res.json(bill);
  });

  const split = idempotent(pool, 'payments.split', async (req, tx) => {
    const body = splitInput.safeParse(req.body);
    if (!body.success)
      throw new AppError(
        'validation_error',
        'Choose equal with people, amount with amounts_cents or items with groups',
      );
    const result = await service.split(tx, actor(req, req.res as Response), String(req.params['id']), body.data);
    if ('invalid' in result) throw new Refusal(422, 'validation_error', result.invalid);
    if ('refused' in result) throw new Refusal(result.refused.status, result.refused.code, result.refused.message);
    return { status: 201, body: result };
  });

  app.post('/api/v1/orders/:id/split', guards.collector, guards.csrf, knownOrder, (req, res, next) =>
    split(req, res, toNext(res, next)),
  );

  app.delete('/api/v1/orders/:id/split', guards.collector, guards.csrf, knownOrder, async (req, res) => {
    const who = actor(req, res);
    const refused = await withTransaction(pool, (tx) => service.cancelSplit(tx, who, String(req.params['id'])));
    if (refused === null) res.status(204).end();
    else refuse(res, refused.refused.status, refused.refused.code, refused.refused.message);
  });

  async function giveComp(tx: PoolConnection, who: Actor, req: Request, input: CompRequest) {
    const result = await service.comp(tx, who, String(req.params['id']), input);
    if ('invalid' in result) throw new Refusal(422, 'validation_error', result.invalid);
    if ('refused' in result) throw new Refusal(result.refused.status, result.refused.code, result.refused.message);
    return { status: 201, body: result };
  }

  const comp = idempotent(pool, 'payments.comp', async (req, tx) => {
    const body = compInput.safeParse(req.body);
    if (!body.success) throw new AppError('validation_error', 'Choose lines, percent or amount, and a reason');
    return giveComp(tx, actor(req, req.res as Response), req, body.data);
  });

  app.post('/api/v1/orders/:id/comps', guards.comper, guards.csrf, knownOrder, (req, res, next) =>
    comp(req, res, toNext(res, next)),
  );

  const internalComp = idempotent(pool, 'payments.comp.approved', async (req, tx) => {
    const body = approvedComp.safeParse(req.body);
    if (!body.success) throw new AppError('validation_error', 'Give the venue, who approved and the comp');
    const { venue_id: venueId, staff_id: staffId, staff_name: name, comp: input } = body.data;
    return giveComp(
      tx,
      { venueId, staffId, name, requestId: String((req as Request & { id?: unknown }).id) },
      req,
      input,
    );
  });

  app.post('/internal/orders/:id/comps', auth.requireService('payments.comp'), knownOrder, (req, res, next) =>
    internalComp(req, res, toNext(res, next)),
  );
}
