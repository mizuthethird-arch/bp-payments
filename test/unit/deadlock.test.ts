import type { Request, RequestHandler, Response } from 'express';
import { describe, expect, it } from 'vitest';
import { retryOnDeadlock } from '../../src/http/deadlock.js';

const deadlock = Object.assign(new Error('Deadlock found'), { errno: 1213 });
const req = {} as Request;
const res = {} as Response;

/** A handler that fails with each of the given errors in turn and then answers. */
function failing(errors: unknown[]): { handler: RequestHandler; calls: () => number } {
  let calls = 0;
  const handler: RequestHandler = (_req, _res, next) => {
    const error = errors[calls];
    calls += 1;
    next(error);
  };
  return { handler, calls: () => calls };
}

function run(handler: RequestHandler): Promise<unknown> {
  return new Promise((resolve) => {
    retryOnDeadlock(handler)(req, res, (error?: unknown) => {
      resolve(error);
    });
  });
}

describe('retryOnDeadlock', () => {
  it('runs a handler that works once', async () => {
    const { handler, calls } = failing([undefined]);
    expect(await run(handler)).toBeUndefined();
    expect(calls()).toBe(1);
  });

  it('runs the handler again after a deadlock', async () => {
    const { handler, calls } = failing([deadlock, deadlock, undefined]);
    expect(await run(handler)).toBeUndefined();
    expect(calls()).toBe(3);
  });

  it('gives up with the deadlock after 5 tries', async () => {
    const { handler, calls } = failing(Array.from({ length: 9 }, () => deadlock));
    expect(await run(handler)).toBe(deadlock);
    expect(calls()).toBe(5);
  });

  it.each([
    ['another error', new Error('boom')],
    ['another MySQL error', Object.assign(new Error('dup'), { errno: 1062 })],
    ['a value that is not an error', 'text'],
  ])('does not run the handler again for %s', async (_name, error) => {
    const { handler, calls } = failing([error, undefined]);
    expect(await run(handler)).toBe(error);
    expect(calls()).toBe(1);
  });
});
