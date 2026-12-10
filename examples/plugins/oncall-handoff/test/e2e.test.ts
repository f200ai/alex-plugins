// End to end with the SDK's test kit: it plays Alex (a signed caller token per call) and answers ctx.http
// with mocks of the on-call API and the handoff endpoint at the default URLs.
import { startTestPlugin, type HttpMock, type TestPlugin } from '@f200/alex-plugin/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { HANDOFF_HOST, ONCALL_HOST, oncallHandoff } from '../src/plugin.ts';

const AT = '2026-12-02T10:00:00Z';
const ONCALL_TOKEN = 'oncall-test-token-7a2d';
const HANDOFF_TOKEN = 'handoff-test-token-91be';
const EMAIL = 'requester@example.com';

const shift = (name: string, start: string, end: string, role = 'primary') => ({
  user: { name, email: `${name.toLowerCase()}@example.com` },
  role,
  start,
  end,
});

interface Upstreams {
  shifts: Map<string, unknown[]>;
  posts: Record<string, unknown>[];
  received: unknown[];
  /** When set, the handoff endpoint answers this status to everything. */
  handoffStatus?: number;
}

function mocks(state: Upstreams): HttpMock[] {
  const bearer = (request: Request, token: string) => request.headers.get('authorization') === `Bearer ${token}`;
  return [
    {
      method: 'GET',
      host: ONCALL_HOST,
      path: /^\/v1\/teams\/[^/]+\/shifts$/,
      respond: (request) => {
        if (!bearer(request, ONCALL_TOKEN)) {
          return { status: 401, body: {} };
        }
        const team = decodeURIComponent(new URL(request.url).pathname.split('/')[3] ?? '');
        const shifts = state.shifts.get(team);
        return shifts === undefined ? { status: 404, body: {} } : { body: { shifts } };
      },
    },
    {
      method: 'GET',
      host: HANDOFF_HOST,
      path: '/v1/posts',
      respond: (request) => {
        if (state.handoffStatus !== undefined) {
          return { status: state.handoffStatus, body: { error: `token ${HANDOFF_TOKEN}` } };
        }
        if (!bearer(request, HANDOFF_TOKEN)) {
          return { status: 401, body: {} };
        }
        const team = new URL(request.url).searchParams.get('team');
        return { body: { posts: state.posts.filter((post) => post['team'] === team) } };
      },
    },
    {
      method: 'POST',
      host: HANDOFF_HOST,
      path: '/v1/posts',
      respond: async (request) => {
        if (!bearer(request, HANDOFF_TOKEN)) {
          return { status: 401, body: {} };
        }
        const body = (await request.json()) as Record<string, unknown> & { metadata: Record<string, unknown> };
        state.received.push(body);
        const n = state.posts.length + 1;
        const record = {
          id: `post-${n}`,
          team: body['team'],
          destination: body['destination'],
          posted_at: '2026-12-02T10:00:10Z',
          url: `https://wiki.example.com/posts/${n}`,
          ...body.metadata,
        };
        state.posts.push(record);
        return { status: 201, body: record };
      },
    },
  ];
}

describe('oncall-handoff against live-shaped upstreams', () => {
  let kit: TestPlugin;
  let state: Upstreams;
  let logLines: string[];

  async function start(env: Record<string, string> = {}) {
    kit = await startTestPlugin(oncallHandoff({ now: () => new Date('2026-12-02T10:00:30Z') }), {
      env: { ONCALL_API_TOKEN: ONCALL_TOKEN, HANDOFF_API_TOKEN: HANDOFF_TOKEN, ...env },
      http: mocks(state),
      logSink: (line) => logLines.push(line),
    });
  }

  const paths = (host: string) =>
    kit.requests
      .filter((request) => new URL(request.url).host === host)
      .map((request) => `${request.method} ${new URL(request.url).pathname}${new URL(request.url).search}`);

  beforeEach(() => {
    logLines = [];
    state = {
      shifts: new Map([
        [
          'payments',
          [
            // Out of order on purpose: the plugin sorts.
            shift('Olena', '2026-12-07T09:00:00Z', '2026-12-14T09:00:00Z'),
            shift('Dmytro', '2026-11-30T09:00:00Z', '2026-12-07T09:00:00Z'),
            shift('Taras', '2026-11-30T09:00:00Z', '2026-12-07T09:00:00Z', 'secondary'),
          ],
        ],
      ]),
      posts: [],
      received: [],
    };
  });

  afterEach(async () => {
    await kit.close();
  });

  it('answers who is on call now and next, naming the hosts, the window and the time asked', async () => {
    await start();

    const result = await kit.call('oncall_next', { team: 'payments', at: AT });

    expect(result.isError).toBe(false);
    expect(result.structured).toMatchObject({
      source: 'live',
      team: 'payments',
      role: 'primary',
      oncall_host: ONCALL_HOST,
      handoff_host: HANDOFF_HOST,
      asked_at: '2026-12-02T10:00:30.000Z',
      at: '2026-12-02T10:00:00.000Z',
      window_to: '2026-12-09T10:00:00.000Z',
      current: { name: 'Dmytro', email: 'dmytro@example.com', end: '2026-12-07T09:00:00.000Z', hours: 168 },
      next: { name: 'Olena', start: '2026-12-07T09:00:00.000Z' },
      next_starts_in_minutes: 7140,
      coverage_at: 'covered',
      shift_count: 2,
      gaps: [],
      ok: true,
      last_handoff_state: 'none',
      last_handoff: null,
      handoff_posted_for_current_shift: 'no',
    });
    expect(paths(ONCALL_HOST)).toEqual(
      ['/v1/teams/payments/shifts?from=2026-12-02T10%3A00%3A00.000Z&to=2026-12-09T10%3A00%3A00.000Z'].map(
        (path) => `GET ${path}`,
      ),
    );
  });

  it('names gaps and unreadable shifts, and says not ok', async () => {
    state.shifts.set('checkout', [
      shift('Maria', '2026-12-02T08:00:00Z', '2026-12-02T20:00:00Z'),
      shift('Yurii', '2026-12-03T08:00:00Z', '2026-12-03T20:00:00Z'),
      shift('Andrii', 'tomorrow evening', '2026-12-03T08:00:00Z'),
    ]);
    await start();

    const result = await kit.call('oncall_next', { team: 'checkout', at: AT, lookahead_hours: 24 });

    expect(result.structured).toMatchObject({
      current: { name: 'Maria' },
      next: { name: 'Yurii' },
      gaps: [{ from: '2026-12-02T20:00:00.000Z', to: '2026-12-03T08:00:00.000Z', minutes: 720 }],
      unparseable_count: 1,
      unparseable: [{ index: 2, name: 'Andrii', reason: 'start or end is not an ISO 8601 instant with a zone' }],
      ok: false,
      verdict_reason: '1 uncovered gap(s), 720 minutes in all; 1 shift(s) cannot be read',
    });
  });

  it('says nobody is on call when the window has no shift, and states the scope', async () => {
    state.shifts.set('search', []);
    await start();

    const result = await kit.call('oncall_next', { team: 'search', at: AT, role: 'primary' });

    expect(result.structured).toMatchObject({
      current: null,
      next: null,
      coverage_at: 'none',
      ok: false,
      handoff_posted_for_current_shift: 'unknown',
      verdict_reason: `no primary shifts of team search at ${ONCALL_HOST} from 2026-12-02T10:00:00.000Z to 2026-12-09T10:00:00.000Z`,
    });
  });

  it('refuses a team the on-call API does not know with not_found, naming it', async () => {
    await start();

    const result = await kit.call('oncall_next', { team: 'ghosts', at: AT });

    expect(result.refusal).toBe('not_found');
    expect(result.text).toContain(`the on-call API at ${ONCALL_HOST} has no team ghosts`);
  });

  it('refuses a handoff without an approval and posts nothing', async () => {
    await start();

    const result = await kit.call('handoff_post', {
      team: 'payments',
      destination: { kind: 'channel', id: '#payments-oncall' },
      text: 'All quiet.',
    });

    expect(result.refusal).toBe('approval_required');
    expect(kit.requests).toEqual([]);
  });

  it('posts an approved handoff carrying the approval, the call and the requester, and the read shows it', async () => {
    await start();

    const posted = await kit.call(
      'handoff_post',
      { team: 'payments', destination: { kind: 'page', id: 'OPS-ONCALL' }, text: 'INC-2291 mitigated.' },
      { approval: 'apr-901', email: EMAIL },
    );

    expect(posted.isError, posted.text).toBe(false);
    const callId = posted.structured?.['call_id'];
    expect(posted.structured).toMatchObject({
      source: 'live',
      handoff_host: HANDOFF_HOST,
      post_id: 'post-1',
      url: 'https://wiki.example.com/posts/1',
      approval_id: 'apr-901',
      requested_by: EMAIL,
    });
    expect(state.received).toEqual([
      {
        team: 'payments',
        destination: { kind: 'page', id: 'OPS-ONCALL' },
        text: `INC-2291 mitigated.\n\nPosted by Agent Alex for ${EMAIL}; approval apr-901; call ${String(callId)}.`,
        metadata: { approval_id: 'apr-901', call_id: callId, requested_by: EMAIL },
      },
    ]);

    const read = await kit.call('oncall_next', { team: 'payments', at: AT });
    expect(read.structured).toMatchObject({
      last_handoff_state: 'posted',
      last_handoff: { id: 'post-1', approval_id: 'apr-901', requested_by: EMAIL },
      handoff_posted_for_current_shift: 'yes',
    });
  });

  it('still answers who is on call when the handoff endpoint fails, and says the handoff is unknown', async () => {
    state.handoffStatus = 500;
    await start();

    const result = await kit.call('oncall_next', { team: 'payments', at: AT });

    expect(result.structured).toMatchObject({
      ok: true,
      last_handoff_state: 'unknown',
      last_handoff_error: `${HANDOFF_HOST} answered HTTP 500 to GET /v1/posts`,
      handoff_posted_for_current_shift: 'unknown',
    });
    expect(JSON.stringify(result.structured)).not.toContain(HANDOFF_TOKEN);
  });

  it('refuses a rejected token with upstream_status naming the secret, never its value', async () => {
    await start({ ONCALL_API_TOKEN: 'wrong-oncall-0000', HANDOFF_API_TOKEN: 'wrong-handoff-0000' });

    const read = await kit.call('oncall_next', { team: 'payments', at: AT });
    const post = await kit.call(
      'handoff_post',
      { team: 'payments', destination: { kind: 'channel', id: 'c1' }, text: 'x' },
      { approval: 'apr-1' },
    );

    expect(read.refusal).toBe('upstream_status');
    expect(read.text).toContain('HTTP 401 to GET /v1/teams/payments/shifts: check ONCALL_API_TOKEN');
    expect(post.refusal).toBe('upstream_status');
    expect(post.text).toContain('HTTP 401 to POST /v1/posts: check HANDOFF_API_TOKEN');
    const seen = [read.text, post.text, ...logLines].join('\n');
    expect(seen).not.toContain('wrong-oncall-0000');
    expect(seen).not.toContain('wrong-handoff-0000');
  });

  it('refuses an on-call API outside egress, or over plain http, without calling it', async () => {
    await start({ ONCALL_API_URL: 'https://oncall.elsewhere.example.org' });
    expect((await kit.call('oncall_next', { team: 'payments', at: AT })).refusal).toBe('egress_denied');
    await kit.close();

    await start({ ONCALL_API_URL: `http://${ONCALL_HOST}` });
    expect((await kit.call('oncall_next', { team: 'payments', at: AT })).refusal).toBe('egress_denied');
    expect(kit.requests).toEqual([]);
  });

  it('keeps both tokens out of results and logs', async () => {
    await start();

    const read = await kit.call('oncall_next', { team: 'payments', at: AT });
    const post = await kit.call(
      'handoff_post',
      { team: 'payments', destination: { kind: 'channel', id: 'c1' }, text: 'x' },
      { approval: 'apr-2' },
    );

    const seen = [read.text, post.text, ...logLines].join('\n');
    expect(logLines.join('\n')).toContain('handoff posted');
    expect(seen).not.toContain(ONCALL_TOKEN);
    expect(seen).not.toContain(HANDOFF_TOKEN);
  });

  it('is not ready without the tokens, and names them', async () => {
    kit = await startTestPlugin(oncallHandoff(), { http: mocks(state) });

    expect(await kit.readiness()).toMatchObject({
      ready: false,
      reasons: ['secret_unset:HANDOFF_API_TOKEN', 'secret_unset:ONCALL_API_TOKEN'],
    });
    expect((await kit.call('oncall_next', { team: 'payments' })).refusal).toBe('not_ready');
  });
});
