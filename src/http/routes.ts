import type { DbPool } from '@barpraza/service-kit';
import type { Express } from 'express';

/** Registers the service routes. GET /v1/ping reaches the database and answers pong. */
export function registerRoutes(pool: DbPool): (app: Express) => void {
  return (app) => {
    app.get('/v1/ping', async (_req, res) => {
      await pool.query('SELECT 1');
      res.json({ status: 'pong' });
    });
  };
}
