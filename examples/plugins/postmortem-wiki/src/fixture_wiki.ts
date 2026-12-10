// The data of fixture mode (ALEX_PLUGIN_FIXTURES=1): an in-memory wiki with fixed, realistic pages, for an
// install with no wiki to talk to. Every result says `source: fixture`. A created page is kept in memory,
// so a later page_find shows it.
import { ToolRefusal } from '@f200/alex-plugin';

import type { NewPage, Wiki, WikiPage } from './wiki.ts';

export const FIXTURE_HOST = 'wiki.fixture.invalid';

interface StoredPage extends WikiPage {
  space: string;
  body_markdown: string;
  properties: Record<string, string>;
}

const SEED: readonly Omit<StoredPage, 'url'>[] = [
  page('SRE', '100', 'Postmortems', null, null, '2026-06-02T08:00:00Z'),
  page('SRE', '101', 'INC-2041: Checkout latency after the RDS failover', 'INC-2041', '100', '2026-10-14T09:12:00Z'),
  page('SRE', '102', 'INC-2056: Expired TLS certificate on the API gateway', 'INC-2056', '100', '2026-11-03T16:40:00Z'),
  page('SRE', '103', 'Postmortem template', null, '100', '2026-06-02T08:05:00Z'),
  page('SRE', '110', 'Runbook: RDS failover', null, null, '2026-09-21T11:30:00Z'),
  page('PAY', '200', 'Postmortems', null, null, '2026-05-11T10:00:00Z'),
  page(
    'PAY',
    '201',
    'INC-1987: Duplicate card captures after a retry storm',
    'INC-1987',
    '200',
    '2026-08-29T13:05:00Z',
  ),
];

function page(
  space: string,
  id: string,
  title: string,
  incident: string | null,
  parent: string | null,
  updated: string,
): Omit<StoredPage, 'url'> {
  return {
    space,
    id,
    title,
    incident_id: incident,
    parent_id: parent,
    updated_at: updated,
    body_markdown: '',
    properties: {},
  };
}

const urlOf = (space: string, id: string) => `https://${FIXTURE_HOST}/spaces/${space}/pages/${id}`;

function view(stored: StoredPage): WikiPage {
  return {
    id: stored.id,
    title: stored.title,
    incident_id: stored.incident_id,
    parent_id: stored.parent_id,
    url: stored.url,
    updated_at: stored.updated_at,
  };
}

/** The fixture wiki. `now` stamps created pages; ids of new pages count up from 900. */
export function createFixtureWiki(now: () => Date): Wiki {
  const pages: StoredPage[] = SEED.map((p) => ({ ...p, url: urlOf(p.space, p.id) }));
  let nextId = 900;
  const spaceExists = (space: string) => pages.some((p) => p.space === space);

  return {
    source: 'fixture',
    host: FIXTURE_HOST,
    listPages: async (space) => {
      if (!spaceExists(space)) {
        throw new ToolRefusal('not_found', `wiki at ${FIXTURE_HOST} has no space ${space}`);
      }
      return { pages: pages.filter((p) => p.space === space).map(view), truncated: false };
    },
    getPage: async (space, id) => {
      const found = pages.find((p) => p.space === space && p.id === id);
      return found === undefined ? undefined : view(found);
    },
    createPage: async (input: NewPage) => {
      const id = String(nextId++);
      const stored: StoredPage = {
        space: input.space,
        id,
        title: input.title,
        incident_id: input.incidentId,
        parent_id: input.parentId,
        url: urlOf(input.space, id),
        updated_at: now().toISOString(),
        body_markdown: input.bodyMarkdown,
        properties: { ...input.properties },
      };
      pages.push(stored);
      return view(stored);
    },
  };
}
