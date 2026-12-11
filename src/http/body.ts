import type { Request, Response } from 'express';
import type { z } from 'zod';

/** Answers an error in the shared format, for the statuses service-kit has no code for. */
export function refuse(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: { code, message } });
}

/** The body checked against the schema, or null after answering 422 validation_error. */
export function readBody<T>(req: Request, res: Response, schema: z.ZodType<T>, message: string): T | null {
  const parsed = schema.safeParse(req.body);
  if (parsed.success) return parsed.data;
  refuse(res, 422, 'validation_error', message);
  return null;
}
