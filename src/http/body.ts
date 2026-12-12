import type { Response } from 'express';

/** Answers an error in the shared format, for the statuses service-kit has no code for. */
export function refuse(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: { code, message } });
}

/** A refusal that is thrown inside a transaction, so nothing is recorded and no Idempotency-Key is kept. */
export class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
