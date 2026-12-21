import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPaymentsSim } from '../../src/infrastructure/payments-sim.js';
import { providerFor } from '../../src/infrastructure/providers.js';

const SECRET = 'test-secret';
const NOW = 1_800_000_000;
const sim = createPaymentsSim({ url: 'http://sim:4010', webhookSecret: SECRET, now: () => NOW });
const body = '{"id":"evt_1","type":"payment.succeeded"}';
const sign = (text: string, at = NOW, secret = SECRET) =>
  `t=${String(at)},v1=${createHmac('sha256', secret)
    .update(`${String(at)}.${text}`)
    .digest('hex')}`;

const answer = (status: number, json: unknown) =>
  vi.fn().mockResolvedValue({ ok: status < 300, status, json: () => Promise.resolve(json) });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('payments-sim webhook signature', () => {
  it('accepts a signature made with the secret over the exact body', () => {
    expect(sim.verifyWebhook(body, sign(body))).toBe(true);
  });

  it('accepts a timestamp up to 5 minutes away', () => {
    expect(sim.verifyWebhook(body, sign(body, NOW - 300))).toBe(true);
    expect(sim.verifyWebhook(body, sign(body, NOW + 300))).toBe(true);
  });

  it.each([
    ['a stale timestamp', sign(body, NOW - 301)],
    ['a timestamp from the future', sign(body, NOW + 301)],
    ['another secret', sign(body, NOW, 'other')],
    ['a changed body', sign(`${body} `)],
    ['no header', undefined],
    ['a malformed header', 'v1=abc'],
    ['a short digest', `t=${String(NOW)},v1=abc`],
    ['a timestamp that is not a number', 't=soon,v1=' + 'a'.repeat(64)],
  ])('refuses %s', (_name, header) => {
    expect(sim.verifyWebhook(body, header)).toBe(false);
  });
});

describe('payments-sim sessions and refunds', () => {
  it('opens a session in EUR cents and answers its id and page', async () => {
    const fetch = answer(201, { id: 'cs_1', url: 'https://pay.bp.localhost/s/cs_1' });
    vi.stubGlobal('fetch', fetch);
    await expect(sim.openSession({ amountCents: 1250, returnUrl: 'https://bp.localhost/pedido/1' })).resolves.toEqual({
      id: 'cs_1',
      url: 'https://pay.bp.localhost/s/cs_1',
    });
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://sim:4010/v1/checkout-sessions');
    expect(JSON.parse(String(init.body))).toEqual({
      amount_cents: 1250,
      currency: 'EUR',
      return_url: 'https://bp.localhost/pedido/1',
    });
  });

  it('refunds part of a session with an idempotency key', async () => {
    const fetch = answer(201, { id: 're_1' });
    vi.stubGlobal('fetch', fetch);
    await expect(sim.refund({ sessionId: 'cs_1', amountCents: 500, idempotencyKey: 'k-1' })).resolves.toEqual({
      id: 're_1',
    });
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://sim:4010/v1/refunds');
    expect((init.headers as Record<string, string>)['idempotency-key']).toBe('k-1');
    expect(JSON.parse(String(init.body))).toEqual({ session_id: 'cs_1', amount_cents: 500 });
  });

  it('fails when the simulator does not answer 2xx', async () => {
    vi.stubGlobal('fetch', answer(400, { error: { code: 'bad_request' } }));
    await expect(sim.refund({ sessionId: 'cs_1', amountCents: 500, idempotencyKey: 'k' })).rejects.toThrow(
      'payments-sim answered 400',
    );
    await expect(sim.openSession({ amountCents: 1 })).rejects.toThrow('payments-sim answered 400');
  });
});

describe('providerFor', () => {
  const settings = { PAYMENTS_SIM_URL: 'http://sim:4010', PAYMENTS_SIM_WEBHOOK_SECRET: SECRET };

  it('uses the simulator for mock', () => {
    expect(providerFor({ ...settings, PROVIDER_PAYMENTS: 'mock' })?.name).toBe('sim');
  });

  it('has no provider when online payments are off', () => {
    expect(providerFor({ ...settings, PROVIDER_PAYMENTS: 'off' })).toBeNull();
  });

  it('stops at startup for a real provider that is not configured', () => {
    expect(() => providerFor({ ...settings, PROVIDER_PAYMENTS: 'real' })).toThrow(
      'PROVIDER_PAYMENTS=real is not configured',
    );
  });

  it('signs time with the clock by default', () => {
    const live = createPaymentsSim({ url: 'http://sim', webhookSecret: SECRET });
    expect(live.verifyWebhook(body, sign(body, Math.floor(Date.now() / 1000)))).toBe(true);
  });
});

describe('payments-sim saved cards', () => {
  it('opens a setup session with the return url', async () => {
    const fetchMock = answer(201, { id: 'seti_1', url: 'https://pay/setup/seti_1', status: 'open' });
    vi.stubGlobal('fetch', fetchMock);
    expect(await sim.openSetup({ returnUrl: 'https://bp/cuenta' })).toEqual({
      id: 'seti_1',
      url: 'https://pay/setup/seti_1',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://sim:4010/v1/setup-sessions',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ return_url: 'https://bp/cuenta' }) }),
    );
  });

  it('detaches a card by its reference', async () => {
    const fetchMock = answer(200, {});
    vi.stubGlobal('fetch', fetchMock);
    await sim.detachCard('pm_1/x');
    expect(fetchMock).toHaveBeenCalledWith('http://sim:4010/v1/payment-methods/pm_1%2Fx', { method: 'DELETE' });
  });

  it('counts a card the simulator no longer knows as detached', async () => {
    vi.stubGlobal('fetch', answer(404, {}));
    await expect(sim.detachCard('pm_gone')).resolves.toBeUndefined();
  });

  it('fails when the simulator cannot detach', async () => {
    vi.stubGlobal('fetch', answer(503, {}));
    await expect(sim.detachCard('pm_1')).rejects.toThrow('payments-sim answered 503');
  });
});
