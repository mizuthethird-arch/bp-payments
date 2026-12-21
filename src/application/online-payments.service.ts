import { randomUUID } from 'node:crypto';
import type { PoolConnection } from 'mysql2/promise';
import type { PaymentProvider } from '../ports/payment-provider.js';
import type { Db } from '../infrastructure/payments.repository.js';
import { lockPayment, refundedCents } from '../infrastructure/refunds.repository.js';
import {
  insertSession,
  lockProviderSession,
  rememberEvent,
  sessionOfOrder,
  settleSession,
  type SessionRow,
} from '../infrastructure/sessions.repository.js';
import { outboxOf, SYSTEM_ACTOR } from './actor.js';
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
  sessionOf(db: Db, orderId: string): Promise<SessionRow | null>;
  /** Applies a verified provider event. Answers 'unknown_session' for a session payments never opened. */
  onWebhook(tx: PoolConnection, event: WebhookEvent): Promise<'applied' | 'unknown_session'>;
  refundRequested(tx: PoolConnection, venueId: string, data: RefundRequest): Promise<void>;
}

export interface OnlinePaymentsDeps {
  provider: PaymentProvider | null;
  /** The public site. The provider sends the customer back to the tracking page of the order there. */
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
      const returnUrl = `${deps.returnUrl.replace(/\/$/, '')}/pedido?id=${encodeURIComponent(data.order_id)}`;
      const opened = await provider.openSession({ amountCents: data.amount_cents, returnUrl });
      await insertSession(tx, {
        id: randomUUID(),
        venue_id: venueId,
        order_id: data.order_id,
        provider: provider.name,
        provider_session_id: opened.id,
        redirect_url: opened.url,
        amount_cents: data.amount_cents,
      });
    },

    sessionOf: sessionOfOrder,

    async onWebhook(tx, event) {
      const name = provider?.name ?? '';
      const session = await lockProviderSession(tx, name, event.data.session_id);
      if (session === null) return 'unknown_session';
      if (!(await rememberEvent(tx, name, event.id))) return 'applied';
      if (session.status !== 'open' || event.type === 'refund.succeeded') return 'applied';
      if (event.type === 'payment.succeeded') await succeed(tx, session, event);
      else await fail(tx, session, event);
      return 'applied';
    },

    async refundRequested(tx, venueId, data) {
      if (provider === null) throw new Error('Online payments are off');
      const payment = await lockPayment(tx, venueId, data.payment_id);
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
