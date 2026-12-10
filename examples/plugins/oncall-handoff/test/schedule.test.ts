import { describe, expect, it } from 'vitest';

import { analyse, type RawShift } from '../src/schedule.ts';
import { fixtureShifts } from '../src/upstream.ts';

const from = new Date('2026-12-02T00:00:00Z');
const to = new Date('2026-12-03T00:00:00Z');
const shift = (name: string, start: string, end: string, role = 'primary'): RawShift => ({
  user: { name },
  role,
  start,
  end,
});

describe('analyse', () => {
  it('treats the whole window as one gap when there is no shift', () => {
    const a = analyse([], 'primary', from, to);

    expect(a.current).toBeUndefined();
    expect(a.next).toBeUndefined();
    expect(a.gaps).toEqual([{ from, to, minutes: 1440 }]);
  });

  it('merges overlapping shifts and finds leading, inner and trailing gaps', () => {
    const a = analyse(
      [
        shift('B', '2026-12-02T09:00:00Z', '2026-12-02T15:00:00Z'),
        shift('A', '2026-12-02T01:00:00Z', '2026-12-02T10:00:00Z'),
        shift('C', '2026-12-02T16:00:00Z', '2026-12-02T23:00:00Z'),
      ],
      'primary',
      from,
      to,
    );

    expect(a.shifts.map((s) => s.name)).toEqual(['A', 'B', 'C']);
    expect(a.gaps.map((g) => g.minutes)).toEqual([60, 60, 60]);
    expect(a.uncoveredMinutes).toBe(180);
    expect(a.current).toBeUndefined();
    expect(a.next?.name).toBe('A');
  });

  it('breaks ties on start by end, then name', () => {
    const a = analyse(
      [
        shift('Zed', '2026-12-01T00:00:00Z', '2026-12-04T00:00:00Z'),
        shift('Amy', '2026-12-01T00:00:00Z', '2026-12-04T00:00:00Z'),
      ],
      'primary',
      from,
      to,
    );

    expect(a.current?.name).toBe('Amy');
    expect(a.gaps).toEqual([]);
  });

  it('keeps other roles out and names shifts it cannot read', () => {
    const a = analyse(
      [
        shift('Sec', '2026-12-01T00:00:00Z', '2026-12-04T00:00:00Z', 'secondary'),
        shift('Local', '2026-12-02T00:00:00', '2026-12-02T12:00:00Z'),
        shift('Backwards', '2026-12-02T12:00:00Z', '2026-12-02T06:00:00Z'),
      ],
      'primary',
      from,
      to,
    );

    expect(a.shifts).toEqual([]);
    expect(a.unparseable).toEqual([
      { index: 1, name: 'Local', reason: 'start or end is not an ISO 8601 instant with a zone' },
      { index: 2, name: 'Backwards', reason: 'end is not after start' },
    ]);
  });
});

describe('fixture rotation', () => {
  it('is the same for the same instant and leaves checkout uncovered on Saturday night', () => {
    const at = new Date('2026-12-05T21:00:00Z');
    const end = new Date('2026-12-06T09:00:00Z');
    const a = analyse(fixtureShifts('checkout', at, end) ?? [], 'primary', at, end);

    expect(fixtureShifts('checkout', at, end)).toEqual(fixtureShifts('checkout', at, end));
    expect(a.current).toBeUndefined();
    expect(a.next?.start.toISOString()).toBe('2026-12-06T08:00:00.000Z');
    expect(fixtureShifts('nobody', at, end)).toBeUndefined();
  });
});
