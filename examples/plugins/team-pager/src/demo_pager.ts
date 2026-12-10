// The built-in demo pager of fixture mode (ALEX_PLUGIN_FIXTURES=1). It lives in src/ because the image leaves
// fixtures/ out; fixtures/*.json are the calls `alex plugin test` replays against it.
import { ToolRefusal } from '@f200/alex-plugin';

import type { Pager, RawPage, Team } from './pager.ts';

export const DEMO_HOST = 'pager.fixture.invalid';

const TEAMS: Team[] = [
  { id: 'platform', name: 'Platform', on_call: 'oleh.kovalenko' },
  { id: 'payments', name: 'Payments', on_call: 'marta.shevchuk' },
  { id: 'data', name: 'Data', on_call: null },
  { id: 'security', name: 'Security', on_call: 'iryna.bondar' },
];

const PAGES: RawPage[] = [
  {
    id: 'PG-1001',
    team: 'platform',
    status: 'acknowledged',
    created_at: '2026-12-01T07:12:00Z',
    acknowledged_at: '2026-12-01T07:13:35Z',
    acknowledged_by: 'oleh.kovalenko',
  },
  {
    id: 'PG-1002',
    team: 'payments',
    status: 'triggered',
    created_at: '2026-12-01T08:40:00Z',
    acknowledged_at: null,
    acknowledged_by: null,
  },
  {
    id: 'PG-1003',
    team: 'data',
    status: 'snoozed',
    created_at: '2026-12-01T06:05:00Z',
    acknowledged_at: null,
    acknowledged_by: null,
  },
];

/** Seeded teams and pages; pages sent here are kept in memory, from PG-2001, so a later page_status shows them. */
export function createDemoPager(now: () => Date): Pager {
  const pages = new Map(PAGES.map((page) => [page.id, { ...page }]));
  let next = 2001;
  return {
    host: DEMO_HOST,
    listTeams: async () => TEAMS.map((team) => ({ ...team })),
    sendPage: async (page) => {
      if (!TEAMS.some((team) => team.id === page.team)) {
        throw new ToolRefusal('not_found', `pager at ${DEMO_HOST} has no team ${page.team}`);
      }
      const id = `PG-${next++}`;
      const created = now().toISOString();
      pages.set(id, {
        id,
        team: page.team,
        status: 'triggered',
        created_at: created,
        acknowledged_at: null,
        acknowledged_by: null,
      });
      return { id, status: 'triggered', created_at: created, url: `https://${DEMO_HOST}/pages/${id}` };
    },
    getPage: async (id) => {
      const page = pages.get(id);
      return page === undefined ? undefined : { ...page };
    },
  };
}
