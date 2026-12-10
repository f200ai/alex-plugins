import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createCmdbPlugin, plugin as cmdbPlugin } from '../examples/cmdb/plugin.ts';
import { startTestPlugin, type HttpMock, type TestPlugin } from '../src/testing.ts';
import { captureLogs } from './helpers.ts';

const CMDB_TOKEN = 'cmdb-test-token';
const fixture = join(fileURLToPath(new URL('..', import.meta.url)), 'examples', 'cmdb', 'plugin.yaml');

const tickets: Record<string, unknown>[] = [];

const cmdbMocks: HttpMock[] = [
  {
    method: 'GET',
    host: 'cmdb.example.com',
    path: '/api/v1/services/checkout',
    respond: {
      body: {
        owner_team: 'payments',
        owner_email: 'payments@example.com',
        on_call: 'olena@example.com',
        tier: 'tier-1',
      },
    },
  },
  { method: 'GET', host: 'cmdb.example.com', path: /^\/api\/v1\/services\//, respond: { status: 404, body: {} } },
  {
    method: 'POST',
    host: 'cmdb.example.com',
    path: '/api/v1/change-tickets',
    respond: async (request) => {
      const ticket = (await request.json()) as Record<string, unknown>;
      if (ticket['service'] !== 'checkout') {
        return { status: 404, body: { error: 'no such service' } };
      }
      tickets.push(ticket);
      return { status: 201, body: { id: `CHG-${tickets.length}`, status: 'new' } };
    },
  },
];

describe('the cmdb example plugin', () => {
  let kit: TestPlugin;
  const logs = captureLogs();

  beforeAll(async () => {
    kit = await startTestPlugin(createCmdbPlugin(), {
      env: { CMDB_TOKEN },
      http: cmdbMocks,
      logSink: logs.sink,
    });
  });

  afterAll(async () => {
    await kit.close();
  });

  it('has a committed plugin.yaml that matches the definition', async () => {
    if (process.env['UPDATE_FIXTURES'] === '1') {
      await writeFile(fixture, cmdbPlugin.manifestYaml(), 'utf8');
    }

    expect(await readFile(fixture, 'utf8')).toBe(cmdbPlugin.manifestYaml());
  });

  it('declares a read and a change, one secret, one setting and the CMDB host', () => {
    const manifest = cmdbPlugin.manifest();

    expect(manifest.name).toBe('acme-cmdb');
    expect(manifest.tools.map((tool) => [tool.name, tool.tier])).toEqual([
      ['service_owner_find', 'read'],
      ['change_ticket_create', 'change'],
    ]);
    expect(manifest.secrets).toEqual([{ name: 'CMDB_TOKEN', description: 'Bearer token of the CMDB API.' }]);
    expect(manifest.config?.map((setting) => setting.name)).toEqual(['CMDB_URL']);
    expect(manifest.egress).toEqual(['cmdb.example.com']);
  });

  it('is ready with the token set and the default CMDB URL', async () => {
    expect(await kit.readiness()).toEqual({ status: 200, ready: true, reasons: [] });
  });

  it('finds the owner of a service for the caller, sending the token', async () => {
    const result = await kit.call('service_owner_find', { service: 'checkout' }, { sub: 'user-42' });

    expect(result.isError).toBe(false);
    expect(result.structured).toEqual({
      service: 'checkout',
      found: true,
      owner: { team: 'payments', email: 'payments@example.com', on_call: 'olena@example.com', tier: 'tier-1' },
      source: 'https://cmdb.example.com',
      asked_by: 'user-42',
    });
  });

  it('says a service is not found instead of failing', async () => {
    const result = await kit.call('service_owner_find', { service: 'nonexistent' });

    expect(result.isError).toBe(false);
    expect(result.structured).toMatchObject({ service: 'nonexistent', found: false });
    expect(result.structured).not.toHaveProperty('owner');
  });

  it('refuses a change without an approval, before any request', async () => {
    const before = kit.requests.length;

    const result = await kit.call('change_ticket_create', { service: 'checkout', summary: 'Raise the pod limit' });

    expect(result.refusal).toBe('approval_required');
    expect(result.text).toContain('needs an approval in Alex');
    expect(kit.requests).toHaveLength(before);
  });

  it('creates the ticket for the caller once the call is approved', async () => {
    const result = await kit.call(
      'change_ticket_create',
      { service: 'checkout', summary: 'Raise the pod limit' },
      { approval: 'apr_7', sub: 'user-42' },
    );

    expect(result.isError).toBe(false);
    expect(result.structured).toEqual({
      ticket_id: `CHG-${tickets.length}`,
      status: 'new',
      service: 'checkout',
      requested_by: 'user-42',
      approval_id: 'apr_7',
    });
    expect(tickets.at(-1)).toMatchObject({ service: 'checkout', requested_by: 'user-42', approval_id: 'apr_7' });
  });

  it('reports a CMDB 404 on a change as a not_found refusal', async () => {
    const result = await kit.call(
      'change_ticket_create',
      { service: 'nonexistent', summary: 'Raise the pod limit' },
      { approval: true },
    );

    expect(result.refusal).toBe('not_found');
  });

  it('logs each call with the plugin version, never the CMDB token', () => {
    expect(logs.records()).toContainEqual(
      expect.objectContaining({
        msg: 'tool call',
        outcome: 'ok',
        plugin: 'acme-cmdb',
        plugin_version: '0.2.0',
        tool: 'change_ticket_create',
      }),
    );
    expect(logs.lines.join('\n')).not.toContain(CMDB_TOKEN);
    expect(kit.requests.every((request) => request.url.startsWith('https://cmdb.example.com/'))).toBe(true);
  });
});

describe('the cmdb example plugin in fixture mode', () => {
  it('answers from fixtures without the token, and still refuses an unapproved change', async () => {
    const kit = await startTestPlugin(createCmdbPlugin(), { fixtures: true });

    const read = await kit.call('service_owner_find', { service: 'checkout' });
    const change = await kit.call('change_ticket_create', { service: 'checkout', summary: 'Raise the pod limit' });
    const readiness = await kit.readiness();
    await kit.close();

    expect(read.structured).toMatchObject({ found: true, source: 'fixture' });
    expect(change.refusal).toBe('approval_required');
    expect(readiness.ready).toBe(true);
    expect(kit.requests).toEqual([]);
  });
});
