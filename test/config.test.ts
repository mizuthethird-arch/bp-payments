import { describe, expect, it } from 'vitest';
import { loadPaymentsConfig } from '../src/config.js';

const base = {
  SERVICE_NAME: 'bp-payments',
  DB_HOST: 'mysql',
  DB_NAME: 'payments',
  DB_USER: 'payments',
  DB_PASSWORD: 'secret',
  RABBITMQ_URL: 'amqp://payments:payments@rabbitmq:5672/bp',
  VALKEY_URL: 'redis://valkey:6379',
  JWKS_URL: 'http://identity:3000/.well-known/jwks.json',
  JWT_ISSUER: 'https://identity.barpraza.test',
  CSRF_ALLOWED_ORIGINS: 'https://bp.localhost, https://admin.localhost',
};

describe('loadPaymentsConfig', () => {
  it('reads the payments settings and splits the allowed origins', () => {
    const config = loadPaymentsConfig(base);
    expect(config.CSRF_ALLOWED_ORIGINS).toEqual(['https://bp.localhost', 'https://admin.localhost']);
    expect(config.STAFF_COOKIE).toBe('__Host-bp_s_at');
  });

  it('refuses a missing JWKS URL', () => {
    expect(() => loadPaymentsConfig({ ...base, JWKS_URL: '' })).toThrow();
  });
});
