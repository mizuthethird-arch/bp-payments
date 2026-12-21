import { createHmac, timingSafeEqual } from 'node:crypto';
import type { PaymentProvider } from '../ports/payment-provider.js';

const TOLERANCE_SECONDS = 300;
const HEADER = /^t=(\d+),v1=([0-9a-f]{64})$/;

export interface PaymentsSimSettings {
  url: string;
  webhookSecret: string;
  now?: () => number;
}

async function post(url: string, body: object, headers: Record<string, string> = {}): Promise<unknown> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`payments-sim answered ${String(response.status)}`);
  return response.json();
}

/** The payments simulator of bp-platform: sessions, refunds and webhooks signed with HMAC-SHA256 over "<t>.<body>". */
export function createPaymentsSim(settings: PaymentsSimSettings): PaymentProvider {
  const now = settings.now ?? ((): number => Math.floor(Date.now() / 1000));

  return {
    name: 'sim',

    async openSession({ amountCents, returnUrl }) {
      const body = {
        amount_cents: amountCents,
        currency: 'EUR',
        ...(returnUrl === undefined ? {} : { return_url: returnUrl }),
      };
      const session = (await post(`${settings.url}/v1/checkout-sessions`, body)) as { id: string; url: string };
      return { id: session.id, url: session.url };
    },

    async refund({ sessionId, amountCents, idempotencyKey }) {
      const done = (await post(
        `${settings.url}/v1/refunds`,
        { session_id: sessionId, amount_cents: amountCents },
        { 'idempotency-key': idempotencyKey },
      )) as { id: string };
      return { id: done.id };
    },

    async openSetup({ returnUrl }) {
      const setup = (await post(`${settings.url}/v1/setup-sessions`, { return_url: returnUrl })) as {
        id: string;
        url: string;
      };
      return { id: setup.id, url: setup.url };
    },

    async detachCard(providerCardId) {
      const response = await fetch(`${settings.url}/v1/payment-methods/${encodeURIComponent(providerCardId)}`, {
        method: 'DELETE',
      });
      if (!response.ok && response.status !== 404) {
        throw new Error(`payments-sim answered ${String(response.status)}`);
      }
    },

    verifyWebhook(rawBody, signature) {
      const match = HEADER.exec(signature ?? '');
      if (match === null) return false;
      const timestamp = Number(match[1]);
      if (Math.abs(now() - timestamp) > TOLERANCE_SECONDS) return false;
      const expected = createHmac('sha256', settings.webhookSecret)
        .update(`${String(timestamp)}.${rawBody}`)
        .digest();
      return timingSafeEqual(expected, Buffer.from(String(match[2]), 'hex'));
    },
  };
}
