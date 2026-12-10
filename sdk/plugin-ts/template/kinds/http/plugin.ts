// The plugin: one read tool over an HTTPS API. STATUS_API_URL (a setting) is the API's base URL,
// STATUS_API_TOKEN (a secret) its bearer token; every host called is in egress. `npm start` serves MCP
// on $PORT; `npm run manifest` writes plugin.yaml from this definition.
import { pathToFileURL } from 'node:url';

import { definePlugin, defineTool, envelopeShape, type ToolContext } from '@f200/alex-plugin';
import { z } from 'zod';

export const DEFAULT_STATUS_API_URL = 'https://status.example.com';

function apiUrl(ctx: ToolContext, path: string): string {
  return `${ctx.config.string('STATUS_API_URL').replace(/\/+$/, '')}${path}`;
}

const serviceStatusGet = defineTool({
  name: 'service_status_get',
  title: 'Get the status of a service',
  description: 'Returns the status of a service as the status API reports it, with the source and its age.',
  tier: 'read',
  idempotent: true,
  input: z.object({
    service: z
      .string()
      .regex(/^[a-z0-9-]{1,63}$/)
      .describe('Service name: lower-case letters, digits and dashes.'),
  }),
  output: z.object({ ...envelopeShape, service: z.string(), healthy: z.boolean(), status: z.string() }),
  examples: [{ arguments: { service: 'billing' }, description: 'The status of the billing service.' }],
  handler: async ({ service }, ctx) => {
    ctx.progress(0.1, 'asking the status API');
    const body = await ctx.http.getJson<{ status?: unknown }>(apiUrl(ctx, `/api/v1/services/${service}/status`), {
      headers: { authorization: `Bearer ${ctx.secrets.get('STATUS_API_TOKEN')}` },
    });
    const status = String(body.status ?? 'unknown');
    return {
      ...ctx.envelope({ subject: `service ${service}`, source: new URL(apiUrl(ctx, '/')).host, complete: true }),
      service,
      healthy: status === 'ok',
      status,
    };
  },
});

export const plugin = definePlugin({
  name: 'my-plugin',
  version: '0.1.0',
  description: 'Replace with one line on what this plugin does.',
  tools: [serviceStatusGet],
  secrets: [{ name: 'STATUS_API_TOKEN', description: 'Bearer token of the status API.' }],
  config: [
    {
      name: 'STATUS_API_URL',
      description: 'Base URL of the status API. Its host must be in egress.',
      type: 'string',
      default: DEFAULT_STATUS_API_URL,
    },
  ],
  egress: ['status.example.com'],
  // ALEX_PLUGIN_FIXTURES=1 serves these instead of the handlers; `alex plugin test` turns it on when fixtures/ has files.
  fixtures: {
    service_status_get: (args, ctx) => {
      const { service } = args as { service: string };
      return {
        ...ctx.envelope({ subject: `service ${service}`, source: 'fixture', complete: true }),
        service,
        healthy: true,
        status: 'ok',
      };
    },
  },
});

// No argument serves MCP. `manifest [file]` writes plugin.yaml. Tests import `plugin` without serving it.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await plugin.run();
}
