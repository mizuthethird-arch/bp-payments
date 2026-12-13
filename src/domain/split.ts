export interface BillLine {
  id: string;
  name: string;
  qty: number;
  price_cents: number;
}

export interface LineQty {
  line_id: string;
  qty: number;
}

export interface ItemGroup {
  label?: string | undefined;
  lines: LineQty[];
}

export interface PartDraft {
  label: string | null;
  amount_cents: number;
  lines: LineQty[] | null;
}

export type Invalid = { invalid: string };

const NOTHING_LEFT: Invalid = { invalid: 'There is nothing left to pay' };
const TOO_SMALL: Invalid = { invalid: 'Each part needs at least 1 cent' };

/** Splits what is left to pay between some people. The first part carries the cents left over by the division. */
export function equalParts(dueCents: number, people: number): number[] | Invalid {
  if (dueCents < 1) return NOTHING_LEFT;
  const each = Math.floor(dueCents / people);
  if (each < 1) return TOO_SMALL;
  const parts = Array.from({ length: people }, () => each);
  parts[0] = each + (dueCents - each * people);
  return parts;
}

/** Checks parts typed by hand: together they must be exactly what is left to pay. */
export function amountParts(dueCents: number, amounts: number[]): number[] | Invalid {
  if (dueCents < 1) return NOTHING_LEFT;
  const sum = amounts.reduce((total, amount) => total + amount, 0);
  return sum === dueCents ? amounts : { invalid: 'The parts must add up to what is left to pay' };
}

/**
 * Builds one part per group of lines. Every unit of every line goes to exactly one group, and the lines must
 * cost what is left to pay. Only an order without payments or comps (untouched) can be split by items.
 */
export function itemParts(
  lines: BillLine[],
  groups: ItemGroup[],
  dueCents: number,
  untouched: boolean,
): PartDraft[] | Invalid {
  if (!untouched) return { invalid: 'Items can only be split on an order with no payments or comps' };
  const byId = new Map(lines.map((line) => [line.id, line]));
  const assigned = new Map<string, number>();
  for (const line of groups.flatMap((group) => group.lines)) {
    if (!byId.has(line.line_id)) return { invalid: 'A line is not in the order' };
    assigned.set(line.line_id, (assigned.get(line.line_id) ?? 0) + line.qty);
  }
  if (lines.some((line) => assigned.get(line.id) !== line.qty)) return { invalid: 'Every line must be assigned once' };
  const parts = groups.map((group) => ({
    label: group.label ?? null,
    lines: group.lines,
    amount_cents: group.lines.reduce((sum, line) => sum + (byId.get(line.line_id)?.price_cents ?? 0) * line.qty, 0),
  }));
  if (parts.reduce((sum, part) => sum + part.amount_cents, 0) !== dueCents) {
    return { invalid: 'The lines do not add up to the order total' };
  }
  return parts.some((part) => part.amount_cents < 1) ? TOO_SMALL : parts;
}
