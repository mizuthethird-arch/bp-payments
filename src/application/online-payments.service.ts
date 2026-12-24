import { randomUUID } from 'node:crypto';
import type { PoolConnection } from 'mysql2/promise';
import type { PaymentProvider } from '../ports/payment-provider.js';
import type { Db } from '../infrastructure/payments.repository.js';
import { insertGiftCardSale } from '../infrastructure/gift-card-sales.repository.js';
import { lockPayment, refundedCents } from '../infrastructure/refunds.repository.js';
import {
  insertSession,
  lockProviderSession,
  rememberEvent,
  sessionOfGiftCard,
  sessionOfOrder,
  settleSession,
  type SessionRow,
} from '../infrastructure/sessions.repository.js';
import { outboxOf, SYSTEM_ACTOR } from './actor.js';
import { refused, type Refused } from './order.js';
import { createRefundsService } from './refunds.service.js';

export interface WebhookEvent {
  id: string;
  type: 'payment.succeeded' | 'payment.failed' | 'refund.succeeded';
  data: {
    session_id: string;
    amount_cents: number;
    method?: 'card' | 'bizum' | 'wallet' | undefined;
    reason?: string | undefined;
  };
}

export interface RefundRequest {
  order_id: string;
  payment_id: string;
  amount_cents: number;
  reason: string;
}

export interface OnlinePayments {
  request(tx: PoolConnection, venueId: string, data: { order_id: string; amount_cents: number }): Promise<void>;
  /** Opens the page that sells a gift card, or answers the one it already has. */
  sellGiftCard(
    tx: PoolConnection,
    venueId: string,
    giftCardId: string,
    amountCents: number,
  ): Promise<{ redirect_url: string } | Refused>;
  sessionOf(db: Db, orderId: string): Promise<SessionRow | null>;
  /** Applies a verified provider event. Answers 'unknown_session' for a session payments never opened. */
  onWebhook(tx: PoolConnection, event: WebhookEvent): Promise<'applied' | 'unknown_session'>;
  refundRequested(tx: PoolConnection, venueId: string, data: RefundRequest): Promise<void>;
}

export interface OnlinePaymentsDeps {
  provider: PaymentProvider | null;
  /** The public site. The provider sends the customer back there, to the page of the order or of the gift card. */
  returnUrl: string;
}

const STORED_METHOD = { card: 'card_online', bizum: 'bizum', wallet: 'wallet' } as const;

/**
 * Online payments on the provider page: one session per order, opened when ordering asks for it.
 * Only a verified webhook marks a session succeeded or failed; each provider event id is applied once.
 */
export function createOnlinePayments(deps: OnlinePaymentsDeps): OnlinePayments {
  const { provider } = deps;
  const refunds = createRefundsService({ provider });

  async function open(
    tx: PoolConnection,
    pages: PaymentProvider,
    session: Pick<SessionRow, 'venue_id' | 'order_id' | 'purpose' | 'amount_cents'>,
    page: string,
  ): Promise<string> {
    const returnUrl = `${deps.returnUrl.replace(/\/$/, '')}/${page}?id=${encodeURIComponent(session.order_id)}`;
    const opened = await pages.openSession({ amountCents: session.amount_cents, returnUrl });
    await insertSession(tx, {
      ...session,
      id: randomUUID(),
      provider: pages.name,
      provider_session_id: opened.id,
      redirect_url: opened.url,
    });
    return opened.url;
  }

  async function sold(tx: PoolConnection, session: SessionRow, event: WebhookEvent): Promise<void> {
    const saleId = randomUUID();
    await insertGiftCardSale(tx, {
      id: saleId,
      venue_id: session.venue_id,
      gift_card_id: session.order_id,
      method: STORED_METHOD[event.data.method ?? 'card'],
      amount_cents: session.amount_cents,
      sold_by: SYSTEM_ACTOR.staffId,
      sold_by_name: 'Pago online',
    });
    await settleSession(tx, session.id, 'succeeded', saleId);
    await outboxOf(session.venue_id).enqueue(tx, 'gift_card.paid', {
      gift_card_id: session.order_id,
      payment_id: saleId,
      amount_cents: session.amount_cents,
    });
  }

  async function succeed(tx: PoolConnection, session: SessionRow, event: WebhookEvent): Promise<void> {
    const paymentId = randomUUID();
    const method = STORED_METHOD[event.data.method ?? 'card'];
    await tx.query(
      `INSERT INTO payments (id, venue_id, order_id, method, amount_cents, tendered_cents, change_cents, taken_by, taken_by_name)
       VALUES (?, ?, ?, ?, ?, NULL, 0, ?, ?)`,
      [
        paymentId,
        session.venue_id,
        session.order_id,
        method,
        session.amount_cents,
        SYSTEM_ACTOR.staffId,
        'Pago online',
      ],
    );
    await settleSession(tx, session.id, 'succeeded', paymentId);
    await outboxOf(session.venue_id).enqueue(tx, 'payment.succeeded', {
      payment_id: paymentId,
      order_id: session.order_id,
      method,
      amount_cents: session.amount_cents,
    });
  }

  async function fail(tx: PoolConnection, session: SessionRow, event: WebhookEvent): Promise<void> {
    await settleSession(tx, session.id, 'failed', null);
    if (session.purpose === 'gift_card') return;
    await outboxOf(session.venue_id).enqueue(tx, 'payment.failed', {
      payment_id: session.id,
      order_id: session.order_id,
      reason: event.data.reason ?? null,
    });
  }

  return {
    async request(tx, venueId, data) {
      if (provider === null) return;
      if ((await sessionOfOrder(tx, data.order_id)) !== null) return;
      const { order_id, amount_cents } = data;
      await open(tx, provider, { venue_id: venueId, order_id, purpose: 'order', amount_cents }, 'pedido');
    },

    async sellGiftCard(tx, venueId, giftCardId, amount_cents) {
      if (provider === null) return refused(503, 'online_payments_off', 'Online payments are off');
      const session = await sessionOfGiftCard(tx, giftCardId);
      if (session !== null) return { redirect_url: session.redirect_url };
      try {
        const card = { venue_id: venueId, order_id: giftCardId, purpose: 'gift_card', amount_cents } as const;
        return { redirect_url: await open(tx, provider, card, 'tarjeta-regalo') };
      } catch (error) {
        return refused(502, 'provider_error', `The payment page did not open: ${(error as Error).message}`);
      }
    },

    sessionOf: sessionOfOrder,

    async onWebhook(tx, event) {
      const name = provider?.name ?? '';
      const session = await lockProviderSession(tx, name, event.data.session_id);
      if (session === null) return 'unknown_session';
      if (!(await rememberEvent(tx, name, event.id))) return 'applied';
      if (session.status !== 'open' || event.type === 'refund.succeeded') return 'applied';
      if (event.type === 'payment.failed') await fail(tx, session, event);
      else if (session.purpose === 'gift_card') await sold(tx, session, event);
      else await succeed(tx, session, event);
      return 'applied';
    },

    async refundRequested(tx, venueId, data) {
      const payment = await lockPayment(tx, venueId, data.payment_id);
      if (provider === null && payment?.method !== 'gift_card') throw new Error('Online payments are off');
      if (payment === null) return;
      const left = payment.amount_cents - (await refundedCents(tx, payment.id));
      if (left <= 0) return;
      const result = await refunds.refund(tx, { ...SYSTEM_ACTOR, venueId }, payment.id, {
        amount_cents: Math.min(left, data.amount_cents),
        reason: data.reason,
      });
      if ('refused' in result) throw new Error(result.refused.message);
    },
  };
}
