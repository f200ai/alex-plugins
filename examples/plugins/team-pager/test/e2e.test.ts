// End to end with the SDK's test kit: it plays Alex (a signed caller token per call) and answers ctx.http
// with a small in-memory pager at the default PAGER_URL.
import { startTestPlugin, type HttpMock, type TestPlugin } from '@f200/alex-plugin/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { teamPager } from '../src/plugin.ts';

const HOST = 'pager.example.com';
const TOKEN = 'pager-test-token-4b1c';
const NOW = new Date('2026-12-01T10:00:00.000Z');

interface MockPager {
  teams: { id: string; name: string; on_call: string | null }[];
  pages: Map<string, Record<string, unknown>>;
  sent: { team: string; body: Record<string, unknown> }[];
  /** Answers every request with this status instead, when set. */
  failWith?: number;
}

/** The pager REST API behind a bearer token: 401 for any other token. */
function pagerMocks(pager: MockPager): HttpMock[] {
  const guard = (request: Request) =>
    request.headers.get('authorization') !== `Bearer ${TOKEN}`
      ? { status: 401, body: {} }
      : pager.failWith !== undefined
        ? { status: pager.failWith, body: { error: `token ${TOKEN}` } }
        : undefined;
  let next = 7001;
  return [
    {
      method: 'GET',
      host: HOST,
      path: '/api/teams',
      respond: (request) => guard(request) ?? { body: { teams: pager.teams } },
    },
    {
      method: 'POST',
      host: HOST,
      path: /^\/api\/teams\/[^/]+\/pages$/,
      respond: async (request) => {
        const refused = guard(request);
        if (refused !== undefined) {
          return refused;
        }
        const team = decodeURIComponent(new URL(request.url).pathname.split('/')[3] ?? '');
        const body = (await request.json()) as Record<string, unknown>;
        pager.sent.push({ team, body });
        const id = `P${next++}`;
        pager.pages.set(id, { id, team, status: 'triggered', created_at: NOW.toISOString() });
        return { status: 201, body: { id, status: 'triggered', created_at: NOW.toISOString(), url: null } };
      },
    },
    {
      method: 'GET',
      host: HOST,
      path: /^\/api\/pages\/[^/]+$/,
      respond: (request) => {
        const id = decodeURIComponent(new URL(request.url).pathname.split('/')[3] ?? '');
        const page = pager.pages.get(id);
        return guard(request) ?? (page === undefined ? { status: 404, body: {} } : { body: page });
      },
    },
  ];
}

describe('team-pager against a pager', () => {
  let kit: TestPlugin;
  let pager: MockPager;
  let logLines: string[];

  async function serve(env: Record<string, string> = {}): Promise<TestPlugin> {
    logLines = [];
    pager = {
      teams: [
        { id: 'sre', name: 'SRE', on_call: 'dmytro' },
        { id: 'payments', name: 'Payments', on_call: null },
      ],
      pages: new Map(),
      sent: [],
    };
    kit = await startTestPlugin(teamPager({ now: () => NOW }), {
      env: { PAGER_API_TOKEN: TOKEN, ...env },
      http: pagerMocks(pager),
      logSink: (line) => logLines.push(line),
    });
    return kit;
  }

  afterEach(async () => {
    await kit.close();
  });

  const page = { team: 'sre', summary: 'Checkout 5xx above 4% for 10 minutes', severity: 'critical' };

  it('lists the teams sorted by id, counts them and names who has nobody on call', async () => {
    await serve();
    const result = await kit.call('team_list', {});

    expect(result.isError, result.text).toBe(false);
    expect(result.structured).toEqual({
      source: 'live',
      pager_host: HOST,
      asked_at: NOW.toISOString(),
      count: 2,
      message: `2 teams on ${HOST}; nobody on call for payments`,
      teams: [
        { id: 'payments', name: 'Payments', on_call: null },
        { id: 'sre', name: 'SRE', on_call: 'dmytro' },
      ],
    });
  });

  it('pages an approved team with the approval, call and requester, and returns the page id', async () => {
    await serve();
    const result = await kit.call('page_team', { ...page, details: 'See the change CHG-1' }, { approval: 'appr-31' });

    expect(result.isError, result.text).toBe(false);
    const callId = result.structured?.['call_id'];
    expect(result.structured).toMatchObject({
      source: 'live',
      pager_host: HOST,
      team: 'sre',
      sent: true,
      page_id: 'P7001',
      status: 'triggered',
      on_call: 'dmytro',
      approval_id: 'appr-31',
      requested_by: 'test-user@example.com',
    });
    expect(pager.sent).toEqual([
      {
        team: 'sre',
        body: {
          summary: page.summary,
          severity: 'critical',
          details: 'See the change CHG-1',
          metadata: {
            alex_approval_id: 'appr-31',
            alex_call_id: callId,
            alex_requested_by: 'test-user@example.com',
          },
        },
      },
    ]);
  });

  it('refuses a page without an approval, before asking the pager', async () => {
    await serve();
    const result = await kit.call('page_team', page);

    expect(result.isError).toBe(true);
    expect(result.refusal).toBe('approval_required');
    expect(kit.requests).toEqual([]);
  });

  it('refuses a team the pager does not have and names the teams it has', async () => {
    await serve();
    const result = await kit.call('page_team', { ...page, team: 'dba' }, { approval: true });

    expect(result.refusal).toBe('not_found');
    expect(result.text).toContain(`the pager at ${HOST} has no team dba; it has payments, sre`);
    expect(pager.sent).toEqual([]);
  });

  it('reports a new page as triggered and not acknowledged', async () => {
    await serve();
    await kit.call('page_team', page, { approval: true });
    const result = await kit.call('page_status', { page_id: 'P7001' });

    expect(result.structured).toMatchObject({
      found: true,
      team: 'sre',
      state: 'triggered',
      acknowledged: false,
      seconds_to_acknowledge: null,
      unknown_reason: null,
      message: `page P7001 on ${HOST} is triggered and not acknowledged`,
    });
  });

  it('computes who acknowledged and how many seconds it took', async () => {
    await serve();
    pager.pages.set('P1', {
      id: 'P1',
      team: 'sre',
      status: 'acknowledged',
      created_at: '2026-12-01T09:00:00Z',
      acknowledged_at: '2026-12-01T09:02:07.400+00:00',
      acknowledged_by: 'dmytro',
    });
    const result = await kit.call('page_status', { page_id: 'P1' });

    expect(result.structured).toMatchObject({
      state: 'acknowledged',
      acknowledged: true,
      acknowledged_by: 'dmytro',
      acknowledged_at: '2026-12-01T09:02:07.400Z',
      seconds_to_acknowledge: 127,
      message: `page P1 on ${HOST} acknowledged by dmytro at 2026-12-01T09:02:07.400Z, 127 s after it was sent`,
    });
  });

  it('names an unknown state and does not count it as acknowledged', async () => {
    await serve();
    pager.pages.set('P2', { id: 'P2', status: 'snoozed', created_at: '2026-12-01T09:00:00Z' });
    pager.pages.set('P3', {
      id: 'P3',
      status: 'acknowledged',
      created_at: '2026-12-01T09:00:00Z',
      acknowledged_at: 'later',
    });
    pager.pages.set('P4', {
      id: 'P4',
      status: 'acknowledged',
      created_at: '2026-12-01T09:00:00Z',
      acknowledged_at: '2026-12-01T08:00:00Z',
    });

    const snoozed = await kit.call('page_status', { page_id: 'P2' });
    const noTime = await kit.call('page_status', { page_id: 'P3' });
    const early = await kit.call('page_status', { page_id: 'P4' });
    const missing = await kit.call('page_status', { page_id: 'P404' });

    for (const result of [snoozed, noTime, early, missing]) {
      expect(result.structured).toMatchObject({ state: 'unknown', acknowledged: false });
    }
    expect(snoozed.structured?.['unknown_reason']).toBe(
      'the pager reports status "snoozed", which the plugin does not know',
    );
    expect(noTime.structured?.['unknown_reason']).toBe(
      'the pager reports status acknowledged without a valid acknowledged_at',
    );
    expect(early.structured?.['unknown_reason']).toContain('is before created_at');
    expect(missing.structured).toMatchObject({ found: false, unknown_reason: `the pager at ${HOST} has no page P404` });
  });

  it('reports a page resolved without an acknowledgement as not acknowledged', async () => {
    await serve();
    pager.pages.set('P5', { id: 'P5', status: 'resolved', created_at: '2026-12-01T09:00:00Z' });
    const result = await kit.call('page_status', { page_id: 'P5' });

    expect(result.structured).toMatchObject({ state: 'resolved', acknowledged: false, unknown_reason: null });
  });

  it('refuses when the pager rejects the token, naming the secret without showing it', async () => {
    await serve({ PAGER_API_TOKEN: 'wrong-token-0000' });
    const result = await kit.call('team_list', {});

    expect(result.refusal).toBe('upstream_status');
    expect(result.text).toContain('HTTP 401');
    expect(result.text).toContain('PAGER_API_TOKEN');
    expect([result.text, ...logLines].join('\n')).not.toContain('wrong-token-0000');
  });

  it('refuses when the pager answers an error status, without echoing its body', async () => {
    await serve();
    pager.failWith = 500;
    const result = await kit.call('page_status', { page_id: 'P1' });

    expect(result.refusal).toBe('upstream_status');
    expect([result.text, ...logLines].join('\n')).not.toContain(TOKEN);
  });

  it('refuses a pager host outside egress, and plain http, before any request', async () => {
    await serve({ PAGER_URL: 'https://pager.other.example.org' });
    expect((await kit.call('team_list', {})).refusal).toBe('egress_denied');
    await kit.close();

    await serve({ PAGER_URL: `http://${HOST}` });
    expect((await kit.call('team_list', {})).refusal).toBe('egress_denied');
    expect(kit.requests).toEqual([]);
  });

  it('refuses a PAGER_URL with credentials in it as not ready', async () => {
    await serve({ PAGER_URL: `https://user:pw@${HOST}` });
    const result = await kit.call('team_list', {});

    expect(result.refusal).toBe('not_ready');
    expect(kit.requests).toEqual([]);
  });

  it('is not ready, and refuses calls, while the token is unset', async () => {
    kit = await startTestPlugin(teamPager(), { env: {}, http: [] });

    expect(await kit.readiness()).toMatchObject({ ready: false, reasons: ['secret_unset:PAGER_API_TOKEN'] });
    expect((await kit.call('team_list', {})).refusal).toBe('not_ready');
  });

  it('keeps the pager token out of results and logs of successful calls', async () => {
    await serve();
    const sent = await kit.call('page_team', page, { approval: true });
    const status = await kit.call('page_status', { page_id: 'P7001' });

    expect([JSON.stringify(sent), JSON.stringify(status), ...logLines].join('\n')).not.toContain(TOKEN);
  });
});
