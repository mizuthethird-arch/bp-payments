import type { createAuth } from '@barpraza/service-kit';
import type { RequestHandler } from 'express';
import { requireCsrf } from './csrf.js';

export interface GuardDeps {
  auth: Pick<ReturnType<typeof createAuth>, 'requireStaff'>;
  staffCookie: string;
  csrfCookie: string;
  csrfAllowedOrigins: readonly string[];
}

export interface Guards {
  /** A staff session with payments.collect. Answers are never cached. */
  collector: RequestHandler;
  /** A staff session with payments.comp, which only the owner has by default. */
  comper: RequestHandler;
  csrf: RequestHandler;
  staffCookie: string;
}

export function createGuards(deps: GuardDeps): Guards {
  const noStore =
    (guard: RequestHandler): RequestHandler =>
    (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      return guard(req, res, next);
    };
  return {
    collector: noStore(deps.auth.requireStaff('payments.collect')),
    comper: noStore(deps.auth.requireStaff('payments.comp')),
    csrf: requireCsrf({ allowedOrigins: deps.csrfAllowedOrigins, cookieName: deps.csrfCookie }),
    staffCookie: deps.staffCookie,
  };
}
