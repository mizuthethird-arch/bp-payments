import type { RequestHandler } from 'express';
import { refuse } from './body.js';
import { claimsOf } from './actor.js';

/** How long after signing in with a PIN a staff member may still do something that moves money back. */
export const PIN_SIGN_IN_MAX_AGE_SECONDS = 300;

/**
 * Refuses with 403 reauth_required when the access token comes from a PIN sign-in issued more than
 * 5 minutes ago, or without an issue time. Other sign-in methods always pass. Run it after requireStaff().
 */
export function requireRecentSignIn(staffCookie: string, now: () => number = Date.now): RequestHandler {
  return (req, res, next) => {
    const { amr, iat } = claimsOf(req, staffCookie);
    const age = typeof iat === 'number' ? now() / 1000 - iat : Infinity;
    if (amr === 'pin' && age > PIN_SIGN_IN_MAX_AGE_SECONDS) {
      refuse(res, 403, 'reauth_required', 'Sign in again with your password to do this');
      return;
    }
    next();
  };
}
