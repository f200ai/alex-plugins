// End to end with the SDK's test kit: it plays Alex (a signed caller token per call) and answers ctx.http
// with a stateful mock of the status page API at the default URL.
import { startTestPlugin, type HttpMock, type TestPlugin } from '@f200/alex-plugin/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { STATUS_HOST, statusPage } from '../src/plugin.ts';

const NOW = new Date('2026-12-01T10:00:00Z');
const TOKEN = 'status-test-token-4c1e';
const EMAIL = 'requester@example.com';

interface Api {
  components: Record<string, unknown>[];
  incidents: Record<string, unknown>[];
  /** Bodies of every POST and PATCH, as sent. */
  received: Record<string, unknown>[];
  /** When set, every request is answered with this status. */
  failWith?: number;
}

function mocks(api: Api): HttpMock[] {
  const authorized = (request: Request) => request.headers.get('authorization') === `Bearer ${TOKEN}`;
  const setStatus = (ids: unknown, status: unknown) => {
    for (const c of api.components) {
      if ((ids as string[]).includes(c['id'] as string)) {
        c['status'] = status;
      }
    }
  };
  const guard = (request: Request) =>
    api.failWith !== undefined
      ? { status: api.failWith, body: { error: `token ${TOKEN}` } }
      : authorized(request)
        ? undefined
        : { status: 401, body: {} };
  const byPath = (request: Request) =>
    api.incidents.find((i) => i['id'] === decodeURIComponent(new URL(request.url).pathname.split('/')[3] ?? ''));

  return [
    {
      method: 'GET',
      host: STATUS_HOST,
      path: '/v1/components',
      respond: (request) => guard(request) ?? { body: { components: api.components } },
    },
    {
      method: 'GET',
      host: STATUS_HOST,
      path: '/v1/incidents',
      respond: (request) =>
        guard(request) ??
        (new URL(request.url).searchParams.get('status') === 'open'
          ? { body: { incidents: api.incidents.filter((i) => i['status'] !== 'resolved') } }
          : { status: 400, body: {} }),
    },
    {
      method: 'POST',
      host: STATUS_HOST,
      path: '/v1/incidents',
      respond: async (request) => {
        const refused = guard(request);
        if (refused !== undefined) {
          return refused;
        }
        const body = (await request.json()) as Record<string, unknown>;
        api.received.push(body);
        const created = {
          id: `inc-${api.incidents.length + 100}`,
          title: body['title'],
          status: body['status'],
          impact: body['impact'],
          component_ids: body['component_ids'],
          created_at: '2026-12-01T10:00:05Z',
          metadata: body['metadata'],
        };
        api.incidents.push(created);
        setStatus(body['component_ids'], body['component_status']);
        return { status: 201, body: created };
      },
    },
    {
      method: 'GET',
      host: STATUS_HOST,
      path: /^\/v1\/incidents\/[^/]+$/,
      respond: (request) => {
        const found = byPath(request);
        return guard(request) ?? (found === undefined ? { status: 404, body: {} } : { body: found });
      },
    },
    {
      method: 'PATCH',
      host: STATUS_HOST,
      path: /^\/v1\/incidents\/[^/]+$/,
      respond: async (request) => {
        const refused = guard(request);
        const found = byPath(request);
        if (refused !== undefined || found === undefined) {
          return refused ?? { status: 404, body: {} };
        }
        const body = (await request.json()) as Record<string, unknown>;
        api.received.push(body);
        found['status'] = body['status'];
        found['resolved_at'] = '2026-12-01T10:00:06Z';
        setStatus(found['component_ids'], body['component_status']);
        return { body: found };
      },
    },
  ];
}

describe('status-page against a live-shaped status page API', () => {
  let kit: TestPlugin;
  let api: Api;
  let logLines: string[];

  async function start(env: Record<string, string> = {}) {
    kit = await startTestPlugin(statusPage({ now: () => NOW }), {
      env: { STATUS_API_TOKEN: TOKEN, ...env },
      http: mocks(api),
      logSink: (line) => logLines.push(line),
    });
  }

  const sent = () =>
    kit.requests.map((request) => `${request.method} ${new URL(request.url).pathname}${new URL(request.url).search}`);

  beforeEach(() => {
    logLines = [];
    api = {
      // Out of order on purpose: the plugin sorts.
      components: [
        { id: 'search', name: 'Product search', group: 'Shop', status: 'operational' },
        { id: 'payments', name: 'Card payments', group: 'Shop', status: 'operational' },
        { id: 'api-gateway', name: 'API gateway', group: 'Core', status: 'operational' },
      ],
      incidents: [],
      received: [],
    };
  });

  afterEach(async () => {
    await kit.close();
  });

  it('says operational with counts when every component is, naming the host and the time', async () => {
    await start();

    const result = await kit.call('component_status', {});

    expect(result.isError).toBe(false);
    expect(result.structured).toMatchObject({
      source: 'live',
      status_host: STATUS_HOST,
      checked_at: '2026-12-01T10:00:00.000Z',
      scope: `the status page at ${STATUS_HOST}`,
      component_count: 3,
      counts: { operational: 3, unknown: 0 },
      verdict: 'operational',
      ok: true,
      verdict_reason: `all 3 components in the status page at ${STATUS_HOST} are operational`,
      not_ok_components: [],
      open_incident_count: 0,
    });
    expect(sent().sort()).toEqual(['GET /v1/components', 'GET /v1/incidents?status=open']);
  });

  it('counts a status the page does not define as unknown, which is not ok', async () => {
    api.components.push({ id: 'sync', name: 'Stock sync', group: 'Core', status: 'no_data' });
    await start();

    const result = await kit.call('component_status', { group: 'Core' });

    expect(result.structured).toMatchObject({
      verdict: 'unknown',
      ok: false,
      counts: { unknown: 1, operational: 1 },
      not_ok_components: [{ id: 'sync', status: 'unknown', reported_status: 'no_data' }],
      verdict_reason: `1 of 2 components in group Core of the status page at ${STATUS_HOST} report an unknown status`,
    });
  });

  it('puts the worst status first and names a degraded verdict', async () => {
    api.components.push(
      { id: 'mobile', name: 'Mobile app', group: 'Apps', status: 'degraded_performance' },
      { id: 'checkout', name: 'Checkout', group: 'Shop', status: 'major_outage' },
    );
    await start();

    const result = await kit.call('component_status', {});

    expect(result.structured).toMatchObject({
      verdict: 'degraded',
      ok: false,
      not_ok_count: 2,
      not_ok_components: [{ id: 'checkout' }, { id: 'mobile' }],
      verdict_reason: `2 of 5 components in the status page at ${STATUS_HOST} are not operational`,
    });
  });

  it('states the scope of an empty result and calls it unknown', async () => {
    await start();

    const result = await kit.call('component_status', { group: 'Nowhere' });

    expect(result.structured).toMatchObject({
      component_count: 0,
      verdict: 'unknown',
      ok: false,
      verdict_reason: `group Nowhere of the status page at ${STATUS_HOST} lists no components`,
    });
  });

  it('refuses both change tools without an approval and sends nothing', async () => {
    await start();

    const post = await kit.call('incident_post', {
      title: 'Payments down',
      message: 'Investigating.',
      impact: 'critical',
      component_ids: ['payments'],
    });
    const resolve = await kit.call('incident_resolve', { incident_id: 'inc-1', message: 'Fixed.' });

    expect(post.refusal).toBe('approval_required');
    expect(resolve.refusal).toBe('approval_required');
    expect(kit.requests).toEqual([]);
  });

  it('refuses component ids the page does not have with not_found, naming them, and posts nothing', async () => {
    await start();

    const result = await kit.call(
      'incident_post',
      { title: 'x', message: 'y', impact: 'minor', component_ids: ['payments', 'ghost', 'alpha'] },
      { approval: 'apr-1' },
    );

    expect(result.refusal).toBe('not_found');
    expect(result.text).toContain(
      `the status page at ${STATUS_HOST} has no component alpha, ghost; nothing was posted`,
    );
    expect(api.received).toEqual([]);
  });

  it('posts an approved incident carrying the approval, resolves it, and the read shows both', async () => {
    await start();

    const posted = await kit.call(
      'incident_post',
      { title: 'Payments down', message: 'Investigating.', impact: 'critical', component_ids: ['payments', 'search'] },
      { approval: 'apr-901', email: EMAIL },
    );

    expect(posted.isError).toBe(false);
    const callId = posted.structured?.['call_id'] as string;
    expect(posted.structured).toMatchObject({
      source: 'live',
      status_host: STATUS_HOST,
      incident_id: 'inc-100',
      components: [
        { id: 'payments', status_before: 'operational', status_after: 'major_outage' },
        { id: 'search', status_before: 'operational', status_after: 'major_outage' },
      ],
      approval_id: 'apr-901',
      requested_by: EMAIL,
    });
    expect(api.received).toEqual([
      {
        title: 'Payments down',
        message: `Investigating.\n\nPosted by Agent Alex for ${EMAIL}; approval apr-901; call ${callId}.`,
        impact: 'critical',
        status: 'investigating',
        component_ids: ['payments', 'search'],
        component_status: 'major_outage',
        metadata: { approval_id: 'apr-901', call_id: callId, requested_by: EMAIL },
      },
    ]);

    const during = await kit.call('component_status', {});
    expect(during.structured).toMatchObject({
      verdict: 'degraded',
      counts: { major_outage: 2, operational: 1 },
      open_incidents: [{ id: 'inc-100', approval_id: 'apr-901', requested_by: EMAIL }],
    });

    const resolved = await kit.call(
      'incident_resolve',
      { incident_id: 'inc-100', message: 'Fixed.' },
      { approval: 'apr-902' },
    );
    expect(resolved.structured).toMatchObject({
      incident_id: 'inc-100',
      resolved_at: '2026-12-01T10:00:06Z',
      components_restored: ['payments', 'search'],
      opened_with_approval_id: 'apr-901',
      approval_id: 'apr-902',
    });

    const after = await kit.call('component_status', {});
    expect(after.structured).toMatchObject({ verdict: 'operational', ok: true, open_incident_count: 0 });

    const again = await kit.call(
      'incident_resolve',
      { incident_id: 'inc-100', message: 'Fixed.' },
      { approval: 'apr-903' },
    );
    expect(again.refusal).toBe('invalid_request');
    expect(again.text).toContain(`incident inc-100 at ${STATUS_HOST} is already resolved`);
  });

  it('refuses an incident the page does not have with not_found', async () => {
    await start();

    const result = await kit.call('incident_resolve', { incident_id: 'inc-404', message: 'x' }, { approval: 'apr-1' });

    expect(result.refusal).toBe('not_found');
    expect(result.text).toContain(`the status page at ${STATUS_HOST} has no incident inc-404; nothing was changed`);
  });

  it('says a token was refused, naming the secret, without showing it', async () => {
    await start({ STATUS_API_TOKEN: 'wrong-status-0000' });

    const read = await kit.call('component_status', {});

    expect(read.refusal).toBe('upstream_status');
    expect(read.text).toContain('HTTP 401 to GET /v1/components: check STATUS_API_TOKEN and its scope');
    expect([JSON.stringify(read), ...logLines].join('\n')).not.toContain('wrong-status-0000');
  });

  it('names an upstream error status and keeps the token out of results and logs', async () => {
    api.failWith = 500;
    await start();

    const read = await kit.call('component_status', {});

    expect(read.refusal).toBe('upstream_status');
    expect([JSON.stringify(read), ...logLines].join('\n')).not.toContain(TOKEN);
  });

  it('refuses a URL outside egress, or plain http, before any request', async () => {
    await start({ STATUS_API_URL: 'https://status.elsewhere.example.com' });
    const other = await kit.call('component_status', {});
    await kit.close();
    await start({ STATUS_API_URL: `http://${STATUS_HOST}` });
    const plain = await kit.call('component_status', {});

    expect(other.refusal).toBe('egress_denied');
    expect(plain.refusal).toBe('egress_denied');
    expect(kit.requests).toEqual([]);
  });

  it('is not ready without the token, and names it', async () => {
    kit = await startTestPlugin(statusPage(), { env: {} });

    expect(await kit.readiness()).toMatchObject({ ready: false, reasons: ['secret_unset:STATUS_API_TOKEN'] });
  });
});
