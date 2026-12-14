import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOrderTotalReader } from '../../src/infrastructure/ordering-client.js';

const ORDER_ID = '9f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f';
const LINES = [{ id: '5b0c2f4e-1111-4222-8333-444455556666', name: 'Pulpo', qty: 1, price_cents: 1850 }];
const ANSWER = {
  order_id: ORDER_ID,
  venue_id: '11111111-1111-4111-8111-111111111111',
  status: 'new',
  total_cents: 1850,
  items: LINES,
};
let server: Server | undefined;
let seen: IncomingMessage | undefined;

async function start(handler: (res: ServerResponse) => void): Promise<string> {
  server = createServer((req, res) => {
    seen = req;
    handler(res);
  });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

const send = (status: number, body: unknown) => (res: ServerResponse) => {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
};

const getServiceToken = vi.fn(() => Promise.resolve('service-token'));
const readerOf = (orderingUrl: string, timeoutMs?: number) =>
  createOrderTotalReader({ orderingUrl, getServiceToken, timeoutMs });

afterEach(async () => {
  getServiceToken.mockClear();
  seen = undefined;
  server?.closeAllConnections();
  await new Promise((resolve) => server?.close(resolve));
  server = undefined;
});

describe('createOrderTotalReader', () => {
  it('reads the total and the venue with an orders.total service token', async () => {
    const read = readerOf(await start(send(200, ANSWER)));
    expect(await read(ORDER_ID)).toEqual({ total_cents: 1850, venue_id: ANSWER.venue_id, status: 'new', items: LINES });
    expect(getServiceToken).toHaveBeenCalledWith('orders.total');
    expect(seen?.url).toBe(`/internal/orders/${ORDER_ID}/total`);
    expect(seen?.headers.authorization).toBe('Bearer service-token');
  });

  it('gives null for an unknown order', async () => {
    const read = readerOf(await start(send(404, { error: { code: 'not_found', message: 'Order not found' } })));
    expect(await read(ORDER_ID)).toBeNull();
  });

  it.each([401, 403, 500, 503])('throws on status %i', async (status) => {
    const read = readerOf(await start(send(status, {})));
    await expect(read(ORDER_ID)).rejects.toThrow(String(status));
  });

  it.each([
    ['a missing total', { order_id: ORDER_ID, venue_id: ANSWER.venue_id }],
    ['no lines', { order_id: ORDER_ID, venue_id: ANSWER.venue_id, status: 'new', total_cents: 1850 }],
    ['no status', { order_id: ORDER_ID, venue_id: ANSWER.venue_id, total_cents: 1850, items: LINES }],
    ['a line without a price', { ...ANSWER, items: [{ id: 'x', name: 'Pulpo', qty: 1 }] }],
    ['a negative total', { ...ANSWER, total_cents: -1 }],
    ['a total with decimals', { ...ANSWER, total_cents: 10.5 }],
    ['a venue that is not text', { ...ANSWER, venue_id: 7 }],
    ['no object', 'oops'],
  ])('throws on %s', async (_name, body) => {
    const read = readerOf(await start(send(200, body)));
    await expect(read(ORDER_ID)).rejects.toThrow();
  });

  it('throws when ordering does not answer in time', async () => {
    const read = readerOf(await start(() => undefined), 100);
    await expect(read(ORDER_ID)).rejects.toThrow();
  });

  it('throws when ordering is down', async () => {
    const url = await start(send(200, ANSWER));
    await new Promise((resolve) => server?.close(resolve));
    await expect(readerOf(url)(ORDER_ID)).rejects.toThrow();
  });

  it('throws when no service token can be had', async () => {
    getServiceToken.mockRejectedValueOnce(new Error('identity down'));
    const read = readerOf(await start(send(200, ANSWER)));
    await expect(read(ORDER_ID)).rejects.toThrow('identity down');
  });
});
