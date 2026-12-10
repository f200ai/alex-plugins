import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { z } from 'zod';

import {
  annotationsForTier,
  CALLER_META_KEY,
  definePlugin,
  defineTool,
  MANIFEST_URI,
  type Caller,
  type PluginDefinition,
  type RunningPlugin,
  type Tier,
} from '../src/index.ts';
import {
  AUDIENCE,
  captureLogs,
  newSigner,
  OTHER_AUDIENCE,
  startInstall,
  type Install,
  type Signer,
} from './helpers.ts';

const SECRET_VALUE = 'tok-s3cr3t-value';

interface Harness {
  client: Client;
  running: RunningPlugin;
  logs: ReturnType<typeof captureLogs>;
  seen: Caller[];
}

describe('a plugin served over streamable HTTP', () => {
  let signer: Signer;
  let install: Install;
  const open: Harness[] = [];

  beforeAll(async () => {
    signer = await newSigner('key-1');
    install = await startInstall([signer.jwk]);
  });

  afterEach(async () => {
    for (const harness of open.splice(0)) {
      await harness.client.close();
      await harness.running.close();
    }
  });

  afterAll(async () => {
    await install.close();
  });

  async function start(
    overrides: Partial<PluginDefinition> = {},
    mode: 'legacy' | { pin: string } = { pin: '2026-07-28' },
  ): Promise<Harness> {
    const logs = captureLogs();
    const seen: Caller[] = [];
    const tools = [
      defineTool({
        name: 'erp_invoices_list',
        description: 'Lists ERP invoices for a month.',
        tier: 'read',
        input: z.object({ month: z.string().regex(/^[0-9]{4}-[0-9]{2}$/) }),
        output: z.object({ month: z.string(), count: z.number().int(), requested_by: z.string() }),
        handler: ({ month }, ctx) => {
          seen.push(ctx.caller);
          ctx.log.info('querying erp', { token_length: ctx.secrets.get('ERP_TOKEN').length });
          return { month, count: 3, requested_by: ctx.caller.sub };
        },
      }),
      defineTool({
        name: 'erp_ticket_open',
        description: 'Opens an ERP ticket.',
        tier: 'change',
        input: z.object({ title: z.string() }),
        output: z.object({ ticket_id: z.string() }),
        handler: () => ({ ticket_id: 'T-1', internal_note: 'dropped' }) as { ticket_id: string },
      }),
      defineTool({
        name: 'erp_invoice_delete',
        description: 'Deletes an ERP invoice.',
        tier: 'destructive',
        input: z.object({ id: z.string() }),
        output: z.object({ deleted: z.boolean() }),
        handler: ({ id }, ctx) => {
          if (id === 'undeclared') {
            ctx.secrets.get('AWS_SECRET_ACCESS_KEY');
          }
          if (id === 'wrong-shape') {
            return { deleted: 'yes' } as unknown as { deleted: boolean };
          }
          throw new Error(`invoice ${id} is locked`);
        },
      }),
    ];
    const plugin = definePlugin({
      name: 'acme-erp',
      version: '0.1.0',
      tools,
      secrets: [{ name: 'ERP_TOKEN', description: 'ERP service token.' }],
      caller: { issuer: install.issuer, audience: AUDIENCE },
      env: { ERP_TOKEN: SECRET_VALUE, AWS_SECRET_ACCESS_KEY: 'not-yours' },
      logSink: logs.sink,
      ...overrides,
    });
    const running = await plugin.serve({ port: 0, host: '127.0.0.1' });
    const client = new Client({ name: 'alex-test', version: '1.0.0' }, { versionNegotiation: { mode } });
    await client.connect(new StreamableHTTPClientTransport(new URL(running.url)));
    const harness = { client, running, logs, seen };
    open.push(harness);
    return harness;
  }

  const call = (harness: Harness, name: string, args: Record<string, unknown>, token?: string) =>
    harness.client.callTool({
      name,
      arguments: args,
      ...(token === undefined ? {} : { _meta: { [CALLER_META_KEY]: token } }),
    });

  const textOf = (result: Awaited<ReturnType<typeof call>>) =>
    result.content.map((block) => (block.type === 'text' ? block.text : '')).join('');

  it('negotiates protocol 2026-07-28', async () => {
    const { client } = await start();

    expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
    expect(client.getProtocolEra()).toBe('modern');
  });

  it('sends its description as the server description, and keeps it out of the manifest', async () => {
    const description = 'Reads and changes ERP invoices.';
    const { client } = await start({ description });

    const read = await client.readResource({ uri: MANIFEST_URI });

    expect(client.getServerVersion()).toMatchObject({ name: 'acme-erp', version: '0.1.0', description });
    expect(JSON.stringify(read.contents)).not.toContain(description);
  });

  it('still serves a 2025-era client, with the same caller check', async () => {
    const harness = await start({}, 'legacy');
    const token = await signer.mint(install.issuer, { call_id: 'call-legacy' });

    const accepted = await call(harness, 'erp_invoices_list', { month: '2026-11' }, token);
    const rejected = await call(harness, 'erp_invoices_list', { month: '2026-11' });

    expect(harness.client.getNegotiatedProtocolVersion()).toBe('2025-11-25');
    expect(accepted.structuredContent).toMatchObject({ requested_by: 'user-42' });
    expect(harness.seen.map((caller) => caller.callId)).toEqual(['call-legacy']);
    expect(rejected.isError).toBe(true);
  });

  it('lists every tool with the annotations of its tier', async () => {
    const { client } = await start();

    const { tools } = await client.listTools();

    expect(tools.map((tool) => [tool.name, tool.annotations])).toEqual([
      ['erp_invoices_list', { readOnlyHint: true, destructiveHint: false }],
      ['erp_ticket_open', { readOnlyHint: false, destructiveHint: false }],
      ['erp_invoice_delete', { readOnlyHint: false, destructiveHint: true }],
    ]);
  });

  // What pluginmanifest.Check compares: every listed tool is declared, none is missing, tiers agree.
  it('lists exactly the tools the manifest declares, each with the annotations of its declared tier', async () => {
    const { client } = await start();

    const { tools } = await client.listTools();
    const manifest = parse(
      ((await client.readResource({ uri: MANIFEST_URI })).contents[0] as { text: string }).text,
    ) as { tools: { name: string; tier: Tier; description: string }[] };

    expect(tools.map((tool) => tool.name).sort()).toEqual(manifest.tools.map((tool) => tool.name).sort());
    for (const declared of manifest.tools) {
      const listed = tools.find((tool) => tool.name === declared.name);
      expect(listed?.annotations).toEqual(annotationsForTier(declared.tier));
      expect(listed?.description).toBe(declared.description);
      expect(listed?.inputSchema).toMatchObject({ type: 'object' });
      expect(listed?.outputSchema).toMatchObject({ type: 'object' });
    }
  });

  it('serves the manifest at alex-plugin://manifest', async () => {
    const { client } = await start();

    const { resources } = await client.listResources();
    const { contents } = await client.readResource({ uri: MANIFEST_URI });

    expect(resources.map((resource) => resource.uri)).toEqual([MANIFEST_URI]);
    expect(contents).toHaveLength(1);
    expect(contents[0]).toMatchObject({ uri: MANIFEST_URI, mimeType: 'application/yaml' });
    expect(parse((contents[0] as { text: string }).text)).toMatchObject({
      name: 'acme-erp',
      version: '0.1.0',
      sdk: '1.1',
      secrets: [{ name: 'ERP_TOKEN', description: 'ERP service token.' }],
      audit: { arguments: 'hash' },
    });
  });

  it('runs a call with a valid token and hands the caller to the handler', async () => {
    const harness = await start();
    const token = await signer.mint(install.issuer, { call_id: 'call-77', approval_id: 'appr-9' });

    const result = await call(harness, 'erp_invoices_list', { month: '2026-11' }, token);

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ month: '2026-11', count: 3, requested_by: 'user-42' });
    expect(JSON.parse(textOf(result))).toEqual(result.structuredContent);
    expect(harness.seen).toHaveLength(1);
    expect(harness.seen[0]).toMatchObject({
      sub: 'user-42',
      email: 'olena@example.com',
      groups: ['sre', 'erp-readers'],
      callId: 'call-77',
      approvalId: 'appr-9',
      verified: true,
    });
  });

  it('rejects a call whose token was minted for another plugin, without running the handler', async () => {
    const harness = await start();
    const token = await signer.mint(install.issuer, { aud: OTHER_AUDIENCE });

    const result = await call(harness, 'erp_invoices_list', { month: '2026-11' }, token);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('caller token rejected (audience)');
    expect(result.structuredContent).toBeUndefined();
    expect(harness.seen).toEqual([]);
  });

  it('rejects a call with an expired token, without running the handler', async () => {
    const harness = await start();
    const token = await signer.mint(install.issuer, {}, -30);

    const result = await call(harness, 'erp_invoices_list', { month: '2026-11' }, token);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('caller token rejected (expired)');
    expect(harness.seen).toEqual([]);
  });

  it('rejects a call with no token', async () => {
    const harness = await start();

    const result = await call(harness, 'erp_invoices_list', { month: '2026-11' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('caller token rejected (missing)');
    expect(harness.seen).toEqual([]);
  });

  it('logs JSON lines with the call id, and never the token or a secret value', async () => {
    const harness = await start();
    const good = await signer.mint(install.issuer, { call_id: 'call-88' });
    const bad = await signer.mint(install.issuer, { aud: OTHER_AUDIENCE });

    await call(harness, 'erp_invoices_list', { month: '2026-11' }, good);
    await call(harness, 'erp_invoices_list', { month: '2026-11' }, bad);

    const records = harness.logs.records();
    const ofCall = records.filter((record) => record['call_id'] === 'call-88');
    expect(ofCall.map((record) => record['msg'])).toEqual(['tool call started', 'querying erp', 'tool call']);
    expect(ofCall[0]).toMatchObject({
      level: 'info',
      plugin: 'acme-erp',
      plugin_version: '0.1.0',
      tool: 'erp_invoices_list',
      sub: 'user-42',
      tier: 'read',
    });
    expect(ofCall[2]).toMatchObject({ outcome: 'ok', tool: 'erp_invoices_list' });
    expect(typeof ofCall[2]?.['duration_ms']).toBe('number');
    expect(records.find((record) => record['msg'] === 'caller rejected')).toMatchObject({
      level: 'warn',
      reason: 'audience',
      tool: 'erp_invoices_list',
    });
    const all = harness.logs.lines.join('\n');
    expect(all).not.toContain(good);
    expect(all).not.toContain(bad);
    expect(all).not.toContain(SECRET_VALUE);
  });

  it('returns only the declared output fields as structuredContent', async () => {
    const harness = await start();

    const result = await call(harness, 'erp_ticket_open', { title: 'Printer' }, await signer.mint(install.issuer));

    expect(result.structuredContent).toEqual({ ticket_id: 'T-1' });
  });

  it('answers a crash with a generic error naming the call, and logs the error with the call id', async () => {
    const harness = await start();
    const token = await signer.mint(install.issuer, { call_id: 'call-99' });

    const result = await call(harness, 'erp_invoice_delete', { id: 'INV-1' }, token);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('erp_invoice_delete: internal error (call call-99)');
    expect(textOf(result)).not.toContain('INV-1');
    expect(harness.logs.records().find((record) => record['outcome'] === 'crash')).toMatchObject({
      level: 'error',
      call_id: 'call-99',
      error: { name: 'Error', message: 'invoice INV-1 is locked' },
    });
  });

  it('refuses a result that does not match the output schema', async () => {
    const harness = await start();

    const result = await call(harness, 'erp_invoice_delete', { id: 'wrong-shape' }, await signer.mint(install.issuer));

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('erp_invoice_delete: the result does not match the declared output schema at deleted');
  });

  it('crashes a handler that asks for a secret it did not declare, and logs the name only', async () => {
    const harness = await start();

    const result = await call(harness, 'erp_invoice_delete', { id: 'undeclared' }, await signer.mint(install.issuer));

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('erp_invoice_delete: internal error (call call-0001)');
    expect(JSON.stringify(harness.logs.records())).toContain('secret AWS_SECRET_ACCESS_KEY is not declared');
    expect(harness.logs.lines.join('\n')).not.toContain('not-yours');
  });

  it('rejects arguments that do not match the input schema before the handler runs', async () => {
    const harness = await start();

    const outcome = await call(
      harness,
      'erp_invoices_list',
      { month: 'November' },
      await signer.mint(install.issuer),
    ).then(
      (result) => (result.isError ? 'rejected' : 'ran'),
      () => 'rejected',
    );

    expect(outcome).toBe('rejected');
    expect(harness.seen).toEqual([]);
  });

  it('answers the health check and nothing else outside /mcp', async () => {
    const { running } = await start();
    const base = running.url.replace(/\/mcp$/, '');

    const health = await fetch(`${base}/healthz`);
    const other = await fetch(`${base}/admin`);

    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok', plugin: 'acme-erp', version: '0.1.0' });
    expect(other.status).toBe(404);
  });

  it('runs without a token in insecure dev mode and marks the caller unverified', async () => {
    const harness = await start({ caller: 'insecure-dev' });

    const result = await call(harness, 'erp_invoices_list', { month: '2026-11' });

    expect(result.structuredContent).toMatchObject({ requested_by: 'dev' });
    expect(harness.seen[0]).toMatchObject({ sub: 'dev', verified: false });
    expect(harness.running.url).toContain('127.0.0.1');
    expect(harness.logs.records().some((record) => String(record['msg']).startsWith('insecure dev mode'))).toBe(true);
  });
});

describe('serve', () => {
  const tool = defineTool({
    name: 'status_get',
    description: 'Status of the plugin.',
    tier: 'read',
    input: z.object({}),
    output: z.object({ ok: z.boolean() }),
    handler: () => ({ ok: true }),
  });

  const readyz = async (running: { url: string }) => {
    const response = await fetch(running.url.replace(/\/mcp$/, '/readyz'));
    return { status: response.status, body: (await response.json()) as { ready: boolean; reasons: string[] } };
  };

  it('starts while a required secret or setting is unset, and /readyz names each one', async () => {
    const plugin = definePlugin({
      name: 'probe',
      version: '1.0.0',
      tools: [tool],
      secrets: [
        { name: 'ERP_TOKEN', description: 'ERP service token.' },
        { name: 'CMDB_KEY', description: 'Key of the CMDB.' },
      ],
      config: [
        { name: 'ERP_REGION', description: 'Region.', type: 'enum', enum: ['eu', 'us'], required: true },
        { name: 'ERP_PAGE', description: 'Page size.', type: 'number', default: 50 },
      ],
      caller: 'insecure-dev',
      env: { ERP_TOKEN: 'tok', ERP_PAGE: 'many' },
      logSink: () => {},
    });

    const running = await plugin.serve({ port: 0 });
    const { status, body } = await readyz(running);
    await running.close();

    expect(status).toBe(503);
    expect(body).toMatchObject({
      ready: false,
      reasons: ['config_invalid:ERP_PAGE', 'config_unset:ERP_REGION', 'secret_unset:CMDB_KEY'],
    });
  });

  it('is ready while an optional secret is unset', async () => {
    const plugin = definePlugin({
      name: 'probe',
      version: '1.0.0',
      tools: [tool],
      secrets: [
        { name: 'ERP_TOKEN', description: 'ERP service token.' },
        { name: 'CMDB_KEY', description: 'Key of the CMDB.', optional: true },
      ],
      caller: 'insecure-dev',
      env: { ERP_TOKEN: 'tok' },
      logSink: () => {},
    });

    const running = await plugin.serve({ port: 0 });
    const { status, body } = await readyz(running);
    await running.close();

    expect(status).toBe(200);
    expect(body).toMatchObject({ ready: true, reasons: [] });
  });

  it('is not ready while the JWKS of the install was never fetched', async () => {
    const plugin = definePlugin({
      name: 'probe',
      version: '1.0.0',
      tools: [tool],
      caller: { issuer: 'http://127.0.0.1:9', audience: AUDIENCE },
      env: {},
      logSink: () => {},
    });

    const running = await plugin.serve({ port: 0, host: '127.0.0.1' });
    const { status, body } = await readyz(running);
    await running.close();

    expect(status).toBe(503);
    expect(body.reasons).toEqual(['jwks_never_fetched']);
  });

  it('refuses to start without caller settings', async () => {
    const plugin = definePlugin({ name: 'probe', version: '1.0.0', tools: [tool], env: {}, logSink: () => {} });

    await expect(plugin.serve({ port: 0 })).rejects.toThrow('caller verification is not configured');
  });

  it('takes issuer and audience from the environment', async () => {
    const plugin = definePlugin({
      name: 'probe',
      version: '1.0.0',
      tools: [tool],
      env: { ALEX_ISSUER: 'https://alex.example', ALEX_PLUGIN_AUDIENCE: AUDIENCE, PORT: '0' },
      logSink: () => {},
    });

    const running = await plugin.serve({ host: '127.0.0.1' });

    expect(running.port).toBeGreaterThan(0);
    await running.close();
  });

  it('refuses a PORT that is not a port', async () => {
    const plugin = definePlugin({
      name: 'probe',
      version: '1.0.0',
      tools: [tool],
      caller: 'insecure-dev',
      env: { PORT: 'http' },
      logSink: () => {},
    });

    await expect(plugin.serve()).rejects.toThrow('PORT must be an integer from 0 to 65535');
  });
});
