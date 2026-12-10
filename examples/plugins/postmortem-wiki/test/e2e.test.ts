// End to end with the SDK's test kit: it plays Alex (a signed caller token per call) and answers ctx.http
// with a mock of the generic wiki REST API (src/wiki.ts) that checks the bearer token, pages by two and
// ignores the query, so the plugin's own matching decides what counts.
import { startTestPlugin, type HttpMock, type MockResponse, type TestPlugin } from '@f200/alex-plugin/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { postmortemWiki } from '../src/plugin.ts';

const HOST = 'wiki.example.com';
const BASE = `https://${HOST}`;
const NOW = new Date('2026-12-01T10:00:00.000Z');
// Made up for the test run: no credential, real or fake, is committed.
const TOKEN = `test-token-${process.pid}-${Date.now()}`;
const PAGE_SIZE = 2;

interface Page {
  id: string;
  title: string;
  incident_id?: string;
  parent_id?: string;
}

interface WikiState {
  spaces: Record<string, Page[]>;
  created: Record<string, unknown>[];
}

const urlOf = (space: string, id: string) => `${BASE}/spaces/${space}/pages/${id}`;
const asJson = (space: string, page: Page) => ({ ...page, url: urlOf(space, page.id), updated_at: null });

function wikiMock(wiki: WikiState): HttpMock[] {
  let next = 500;
  const authorized = (request: Request): MockResponse | undefined =>
    request.headers.get('authorization') === `Bearer ${TOKEN}` ? undefined : { status: 401, body: { error: 'no' } };
  const spaceOf = (request: Request) => decodeURIComponent(new URL(request.url).pathname.split('/')[3] ?? '');
  return [
    {
      method: 'GET',
      host: HOST,
      path: /^\/api\/spaces\/[^/]+\/pages$/,
      respond: (request) => {
        const space = spaceOf(request);
        const pages = wiki.spaces[space];
        if (pages === undefined) {
          return authorized(request) ?? { status: 404, body: {} };
        }
        const start = Number(new URL(request.url).searchParams.get('cursor') ?? '0');
        const end = start + PAGE_SIZE;
        return (
          authorized(request) ?? {
            body: {
              pages: pages.slice(start, end).map((page) => asJson(space, page)),
              next_cursor: end < pages.length ? String(end) : null,
            },
          }
        );
      },
    },
    {
      method: 'GET',
      host: HOST,
      path: /^\/api\/spaces\/[^/]+\/pages\/[^/]+$/,
      respond: (request) => {
        const space = spaceOf(request);
        const id = decodeURIComponent(new URL(request.url).pathname.split('/').pop() ?? '');
        const found = wiki.spaces[space]?.find((page) => page.id === id);
        return (
          authorized(request) ?? (found === undefined ? { status: 404, body: {} } : { body: asJson(space, found) })
        );
      },
    },
    {
      method: 'POST',
      host: HOST,
      path: /^\/api\/spaces\/[^/]+\/pages$/,
      respond: async (request) => {
        const denied = authorized(request);
        if (denied !== undefined) {
          return denied;
        }
        const space = spaceOf(request);
        const body = (await request.json()) as Record<string, unknown>;
        wiki.created.push(body);
        const page: Page = {
          id: String(next++),
          title: String(body['title']),
          incident_id: String(body['incident_id']),
          parent_id: String(body['parent_id']),
        };
        (wiki.spaces[space] ??= []).push(page);
        return { status: 201, body: asJson(space, page) };
      },
    },
  ];
}

describe('postmortem-wiki against a wiki', () => {
  let wiki: WikiState;
  let kit: TestPlugin;
  let logLines: string[];

  async function start(env: Record<string, string>): Promise<void> {
    kit = await startTestPlugin(postmortemWiki({ now: () => NOW }), {
      env,
      http: wikiMock(wiki),
      logSink: (line) => logLines.push(line),
    });
  }

  beforeEach(async () => {
    logLines = [];
    wiki = {
      spaces: {
        SRE: [
          { id: '100', title: 'Postmortems' },
          { id: '101', title: 'Checkout latency after the RDS failover', incident_id: 'INC-2041', parent_id: '100' },
          { id: '102', title: 'INC-2056: Expired TLS certificate', parent_id: '100' },
          { id: '103', title: 'Postmortem template', parent_id: '100' },
          { id: '104', title: 'INC-20560 is a different incident', parent_id: '100' },
        ],
      },
      created: [],
    };
    await start({ WIKI_API_TOKEN: TOKEN });
  });

  afterEach(async () => {
    await kit.close();
  });

  const asker = { email: 'oncall@example.com' };
  const newPage = {
    space: 'SRE',
    parent_id: '100',
    title: 'INC-2077: Queue backlog after a deploy',
    incident_id: 'INC-2077',
    body_markdown: '## Summary\nOrders queued for 41 minutes.\n',
  };
  const ids = (structured: Record<string, unknown> | undefined) =>
    (structured?.['pages'] as { id: string }[]).map((page) => page.id);

  it('counts pages across every page of the list, sorted by title, naming the wiki, space and time', async () => {
    const result = await kit.call('page_find', { space: 'SRE', title: 'post' });

    expect(result.isError, result.text).toBe(false);
    expect(result.structured).toMatchObject({
      source: 'live',
      wiki_host: HOST,
      space: 'SRE',
      asked_at: NOW.toISOString(),
      count: 2,
      found: true,
      returned: 2,
      truncated: false,
      message: `2 pages in space SRE on ${HOST} where title contains "post"`,
    });
    expect(ids(result.structured)).toEqual(['103', '100']);
    expect(kit.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      `GET ${BASE}/api/spaces/SRE/pages?title=post`,
      `GET ${BASE}/api/spaces/SRE/pages?title=post&cursor=2`,
      `GET ${BASE}/api/spaces/SRE/pages?title=post&cursor=4`,
    ]);
  });

  it('finds an incident by its page property or as a whole word of the title', async () => {
    const byProperty = await kit.call('page_find', { space: 'SRE', incident_id: 'inc-2041' });
    const byTitle = await kit.call('page_find', { space: 'SRE', incident_id: 'INC-2056' });

    expect(ids(byProperty.structured)).toEqual(['101']);
    expect(ids(byTitle.structured)).toEqual(['102']);
    expect(byTitle.structured?.['count']).toBe(1);
  });

  it('states the space and query it searched when nothing matches', async () => {
    const result = await kit.call('page_find', { space: 'SRE', incident_id: 'INC-9999' });

    expect(result.structured).toMatchObject({
      count: 0,
      found: false,
      pages: [],
      message: `no page in space SRE on ${HOST} where about incident INC-9999`,
    });
  });

  it('returns at most limit pages and still counts all of them', async () => {
    const result = await kit.call('page_find', { space: 'SRE', title: 'INC', limit: 1 });

    expect(result.structured).toMatchObject({ count: 2, returned: 1 });
  });

  it('refuses a find with neither title nor incident id with invalid_request, before asking the wiki', async () => {
    const result = await kit.call('page_find', { space: 'SRE' });

    expect(result.refusal).toBe('invalid_request');
    expect(result.text).toContain('give title, incident_id or both');
    expect(kit.requests).toEqual([]);
  });

  it('refuses a space the wiki does not have with not_found, naming it', async () => {
    const result = await kit.call('page_find', { space: 'OPS', title: 'x' });

    expect(result.refusal).toBe('not_found');
    expect(result.text).toContain(`wiki at ${HOST} has no space OPS`);
  });

  it('creates an approved postmortem page that records the approval, call and requester', async () => {
    const result = await kit.call('postmortem_page_create', newPage, { approval: 'apr-7', ...asker });

    expect(result.isError, result.text).toBe(false);
    expect(result.structured).toMatchObject({
      source: 'live',
      wiki_host: HOST,
      space: 'SRE',
      created: true,
      page_url: urlOf('SRE', '500'),
      approval_id: 'apr-7',
      requested_by: 'oncall@example.com',
    });
    const callId = result.structured?.['call_id'];
    expect(callId).toMatch(/^call-\d+$/);
    expect(wiki.created).toHaveLength(1);
    const body = wiki.created[0] ?? {};
    expect(body).toMatchObject({
      title: newPage.title,
      parent_id: '100',
      incident_id: 'INC-2077',
      properties: {
        incident_id: 'INC-2077',
        alex_approval_id: 'apr-7',
        alex_call_id: callId,
        alex_requested_by: 'oncall@example.com',
      },
    });
    expect(body['body_markdown']).toContain(
      `Created by Agent Alex for approval apr-7, call ${String(callId)}, requested by oncall@example.com.`,
    );

    const after = await kit.call('page_find', { space: 'SRE', incident_id: 'INC-2077' });
    expect(after.structured).toMatchObject({ count: 1, found: true });
  });

  it('refuses a create without an approval with approval_required, before asking the wiki', async () => {
    const result = await kit.call('postmortem_page_create', newPage, asker);

    expect(result.refusal).toBe('approval_required');
    expect(kit.requests).toEqual([]);
  });

  it('refuses a second page for an incident with invalid_request and names the page that exists', async () => {
    const result = await kit.call(
      'postmortem_page_create',
      { ...newPage, incident_id: 'INC-2041' },
      { approval: 'apr-7' },
    );

    expect(result.refusal).toBe('invalid_request');
    expect(result.text).toContain(
      `space SRE on ${HOST} already has a page for incident INC-2041: ` +
        `"Checkout latency after the RDS failover" (id 101, ${urlOf('SRE', '101')})`,
    );
    expect(wiki.created).toEqual([]);
  });

  it('refuses a parent page the space does not have with not_found', async () => {
    const result = await kit.call('postmortem_page_create', { ...newPage, parent_id: '999' }, { approval: 'apr-7' });

    expect(result.refusal).toBe('not_found');
    expect(result.text).toContain(`space SRE on ${HOST} has no parent page 999`);
    expect(wiki.created).toEqual([]);
  });

  it('refuses a wiki outside egress, or over http, with egress_denied', async () => {
    await kit.close();
    await start({ WIKI_API_TOKEN: TOKEN, WIKI_URL: 'https://wiki.elsewhere.example' });
    const elsewhere = await kit.call('page_find', { space: 'SRE', title: 'x' });
    expect(elsewhere.refusal).toBe('egress_denied');

    await kit.close();
    await start({ WIKI_API_TOKEN: TOKEN, WIKI_URL: `http://${HOST}` });
    const plain = await kit.call('page_find', { space: 'SRE', title: 'x' });
    expect(plain.refusal).toBe('egress_denied');
    expect(kit.requests).toEqual([]);
  });

  it('refuses a URL with credentials in it with not_ready', async () => {
    await kit.close();
    await start({ WIKI_API_TOKEN: TOKEN, WIKI_URL: `https://user:pass@${HOST}` });

    const result = await kit.call('page_find', { space: 'SRE', title: 'x' });

    expect(result.refusal).toBe('not_ready');
    expect(result.text).not.toContain('pass@');
    expect(kit.requests).toEqual([]);
  });

  it('never puts the token into a result, a refusal or a log', async () => {
    const found = await kit.call('page_find', { space: 'SRE', title: 'post' });
    const created = await kit.call('postmortem_page_create', newPage, { approval: 'apr-7' });
    await kit.close();
    await start({ WIKI_API_TOKEN: 'wrong-token-value' });
    const refused = await kit.call('page_find', { space: 'SRE', title: 'x' });

    expect(refused.refusal).toBe('upstream_status');
    expect(refused.text).toContain(`wiki at ${HOST} refused GET (HTTP 401): check WIKI_API_TOKEN`);
    const everything = [JSON.stringify(found), JSON.stringify(created), refused.text, ...logLines].join('\n');
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain('wrong-token-value');
  });
});
