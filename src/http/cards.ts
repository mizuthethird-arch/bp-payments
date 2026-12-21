import type { createAuth } from '@barpraza/service-kit';
import type { Express, RequestHandler, Response } from 'express';
import { z } from 'zod';
import type { SavedCards } from '../application/saved-cards.service.js';
import { refuse } from './body.js';

export interface CardRouteDeps {
  cards: SavedCards;
  auth: Pick<ReturnType<typeof createAuth>, 'requireCustomer'>;
  csrf: RequestHandler;
  venueId: string;
}

const cardId = z.uuid();
const customerOf = (res: Response): string => (res.locals.customer as { userId: string }).userId;

/** Registers the saved cards of the signed-in customer: start a setup, list and remove. Answers are never cached. */
export function registerCardRoutes(app: Express, deps: CardRouteDeps): void {
  const noStore: RequestHandler = (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  };
  const signedIn = [noStore, deps.auth.requireCustomer()];

  app.post('/api/v1/me/payment-methods/setup', ...signedIn, deps.csrf, async (_req, res) => {
    const setup = await deps.cards.startSetup(deps.venueId, customerOf(res));
    if (setup === null) {
      refuse(res, 503, 'online_payments_off', 'Online payments are off');
      return;
    }
    res.status(201).json(setup);
  });

  app.get('/api/v1/me/payment-methods', ...signedIn, async (_req, res) => {
    res.json({ payment_methods: await deps.cards.list(deps.venueId, customerOf(res)) });
  });

  app.delete('/api/v1/me/payment-methods/:id', ...signedIn, deps.csrf, async (req, res) => {
    const id = String(req.params['id']);
    const removed = cardId.safeParse(id).success && (await deps.cards.remove(deps.venueId, customerOf(res), id));
    if (!removed) {
      refuse(res, 404, 'not_found', 'No such card');
      return;
    }
    res.status(204).end();
  });
}
