import { describe, expect, it } from 'vitest';
import { businessDate, shiftDate } from '../../src/domain/business-day.js';

describe('businessDate', () => {
  it.each([
    ['midday', '2026-06-14T10:00:00Z', '2026-06-14'],
    ['the last minute before the 02:00 close', '2026-06-14T23:59:00Z', '2026-06-14'],
    ['after midnight, still the previous day (01:30 Madrid)', '2026-06-14T23:30:00Z', '2026-06-14'],
    ['one minute before 02:00 Madrid', '2026-06-15T23:59:00Z', '2026-06-15'],
    ['exactly 02:00 Madrid starts the new day', '2026-06-15T00:00:00Z', '2026-06-15'],
    ['winter is UTC+1: 00:30 UTC is 01:30 Madrid', '2026-01-10T00:30:00Z', '2026-01-09'],
    ['winter is UTC+1: 01:00 UTC is 02:00 Madrid', '2026-01-10T01:00:00Z', '2026-01-10'],
  ])('%s', (_name, instant, expected) => {
    expect(businessDate(new Date(instant))).toBe(expected);
  });

  it('follows the night the clocks go forward (2026-03-29, 02:00 becomes 03:00)', () => {
    expect(businessDate(new Date('2026-03-29T00:30:00Z'))).toBe('2026-03-28');
    expect(businessDate(new Date('2026-03-29T01:00:00Z'))).toBe('2026-03-29');
  });

  it('follows the night the clocks go back (2026-10-25, 03:00 becomes 02:00)', () => {
    expect(businessDate(new Date('2026-10-24T23:59:00Z'))).toBe('2026-10-24');
    expect(businessDate(new Date('2026-10-25T00:30:00Z'))).toBe('2026-10-25');
    expect(businessDate(new Date('2026-10-25T01:30:00Z'))).toBe('2026-10-25');
    expect(businessDate(new Date('2026-10-25T23:30:00Z'))).toBe('2026-10-25');
  });

  it('crosses a month and a year', () => {
    expect(businessDate(new Date('2026-12-31T23:30:00Z'))).toBe('2026-12-31');
    expect(businessDate(new Date('2027-01-01T00:30:00Z'))).toBe('2026-12-31');
    expect(businessDate(new Date('2026-02-28T23:30:00Z'))).toBe('2026-02-28');
  });
});

describe('shiftDate', () => {
  it('moves a date back one day over a month, a year and a leap day', () => {
    expect(shiftDate('2026-03-01', -1)).toBe('2026-02-28');
    expect(shiftDate('2027-01-01', -1)).toBe('2026-12-31');
    expect(shiftDate('2028-03-01', -1)).toBe('2028-02-29');
  });
});
