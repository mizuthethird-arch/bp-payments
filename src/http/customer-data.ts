import type { createAuth, DbPool } from '@barpraza/service-kit';
import type { Express } from 'express';
import { z } from 'zod';
import { readCustomerData } from '../infrastructure/customer-data.repository.js';
import { refuse } from './body.js';

const orderIds = z
  .string()
  .max(20_000)
  .default('')
  .transform((ids) => ids.split(',').filter((id) => id !== ''));

export interface CustomerDataRouteDeps {
  pool: DbPool;
  venueId: string;
  auth: Pick<ReturnType<typeof createAuth>, 'requireService'>;
}

/** GET /internal/customers/{id}/data: what payments keeps about one customer, for a service token with customers.data. */
export function registerCustomerDataRoutes(app: Express, deps: CustomerDataRouteDeps): void {
  app.get('/internal/customers/:id/data', deps.auth.requireService('customers.data'), async (req, res) => {
    const ids = orderIds.safeParse(req.query['order_ids']);
    if (!ids.success) {
      refuse(res, 422, 'validation_error', 'order_ids is a list of ids separated by commas');
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json(await readCustomerData(deps.pool, deps.venueId, String(req.params['id']), ids.data));
  });
}
