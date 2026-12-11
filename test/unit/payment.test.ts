import { describe, expect, it } from 'vitest';
import { toCharge } from '../../src/domain/payment.js';

describe('toCharge', () => {
  it('gives the change of a cash payment', () => {
    expect(toCharge({ method: 'cash', amount_cents: 1250, tendered_cents: 2000 })).toEqual({
      method: 'cash',
      amount_cents: 1250,
      tendered_cents: 2000,
      change_cents: 750,
    });
  });

  it('takes exact cash when no tendered amount is given', () => {
    expect(toCharge({ method: 'cash', amount_cents: 900 })).toMatchObject({ tendered_cents: 900, change_cents: 0 });
  });

  it('refuses cash below the amount', () => {
    expect(toCharge({ method: 'cash', amount_cents: 900, tendered_cents: 899 })).toEqual({
      invalid: 'tendered_cents cannot be less than amount_cents',
    });
  });

  it('charges the exact amount on the card terminal', () => {
    expect(toCharge({ method: 'card_terminal', amount_cents: 1800 })).toEqual({
      method: 'card_terminal',
      amount_cents: 1800,
      tendered_cents: null,
      change_cents: 0,
    });
  });

  it('refuses a tendered amount on the card terminal', () => {
    expect(toCharge({ method: 'card_terminal', amount_cents: 1800, tendered_cents: 2000 })).toEqual({
      invalid: 'tendered_cents is only for cash',
    });
  });
});
