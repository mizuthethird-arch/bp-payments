import type { Request, RequestHandler, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { createGuards } from '../../src/http/guards.js';

const failure = new Error('no session');

function guardsWith(requireStaff: (permission: string) => RequestHandler) {
  return createGuards({
    auth: { requireStaff } as never,
    staffCookie: '__Host-bp_s_at',
    csrfCookie: '__Host-bp_csrf',
    csrfAllowedOrigins: [],
  });
}

const res = { setHeader: vi.fn() } as unknown as Response;
const req = {} as Request;

describe('guards.refunder', () => {
  it('stops with the error of the session check and never looks at the sign-in age', () => {
    const next = vi.fn();
    guardsWith(() => (_req, _res, done) => {
      done(failure);
    }).refunder(req, res, next);
    expect(next).toHaveBeenCalledExactlyOnceWith(failure);
  });

  it('asks the payments.refund permission and answers without caching', () => {
    const asked: string[] = [];
    const next = vi.fn();
    guardsWith((permission) => {
      asked.push(permission);
      return (_req, _res, done) => {
        done(failure);
      };
    }).refunder(req, res, next);
    expect(asked).toContain('payments.refund');
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });
});
