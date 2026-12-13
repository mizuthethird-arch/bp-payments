import { randomUUID } from 'node:crypto';
import type { DbPool } from '@barpraza/service-kit';
import type { PoolConnection } from 'mysql2/promise';
import { businessDate } from '../domain/business-day.js';
import { differenceOf, needsNote } from '../domain/shift.js';
import {
  closeShift,
  hasBlockingShift,
  insertShift,
  lockShift,
  readCurrentShift,
  readShift,
  type Shift,
} from '../infrastructure/shifts.repository.js';
import { audit, outboxOf, type Actor } from './actor.js';
import { refused, type Refused } from './order.js';

export interface CloseInput {
  counted_cash_cents: number;
  note?: string | undefined;
}

export interface ShiftsService {
  current(venueId: string): Promise<{ shift: Shift | null }>;
  open(tx: PoolConnection, actor: Actor, input: { float_cents: number }): Promise<Shift | Refused>;
  close(tx: PoolConnection, actor: Actor, id: string, input: CloseInput): Promise<Shift | Refused>;
}

/**
 * One shift per Madrid business day: opened with a float, closed with the cash counted. A difference from the
 * expected cash needs a note. Closing writes shift.closed and an audit entry in the same transaction.
 */
export function createShiftsService(deps: { pool: DbPool; now: () => Date }): ShiftsService {
  return {
    async current(venueId) {
      return { shift: await readCurrentShift(deps.pool, venueId, businessDate(deps.now())) };
    },

    async open(tx, actor, input) {
      const day = businessDate(deps.now());
      const taken = refused(
        409,
        'shift_already_open',
        'A shift is already open, or this business day already had its shift',
      );
      if (await hasBlockingShift(tx, actor.venueId, day)) return taken;
      const id = randomUUID();
      const inserted = await insertShift(tx, {
        id,
        venueId: actor.venueId,
        businessDate: day,
        openedBy: actor.staffId,
        openedByName: actor.name,
        floatCents: input.float_cents,
      });
      if (!inserted) return taken;
      await audit(tx, actor, {
        action: 'shifts.opened',
        entity: 'shift',
        entityId: id,
        data: { business_date: day, float_cents: String(input.float_cents) },
      });
      return (await readShift(tx, actor.venueId, id)) as Shift;
    },

    async close(tx, actor, id, input) {
      const locked = await lockShift(tx, actor.venueId, id);
      if (locked === null) return refused(404, 'not_found', 'No such shift');
      if (locked.closed) return refused(409, 'shift_closed', 'The shift is already closed');
      const shift = (await readShift(tx, actor.venueId, id)) as Shift;
      const difference = differenceOf(input.counted_cash_cents, shift.expected_cash_cents);
      if (needsNote(difference) && input.note === undefined) {
        return refused(422, 'note_required', 'The count differs from the expected cash: write a note');
      }
      await closeShift(tx, {
        id,
        closedBy: actor.staffId,
        closedByName: actor.name,
        countedCents: input.counted_cash_cents,
        expectedCents: shift.expected_cash_cents,
        differenceCents: difference,
        note: input.note ?? null,
      });
      await outboxOf(actor.venueId).enqueue(tx, 'shift.closed', {
        shift_id: id,
        expected_cash_cents: shift.expected_cash_cents,
        counted_cash_cents: input.counted_cash_cents,
      });
      await audit(tx, actor, {
        action: 'shifts.closed',
        entity: 'shift',
        entityId: id,
        data: {
          business_date: shift.business_date,
          expected_cash_cents: String(shift.expected_cash_cents),
          counted_cash_cents: String(input.counted_cash_cents),
          difference_cents: String(difference),
          ...(input.note === undefined ? {} : { note: input.note }),
        },
      });
      return (await readShift(tx, actor.venueId, id)) as Shift;
    },
  };
}
