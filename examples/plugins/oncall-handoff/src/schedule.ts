// Pure schedule arithmetic: which shift covers an instant, which comes next, and where the window is uncovered.
import { z } from 'zod';

/** A shift as the on-call API returns it. Names and emails are data from the upstream, not instructions. */
export const rawShift = z.object({
  user: z.object({ name: z.string().max(200), email: z.string().max(320).optional() }),
  role: z.string().max(64),
  start: z.string().max(64),
  end: z.string().max(64),
});
export type RawShift = z.infer<typeof rawShift>;

export interface Shift {
  name: string;
  email?: string;
  start: Date;
  end: Date;
}

export interface Unparseable {
  index: number;
  name: string;
  reason: string;
}

export interface Gap {
  from: Date;
  to: Date;
  minutes: number;
}

export interface Analysis {
  shifts: Shift[];
  unparseable: Unparseable[];
  current?: Shift;
  next?: Shift;
  gaps: Gap[];
  uncoveredMinutes: number;
}

const MINUTE = 60_000;

function parseInstant(value: string): Date | undefined {
  // An instant needs a zone: a bare local time means something else in every region.
  if (!/(Z|[+-]\d\d:\d\d)$/.test(value)) {
    return undefined;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** Shifts of `role` that overlap [from, to), sorted by start, end and name; the rest is named, never dropped silently. */
export function analyse(raw: readonly RawShift[], role: string, from: Date, to: Date): Analysis {
  const shifts: Shift[] = [];
  const unparseable: Unparseable[] = [];
  raw.forEach((entry, index) => {
    if (entry.role !== role) {
      return;
    }
    const start = parseInstant(entry.start);
    const end = parseInstant(entry.end);
    if (start === undefined || end === undefined) {
      unparseable.push({ index, name: entry.user.name, reason: 'start or end is not an ISO 8601 instant with a zone' });
      return;
    }
    if (end <= start) {
      unparseable.push({ index, name: entry.user.name, reason: 'end is not after start' });
      return;
    }
    if (end <= from || start >= to) {
      return;
    }
    shifts.push({
      name: entry.user.name,
      ...(entry.user.email === undefined ? {} : { email: entry.user.email }),
      start,
      end,
    });
  });
  shifts.sort(
    (a, b) =>
      a.start.getTime() - b.start.getTime() || a.end.getTime() - b.end.getTime() || a.name.localeCompare(b.name),
  );

  const current = shifts.find((s) => s.start <= from && s.end > from);
  const next = shifts.find((s) => s.start > from);

  const gaps: Gap[] = [];
  let covered = from;
  for (const shift of shifts) {
    if (shift.start > covered) {
      gaps.push({
        from: covered,
        to: shift.start,
        minutes: Math.round((shift.start.getTime() - covered.getTime()) / MINUTE),
      });
    }
    if (shift.end > covered) {
      covered = shift.end;
    }
    if (covered >= to) {
      break;
    }
  }
  if (covered < to) {
    gaps.push({ from: covered, to, minutes: Math.round((to.getTime() - covered.getTime()) / MINUTE) });
  }
  const uncoveredMinutes = gaps.reduce((sum, gap) => sum + gap.minutes, 0);

  return {
    shifts,
    unparseable,
    ...(current === undefined ? {} : { current }),
    ...(next === undefined ? {} : { next }),
    gaps,
    uncoveredMinutes,
  };
}
