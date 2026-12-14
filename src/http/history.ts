import type { createAuth } from '@barpraza/service-kit';
import type { Express } from 'express';
import { z } from 'zod';
import type { HistoryService } from '../application/history.service.js';
import { refuse } from './body.js';

const MAX_LIMIT = 500;
const querySchema = z.object({
  after: z.string().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(MAX_LIMIT),
});

/** GET /internal/payments/history: every payment with its refunds, for a service token with payments.history. */
export function registerHistoryRoutes(
  app: Express,
  history: HistoryService,
  auth: Pick<ReturnType<typeof createAuth>, 'requireService'>,
): void {
  app.get('/internal/payments/history', auth.requireService('payments.history'), async (req, res) => {
    const query = querySchema.safeParse(req.query);
    if (!query.success) {
      refuse(res, 422, 'validation_error', 'limit is 1 to 500 and after is the last cursor');
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json(await history.page(query.data.after ?? null, query.data.limit));
  });
}
