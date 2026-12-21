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
  IDENTITY_URL: 'http://identity:3000',
  SERVICE_CLIENT_SECRET: 'secret',
  ORDERING_URL: 'http://ordering:3000',
};

describe('loadPaymentsConfig', () => {
  it('reads the payments settings and splits the allowed origins', () => {
    const config = loadPaymentsConfig(base);
    expect(config.CSRF_ALLOWED_ORIGINS).toEqual(['https://bp.localhost', 'https://admin.localhost']);
    expect(config.STAFF_COOKIE).toBe('__Host-bp_s_at');
  });

  it('reads where identity and ordering are', () => {
    const config = loadPaymentsConfig(base);
    expect(config.IDENTITY_URL).toBe('http://identity:3000');
    expect(config.ORDERING_URL).toBe('http://ordering:3000');
    expect(config.SERVICE_CLIENT_SECRET).toBe('secret');
  });

  it.each(['IDENTITY_URL', 'SERVICE_CLIENT_SECRET', 'ORDERING_URL'])('refuses a missing %s', (name) => {
    expect(() => loadPaymentsConfig({ ...base, [name]: '' })).toThrow();
  });

  it('refuses a missing JWKS URL', () => {
    expect(() => loadPaymentsConfig({ ...base, JWKS_URL: '' })).toThrow();
  });

  it('uses the payments simulator by default', () => {
    const config = loadPaymentsConfig(base);
    expect(config.PROVIDER_PAYMENTS).toBe('mock');
    expect(config.PAYMENTS_SIM_URL).toBe('http://payments-sim:4010');
    expect(config.PAYMENTS_SIM_WEBHOOK_SECRET).toBe('dev-payments-sim-secret');
    expect(config.PAYMENTS_RETURN_URL).toBe('https://public.bp.localhost');
    expect(config.CARD_SETUP_RETURN_URL).toBe('https://public.bp.localhost/cuenta?v=tarjetas');
  });

  it('takes only mock, real or off as the payments provider', () => {
    expect(loadPaymentsConfig({ ...base, PROVIDER_PAYMENTS: 'off' }).PROVIDER_PAYMENTS).toBe('off');
    expect(() => loadPaymentsConfig({ ...base, PROVIDER_PAYMENTS: 'stripe' })).toThrow();
  });
});
