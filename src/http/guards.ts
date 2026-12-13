import type { createAuth } from '@barpraza/service-kit';
import type { RequestHandler } from 'express';
import { requireCsrf } from './csrf.js';
import { requireRecentSignIn } from './recent-sign-in.js';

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
  /** A staff session with payments.refund, which only the owner has. A PIN sign-in must be recent. */
  refunder: RequestHandler;
  /** A staff session with shifts.manage, which the owner and the Encargado have. Answers are never cached. */
  shifter: RequestHandler;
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
  const recent = requireRecentSignIn(deps.staffCookie);
  const refunder = deps.auth.requireStaff('payments.refund');
  return {
    refunder: noStore((req, res, next) =>
      refunder(req, res, (error?: unknown) => (error ? next(error) : recent(req, res, next))),
    ),
    collector: noStore(deps.auth.requireStaff('payments.collect')),
    comper: noStore(deps.auth.requireStaff('payments.comp')),
    shifter: noStore(deps.auth.requireStaff('shifts.manage')),
    csrf: requireCsrf({ allowedOrigins: deps.csrfAllowedOrigins, cookieName: deps.csrfCookie }),
    staffCookie: deps.staffCookie,
  };
}
