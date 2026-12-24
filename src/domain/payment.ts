export type PaymentMethod = 'cash' | 'card_terminal';

/** The methods paid on the provider page. */
export type OnlineMethod = 'card_online' | 'bizum' | 'wallet';

/** Every method a payment row can hold. */
export type StoredMethod = PaymentMethod | OnlineMethod | 'gift_card';

export function isOnline(method: StoredMethod): boolean {
  return method === 'card_online' || method === 'bizum' || method === 'wallet';
}

export interface PaymentInput {
  method: PaymentMethod;
  amount_cents: number;
  tendered_cents?: number | undefined;
  split_part_id?: string | undefined;
}

export interface Charge {
  method: PaymentMethod | 'gift_card';
  amount_cents: number;
  tendered_cents: number | null;
  change_cents: number;
}

/** The most one payment can record: 10,000 euros. */
export const MAX_AMOUNT_CENTS = 1_000_000;

/**
 * Checks a payment taken at pickup and works out the change. Cash may say what the customer handed over
 * (never less than the amount); the card terminal charges the exact amount, so it takes no tendered amount.
 */
export function toCharge(input: PaymentInput): Charge | { invalid: string } {
  const { method, amount_cents: amount, tendered_cents: tendered } = input;
  if (method === 'card_terminal') {
    if (tendered !== undefined) return { invalid: 'tendered_cents is only for cash' };
    return { method, amount_cents: amount, tendered_cents: null, change_cents: 0 };
  }
  const given = tendered ?? amount;
  if (given < amount) return { invalid: 'tendered_cents cannot be less than amount_cents' };
  return { method, amount_cents: amount, tendered_cents: given, change_cents: given - amount };
}
