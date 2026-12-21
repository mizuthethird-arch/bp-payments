import { randomUUID } from 'node:crypto';
import { withTransaction, type DbPool } from '@barpraza/service-kit';
import type { PoolConnection } from 'mysql2/promise';
import type { PaymentProvider } from '../ports/payment-provider.js';
import {
  cardsToDetach,
  countDetachFailure,
  hideCards,
  insertCard,
  insertSetup,
  listCards,
  lockSetup,
  markDetached,
  markSetupSaved,
  type CardRow,
} from '../infrastructure/cards.repository.js';
import { rememberEvent } from '../infrastructure/sessions.repository.js';
import { outboxOf } from './actor.js';

export interface SetupEvent {
  id: string;
  type: 'setup.succeeded';
  data: { setup_id: string; payment_method: { id: string; brand: string; last4: string } };
}

export interface SavedCard {
  id: string;
  brand: string;
  last4: string;
  created_at: string;
}

export interface SavedCards {
  /** Opens a provider setup page for the customer, or answers null when online payments are off. */
  startSetup(venueId: string, customerId: string): Promise<{ setup_id: string; redirect_url: string } | null>;
  /** Stores the card of a verified setup.succeeded once. Answers 'unknown_session' for a setup payments never opened. */
  onSetupWebhook(tx: PoolConnection, event: SetupEvent): Promise<'applied' | 'unknown_session'>;
  list(venueId: string, customerId: string): Promise<SavedCard[]>;
  /** Hides one card of the customer and asks the provider to detach it. False when the customer has no such card. */
  remove(venueId: string, customerId: string, cardId: string): Promise<boolean>;
  /** Hides every card of a customer who asked for erasure; the detach job removes them at the provider. */
  eraseCustomer(tx: PoolConnection, venueId: string, customerId: string): Promise<void>;
  /** Detaches removed cards at the provider. A failure is counted and tried again on the next run. */
  detachRemoved(limit?: number): Promise<void>;
}

export interface SavedCardsDeps {
  pool: DbPool;
  provider: PaymentProvider | null;
  returnUrl: string;
}

const toSaved = (card: CardRow): SavedCard => ({
  id: card.id,
  brand: card.brand,
  last4: card.last4,
  created_at: card.created_at.toISOString(),
});

/** Cards saved through the provider's setup page. Bar Praza keeps only brand, last 4 and the provider reference. */
export function createSavedCards(deps: SavedCardsDeps): SavedCards {
  const { pool, provider } = deps;

  async function publishRemoved(tx: PoolConnection, cards: CardRow[]): Promise<void> {
    for (const card of cards) {
      await outboxOf(card.venue_id).enqueue(tx, 'payment_method.removed', {
        customer_id: card.customer_id,
        provider_pm_id: card.provider_pm_id,
      });
    }
  }

  async function detach(card: { id: string; provider_pm_id: string }): Promise<void> {
    if (provider === null) return;
    try {
      await provider.detachCard(card.provider_pm_id);
      await markDetached(pool, card.id);
    } catch {
      await countDetachFailure(pool, card.id);
    }
  }

  return {
    async startSetup(venueId, customerId) {
      if (provider === null) return null;
      const opened = await provider.openSetup({ returnUrl: deps.returnUrl });
      const id = randomUUID();
      await insertSetup(pool, {
        id,
        venue_id: venueId,
        customer_id: customerId,
        provider: provider.name,
        provider_setup_id: opened.id,
      });
      return { setup_id: id, redirect_url: opened.url };
    },

    async onSetupWebhook(tx, event) {
      const name = provider?.name ?? '';
      const setup = await lockSetup(tx, name, event.data.setup_id);
      if (setup === null) return 'unknown_session';
      if (!(await rememberEvent(tx, name, event.id))) return 'applied';
      if (setup.status !== 'open') return 'applied';
      const card = event.data.payment_method;
      await markSetupSaved(tx, setup.id);
      const saved = await insertCard(tx, {
        venue_id: setup.venue_id,
        customer_id: setup.customer_id,
        provider: name,
        provider_pm_id: card.id,
        brand: card.brand,
        last4: card.last4,
      });
      if (saved === null) return 'applied';
      await outboxOf(setup.venue_id).enqueue(tx, 'payment_method.saved', {
        customer_id: setup.customer_id,
        provider_pm_id: card.id,
        brand: card.brand,
        last4: card.last4,
      });
      return 'applied';
    },

    async list(venueId, customerId) {
      return (await listCards(pool, venueId, customerId)).map(toSaved);
    },

    async remove(venueId, customerId, cardId) {
      const hidden = await withTransaction(pool, async (tx) => {
        const cards = await hideCards(tx, venueId, customerId, cardId);
        await publishRemoved(tx, cards);
        return cards;
      });
      for (const card of hidden) await detach(card);
      return hidden.length > 0;
    },

    async eraseCustomer(tx, venueId, customerId) {
      await publishRemoved(tx, await hideCards(tx, venueId, customerId, null));
    },

    async detachRemoved(limit = 50) {
      for (const card of await cardsToDetach(pool, limit)) await detach(card);
    },
  };
}
