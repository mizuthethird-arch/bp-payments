import type { BillLine, Invalid, LineQty } from './split.js';

export type CompKind =
  { kind: 'lines'; lines: LineQty[] } | { kind: 'percent'; percent: number } | { kind: 'amount'; amount_cents: number };

/** How many units of each line were already comped, by line id. */
export type CompedUnits = Record<string, number>;

function linesAmount(wanted: LineQty[], lines: BillLine[], comped: CompedUnits): number | Invalid {
  const byId = new Map(lines.map((line) => [line.id, line]));
  const asked = new Map<string, number>();
  for (const { line_id, qty } of wanted) {
    if (!byId.has(line_id)) return { invalid: 'A line is not in the order' };
    asked.set(line_id, (asked.get(line_id) ?? 0) + qty);
  }
  let amount = 0;
  for (const [id, qty] of asked) {
    const line = byId.get(id) as BillLine;
    if (qty > line.qty - (comped[id] ?? 0)) return { invalid: 'A line has fewer units left than asked' };
    amount += line.price_cents * qty;
  }
  return amount;
}

/**
 * What a comp takes off, in whole cents. A percent is worked out on what is left to pay and rounded down.
 * It must be at least 1 cent and never above what is left to pay.
 */
export function compAmount(comp: CompKind, dueCents: number, lines: BillLine[], comped: CompedUnits): number | Invalid {
  let amount: number | Invalid;
  if (comp.kind === 'amount') amount = comp.amount_cents;
  else if (comp.kind === 'percent') amount = Math.floor((dueCents * comp.percent) / 100);
  else amount = linesAmount(comp.lines, lines, comped);
  if (typeof amount !== 'number') return amount;
  if (amount > dueCents) return { invalid: 'The comp is above what is left to pay' };
  return amount < 1 ? { invalid: 'There is nothing to take off' } : amount;
}
