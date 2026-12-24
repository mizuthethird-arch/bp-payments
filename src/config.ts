import { loadConfig, type EnvSource } from '@barpraza/service-kit';
import { z } from 'zod';

/** Reads the settings of bp-payments on top of the common ones. */
export function loadPaymentsConfig(source: EnvSource = process.env) {
  return loadConfig(
    {
      VALKEY_URL: z.url(),
      JWKS_URL: z.url(),
      JWT_ISSUER: z.string().min(1),
      IDENTITY_URL: z.url(),
      SERVICE_CLIENT_SECRET: z.string().min(1),
      ORDERING_URL: z.url(),
      STAFF_COOKIE: z.string().min(1).default('__Host-bp_s_at'),
      CSRF_COOKIE: z.string().min(1).default('__Host-bp_csrf'),
      PROVIDER_PAYMENTS: z.enum(['mock', 'real', 'off']).default('mock'),
      PAYMENTS_SIM_URL: z.url().default('http://payments-sim:4010'),
      PAYMENTS_SIM_WEBHOOK_SECRET: z.string().min(1).default('dev-payments-sim-secret'),
      PAYMENTS_RETURN_URL: z.url().default('https://public.bp.localhost'),
      CARD_SETUP_RETURN_URL: z.url().default('https://public.bp.localhost/cuenta?v=tarjetas'),
      RETENTION: z.enum(['on', 'off']).default('off'),
      REMOVED_CARD_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
      CUSTOMER_COOKIE: z.string().min(1).default('__Host-bp_c_at'),
      VENUE_ID: z.string().min(1).default('11111111-1111-1111-1111-111111111111'),
      CSRF_ALLOWED_ORIGINS: z
        .string()
        .min(1)
        .transform((value) => value.split(',').map((origin) => origin.trim())),
    },
    source,
  );
}
