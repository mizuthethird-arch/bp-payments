import { describe, expect, it } from 'vitest';
import { compAmount } from '../../src/domain/comp.js';
import type { BillLine } from '../../src/domain/split.js';

const vermu: BillLine = { id: 'l1', name: 'Vermú', qty: 2, price_cents: 300 };
const pan: BillLine = { id: 'l2', name: 'Pan', qty: 1, price_cents: 150 };
const lines = [vermu, pan];

describe('compAmount', () => {
  it('takes an amount off', () => {
    expect(compAmount({ kind: 'amount', amount_cents: 500 }, 3650, lines, {})).toBe(500);
  });

  it('takes the whole bill off with an amount equal to what is left', () => {
    expect(compAmount({ kind: 'amount', amount_cents: 3650 }, 3650, lines, {})).toBe(3650);
  });

  it('refuses an amount above what is left', () => {
    expect(compAmount({ kind: 'amount', amount_cents: 3651 }, 3650, lines, {})).toEqual({
      invalid: 'The comp is above what is left to pay',
    });
  });

  it('takes a percent of what is left, rounded down', () => {
    expect(compAmount({ kind: 'percent', percent: 10 }, 3655, lines, {})).toBe(365);
  });

  it('takes everything with 100 percent', () => {
    expect(compAmount({ kind: 'percent', percent: 100 }, 3655, lines, {})).toBe(3655);
  });

  it('refuses a percent that comes to less than one cent', () => {
    expect(compAmount({ kind: 'percent', percent: 1 }, 99, lines, {})).toEqual({
      invalid: 'There is nothing to take off',
    });
  });

  it('takes lines off by their price and quantity', () => {
    expect(
      compAmount(
        {
          kind: 'lines',
          lines: [
            { line_id: 'l1', qty: 1 },
            { line_id: 'l2', qty: 1 },
          ],
        },
        3650,
        lines,
        {},
      ),
    ).toBe(450);
  });

  it('adds up the same line named twice', () => {
    const twice = {
      kind: 'lines' as const,
      lines: [
        { line_id: 'l1', qty: 1 },
        { line_id: 'l1', qty: 1 },
      ],
    };
    expect(compAmount(twice, 3650, lines, {})).toBe(600);
  });

  it('refuses a line that is not in the order', () => {
    expect(compAmount({ kind: 'lines', lines: [{ line_id: 'zz', qty: 1 }] }, 3650, lines, {})).toEqual({
      invalid: 'A line is not in the order',
    });
  });

  it('refuses more units than were ordered', () => {
    expect(compAmount({ kind: 'lines', lines: [{ line_id: 'l1', qty: 3 }] }, 3650, lines, {})).toEqual({
      invalid: 'A line has fewer units left than asked',
    });
  });

  it('refuses units that were already comped', () => {
    expect(compAmount({ kind: 'lines', lines: [{ line_id: 'l1', qty: 2 }] }, 3650, lines, { l1: 1 })).toEqual({
      invalid: 'A line has fewer units left than asked',
    });
  });

  it('refuses lines worth more than what is left to pay', () => {
    expect(compAmount({ kind: 'lines', lines: [{ line_id: 'l1', qty: 2 }] }, 500, lines, {})).toEqual({
      invalid: 'The comp is above what is left to pay',
    });
  });

  it('refuses a comp when nothing is left to pay', () => {
    expect(compAmount({ kind: 'amount', amount_cents: 1 }, 0, lines, {})).toEqual({
      invalid: 'The comp is above what is left to pay',
    });
  });

  it('refuses lines that cost nothing', () => {
    const free: BillLine = { id: 'l9', name: 'Tapa', qty: 1, price_cents: 0 };
    expect(compAmount({ kind: 'lines', lines: [{ line_id: 'l9', qty: 1 }] }, 100, [free], {})).toEqual({
      invalid: 'There is nothing to take off',
    });
  });
});
