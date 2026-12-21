import type { PaymentProvider } from '../ports/payment-provider.js';
import { createPaymentsSim } from './payments-sim.js';

export interface ProviderSettings {
  PROVIDER_PAYMENTS: 'mock' | 'real' | 'off';
  PAYMENTS_SIM_URL: string;
  PAYMENTS_SIM_WEBHOOK_SECRET: string;
}

/** Picks the payment provider from PROVIDER_PAYMENTS: the simulator, none, or a real one (not configured yet). */
export function providerFor(settings: ProviderSettings): PaymentProvider | null {
  if (settings.PROVIDER_PAYMENTS === 'off') return null;
  if (settings.PROVIDER_PAYMENTS === 'real') throw new Error('PROVIDER_PAYMENTS=real is not configured');
  return createPaymentsSim({ url: settings.PAYMENTS_SIM_URL, webhookSecret: settings.PAYMENTS_SIM_WEBHOOK_SECRET });
}
