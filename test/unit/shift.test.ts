import { describe, expect, it } from 'vitest';
import { differenceOf, expectedCashOf, needsNote } from '../../src/domain/shift.js';

describe('expectedCashOf', () => {
  it('is the float plus the cash payments minus the cash refunds', () => {
    expect(expectedCashOf({ float_cents: 10000, cash_cents: 5000, cash_refunded_cents: 700 })).toBe(14300);
  });

  it('is the float when nothing was taken', () => {
    expect(expectedCashOf({ float_cents: 10000, cash_cents: 0, cash_refunded_cents: 0 })).toBe(10000);
  });

  it('can go below zero when more cash was refunded than is in the till', () => {
    expect(expectedCashOf({ float_cents: 0, cash_cents: 100, cash_refunded_cents: 300 })).toBe(-200);
  });
});

describe('differenceOf', () => {
  it('is negative for a shortage, positive for an overage and zero when it matches', () => {
    expect(differenceOf(9000, 9500)).toBe(-500);
    expect(differenceOf(9800, 9500)).toBe(300);
    expect(differenceOf(9500, 9500)).toBe(0);
  });
});

describe('needsNote', () => {
  it('asks for a note only when the difference is not zero', () => {
    expect(needsNote(0)).toBe(false);
    expect(needsNote(-1)).toBe(true);
    expect(needsNote(1)).toBe(true);
  });
});
