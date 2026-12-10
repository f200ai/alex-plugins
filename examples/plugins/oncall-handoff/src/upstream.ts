// The two upstreams: an on-call schedule API and a handoff endpoint (chat webhook or wiki), live or in memory.
import { ToolRefusal } from '@f200/alex-plugin';
import { z } from 'zod';

import { createJsonClient, type JsonClientOptions } from './http.ts';
import { rawShift, type RawShift } from './schedule.ts';

export const DESTINATION_KINDS = ['channel', 'page'] as const;

export const handoffRecord = z.object({
  id: z.string().max(128),
  team: z.string().max(64),
  destination: z.object({ kind: z.enum(DESTINATION_KINDS), id: z.string().max(128) }),
  posted_at: z.string().max(64),
  url: z.string().max(2048).optional(),
  approval_id: z.string().max(128).optional(),
  call_id: z.string().max(128).optional(),
  requested_by: z.string().max(320).optional(),
});
export type HandoffRecord = z.infer<typeof handoffRecord>;

export interface HandoffRequest {
  team: string;
  destination: { kind: (typeof DESTINATION_KINDS)[number]; id: string };
  text: string;
  metadata: { approval_id: string; call_id: string; requested_by: string };
}

export interface OncallSource {
  readonly host: string;
  shifts(team: string, from: Date, to: Date): Promise<RawShift[]>;
}

export interface HandoffSink {
  readonly host: string;
  /** Recent handoffs of a team, in any order. */
  recent(team: string): Promise<HandoffRecord[]>;
  post(request: HandoffRequest): Promise<HandoffRecord>;
}

const shiftsResponse = z.object({ shifts: z.array(rawShift).max(5000) });
const postsResponse = z.object({ posts: z.array(handoffRecord).max(100) });

const noTeam = (host: string, team: string, known = '') =>
  new ToolRefusal('not_found', `the on-call API at ${host} has no team ${team}${known}`);

export function createOncallSource(options: JsonClientOptions): OncallSource {
  const client = createJsonClient(options);
  return {
    host: client.host,
    async shifts(team, from, to) {
      const query = { from: from.toISOString(), to: to.toISOString() };
      try {
        const res = await client.request('GET', `/v1/teams/${encodeURIComponent(team)}/shifts`, shiftsResponse, {
          query,
        });
        return res.shifts;
      } catch (err) {
        if (err instanceof ToolRefusal && err.reason === 'not_found') {
          throw noTeam(client.host, team);
        }
        throw err;
      }
    },
  };
}

export function createHandoffSink(options: JsonClientOptions): HandoffSink {
  const client = createJsonClient(options);
  return {
    host: client.host,
    async recent(team) {
      return (await client.request('GET', '/v1/posts', postsResponse, { query: { team, limit: 20 } })).posts;
    },
    post: (request) => client.request('POST', '/v1/posts', handoffRecord, { body: request }),
  };
}

// Fixture mode: a deterministic rotation anchored on a fixed Monday, so the same instant always has the same
// answer, and handoffs kept in memory for the life of the process.

const ANCHOR = Date.parse('2026-01-05T09:00:00Z');
const HOUR = 3_600_000;

interface Rotation {
  role: string;
  hours: number;
  /** Offset of the first shift from the anchor, in hours. */
  offset: number;
  people: { name: string; email: string }[];
  /** Shift starts (UTC weekday 0-6 and hour) left uncovered on purpose. */
  skip?: { day: number; hour: number };
}

const person = (name: string) => ({ name, email: `${name.toLowerCase().replace(' ', '.')}@example.com` });

export const FIXTURE_ROTATIONS: Record<string, Rotation[]> = {
  payments: [
    {
      role: 'primary',
      hours: 168,
      offset: 0,
      people: ['Olena Kovalenko', 'Taras Melnyk', 'Iryna Bondar', 'Dmytro Shevchenko'].map(person),
    },
    {
      role: 'secondary',
      hours: 168,
      offset: 0,
      people: ['Taras Melnyk', 'Iryna Bondar', 'Dmytro Shevchenko', 'Olena Kovalenko'].map(person),
    },
  ],
  checkout: [
    {
      role: 'primary',
      hours: 12,
      offset: -1,
      people: ['Andrii Lysenko', 'Maria Tkachenko', 'Yurii Savchenko'].map(person),
      // Saturday night has no one: the gap the read tool must report.
      skip: { day: 6, hour: 20 },
    },
  ],
};

export function fixtureShifts(team: string, from: Date, to: Date): RawShift[] | undefined {
  const rotations = FIXTURE_ROTATIONS[team];
  if (rotations === undefined) {
    return undefined;
  }
  const shifts: RawShift[] = [];
  for (const rotation of rotations) {
    const length = rotation.hours * HOUR;
    const first = ANCHOR + rotation.offset * HOUR;
    let n = Math.floor((from.getTime() - first) / length);
    for (let start = first + n * length; start < to.getTime(); start += length, n += 1) {
      const begins = new Date(start);
      if (rotation.skip?.day === begins.getUTCDay() && rotation.skip.hour === begins.getUTCHours()) {
        continue;
      }
      const who = rotation.people[((n % rotation.people.length) + rotation.people.length) % rotation.people.length];
      if (who === undefined) {
        continue;
      }
      shifts.push({
        user: who,
        role: rotation.role,
        start: begins.toISOString(),
        end: new Date(start + length).toISOString(),
      });
    }
  }
  return shifts;
}

export function createFixtureOncall(): OncallSource {
  return {
    host: 'fixture',
    shifts(team, from, to) {
      const shifts = fixtureShifts(team, from, to);
      if (shifts === undefined) {
        return Promise.reject(noTeam('fixture', team, ' (fixture teams: checkout, payments)'));
      }
      return Promise.resolve(shifts);
    },
  };
}

export function createFixtureHandoff(now: () => Date): HandoffSink {
  const posted: HandoffRecord[] = [];
  return {
    host: 'fixture',
    recent: (team) => Promise.resolve(posted.filter((p) => p.team === team)),
    post(request) {
      const record: HandoffRecord = {
        id: `handoff-fx-${String(posted.length + 1).padStart(4, '0')}`,
        team: request.team,
        destination: request.destination,
        posted_at: now().toISOString(),
        ...request.metadata,
      };
      posted.push(record);
      return Promise.resolve(record);
    },
  };
}
