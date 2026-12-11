import { createLogger, type Broker } from '@barpraza/service-kit';
import { startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';

let mysql: MysqlHandle;
let db: TestDatabase;

const broker = (up: boolean): Broker =>
  ({
    channel: () => (up ? Promise.resolve({ close: () => Promise.resolve() }) : Promise.reject(new Error('down'))),
  }) as unknown as Broker;

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
});
afterAll(async () => {
  await db.drop();
  await mysql.stop();
});

describe('GET /v1/ping on a real MySQL', () => {
  it('answers pong after reaching the database', async () => {
    const app = buildApp('sample', db.pool, createLogger('silent'), broker(true));
    const res = await request(app).get('/v1/ping');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'pong' });
  });

  it('answers /healthz and /readyz', async () => {
    const app = buildApp('sample', db.pool, createLogger('silent'), broker(true));
    expect((await request(app).get('/healthz')).status).toBe(200);
    expect((await request(app).get('/readyz')).status).toBe(200);
  });

  it('answers /readyz 503 and /healthz 200 when RabbitMQ is down', async () => {
    const app = buildApp('sample', db.pool, createLogger('silent'), broker(false));
    expect((await request(app).get('/healthz')).status).toBe(200);
    expect((await request(app).get('/api/health-check')).status).toBe(200);
    expect((await request(app).get('/readyz')).status).toBe(503);
  });

  it('answers 404 in the error format for an unknown route', async () => {
    const app = buildApp('sample', db.pool, createLogger('silent'), broker(true));
    const res = await request(app).get('/v1/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
  });
});
