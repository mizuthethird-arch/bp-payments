import { describe, expect, it } from 'vitest';
import { amountParts, equalParts, itemParts, type BillLine } from '../../src/domain/split.js';

const pulpo: BillLine = { id: 'l1', name: 'Pulpo', qty: 1, price_cents: 1900 };
const vino: BillLine = { id: 'l2', name: 'Albariño', qty: 2, price_cents: 350 };
const pan: BillLine = { id: 'l3', name: 'Pan', qty: 1, price_cents: 150 };

describe('equalParts', () => {
  it('splits exactly when the division has no rest', () => {
    expect(equalParts(3600, 4)).toEqual([900, 900, 900, 900]);
  });

  it('gives the first part the cents left over by the division', () => {
    expect(equalParts(3650, 4)).toEqual([914, 912, 912, 912]);
  });

  it('always adds up to what is left', () => {
    for (const due of [1, 7, 99, 3650, 123457]) {
      for (const people of [2, 3, 5, 12]) {
        const parts = equalParts(due, people);
        if ('invalid' in parts) continue;
        expect(parts.reduce((sum, part) => sum + part, 0)).toBe(due);
        expect(parts).toHaveLength(people);
      }
    }
  });

  it('refuses when there is nothing left to pay', () => {
    expect(equalParts(0, 2)).toEqual({ invalid: 'There is nothing left to pay' });
  });

  it('refuses parts of less than one cent', () => {
    expect(equalParts(3, 4)).toEqual({ invalid: 'Each part needs at least 1 cent' });
  });
});

describe('amountParts', () => {
  it('takes parts that add up to what is left', () => {
    expect(amountParts(3650, [2000, 1650])).toEqual([2000, 1650]);
  });

  it('refuses parts that fall short', () => {
    expect(amountParts(3650, [2000, 1600])).toEqual({ invalid: 'The parts must add up to what is left to pay' });
  });

  it('refuses parts that go over', () => {
    expect(amountParts(3650, [2000, 1700])).toEqual({ invalid: 'The parts must add up to what is left to pay' });
  });

  it('refuses when there is nothing left to pay', () => {
    expect(amountParts(0, [1, 1])).toEqual({ invalid: 'There is nothing left to pay' });
  });
});

describe('itemParts', () => {
  const lines = [pulpo, vino, pan];
  const groups = [
    {
      label: 'Cuenta A',
      lines: [
        { line_id: 'l1', qty: 1 },
        { line_id: 'l2', qty: 1 },
      ],
    },
    {
      lines: [
        { line_id: 'l2', qty: 1 },
        { line_id: 'l3', qty: 1 },
      ],
    },
  ];

  it('builds one part per group from the lines it holds', () => {
    expect(itemParts(lines, groups, 2750, true)).toEqual([
      { label: 'Cuenta A', amount_cents: 2250, lines: groups[0]?.lines },
      { label: null, amount_cents: 500, lines: groups[1]?.lines },
    ]);
  });

  it('refuses an order that already has payments or comps', () => {
    expect(itemParts(lines, groups, 2750, false)).toEqual({
      invalid: 'Items can only be split on an order with no payments or comps',
    });
  });

  it('refuses a line that is not in the order', () => {
    const bad = [{ lines: [{ line_id: 'zz', qty: 1 }] }, { lines: [{ line_id: 'l1', qty: 1 }] }];
    expect(itemParts(lines, bad, 2750, true)).toEqual({ invalid: 'A line is not in the order' });
  });

  it('refuses a line that is not fully assigned', () => {
    const short = [
      { lines: [{ line_id: 'l1', qty: 1 }] },
      {
        lines: [
          { line_id: 'l2', qty: 1 },
          { line_id: 'l3', qty: 1 },
        ],
      },
    ];
    expect(itemParts(lines, short, 2750, true)).toEqual({ invalid: 'Every line must be assigned once' });
  });

  it('refuses a line assigned more times than it was ordered', () => {
    const over = [
      {
        lines: [
          { line_id: 'l1', qty: 1 },
          { line_id: 'l2', qty: 2 },
        ],
      },
      {
        lines: [
          { line_id: 'l2', qty: 1 },
          { line_id: 'l3', qty: 1 },
        ],
      },
    ];
    expect(itemParts(lines, over, 2750, true)).toEqual({ invalid: 'Every line must be assigned once' });
  });

  it('refuses lines that do not add up to what is left', () => {
    expect(itemParts(lines, groups, 2700, true)).toEqual({ invalid: 'The lines do not add up to the order total' });
  });

  it('refuses a group that costs nothing', () => {
    const free: BillLine = { id: 'l4', name: 'Tapa de la casa', qty: 1, price_cents: 0 };
    const parts = itemParts(
      [pulpo, free],
      [{ lines: [{ line_id: 'l1', qty: 1 }] }, { lines: [{ line_id: 'l4', qty: 1 }] }],
      1900,
      true,
    );
    expect(parts).toEqual({ invalid: 'Each part needs at least 1 cent' });
  });
});
