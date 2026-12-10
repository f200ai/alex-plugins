import { startTestPlugin, type TestPlugin } from '@f200/alex-plugin/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { plugin } from '../plugin.ts';

const env = { STATUS_API_TOKEN: 'test-token' };

let kit: TestPlugin | undefined;

afterEach(async () => {
  await kit?.close();
  kit = undefined;
});

describe('service_status_get', () => {
  it('reads the status over HTTPS with the bearer token and names the source', async () => {
    kit = await startTestPlugin(plugin, {
      env,
      http: [
        {
          method: 'GET',
          host: 'status.example.com',
          path: '/api/v1/services/billing/status',
          respond: (request) => ({
            status: request.headers.get('authorization') === 'Bearer test-token' ? 200 : 401,
            body: { status: 'ok' },
          }),
        },
      ],
    });

    const result = await kit.call('service_status_get', { service: 'billing' });

    expect(result.isError).toBe(false);
    expect(result.structured).toMatchObject({
      subject: 'service billing',
      source: 'status.example.com',
      complete: true,
      service: 'billing',
      healthy: true,
      status: 'ok',
    });
    expect(kit.requests.map((r) => r.url)).toEqual(['https://status.example.com/api/v1/services/billing/status']);
  });

  it('refuses with not_found when the API has no such service', async () => {
    kit = await startTestPlugin(plugin, {
      env,
      http: [{ host: 'status.example.com', path: /\/services\//, respond: { status: 404, body: {} } }],
    });

    const result = await kit.call('service_status_get', { service: 'nope' });

    expect(result.refusal).toBe('not_found');
  });

  it('is not ready without the token', async () => {
    kit = await startTestPlugin(plugin);

    expect(await kit.readiness()).toMatchObject({ ready: false, reasons: ['secret_unset:STATUS_API_TOKEN'] });
  });

  it('serves the fixture in fixture mode, marked as such', async () => {
    kit = await startTestPlugin(plugin, { fixtures: true });

    const result = await kit.call('service_status_get', { service: 'billing' });

    expect(result.structured).toMatchObject({ service: 'billing', source: 'fixture' });
    expect(kit.requests).toEqual([]);
  });
});
