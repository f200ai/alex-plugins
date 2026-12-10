// The cmdb example plugin: a read and an approved change against a CMDB. `node plugin.ts manifest` writes
// plugin.yaml; `node plugin.ts` serves. CMDB_URL (a setting) is the CMDB's base URL, CMDB_TOKEN (a secret)
// its bearer token. ALEX_PLUGIN_FIXTURES=1 serves the fixtures below instead. README.md has the rest.
import { pathToFileURL } from 'node:url';

import { z } from 'zod';

import {
  definePlugin,
  defineTool,
  requireApproval,
  ToolRefusal,
  type Plugin,
  type PluginDefinition,
  type ToolContext,
} from '../../src/index.ts';

export const DEFAULT_CMDB_URL = 'https://cmdb.example.com';

const SERVICE_NAME = z
  .string()
  .regex(/^[a-z0-9-]{1,63}$/)
  .describe('Service name as the CMDB spells it: lower-case letters, digits and dashes.');

const OWNER = z.object({ team: z.string(), email: z.string(), on_call: z.string(), tier: z.string() });

function cmdbUrl(ctx: ToolContext, path: string): string {
  return `${ctx.config.string('CMDB_URL').replace(/\/+$/, '')}${path}`;
}

function headers(ctx: ToolContext): Record<string, string> {
  return { authorization: `Bearer ${ctx.secrets.get('CMDB_TOKEN')}`, 'x-request-id': ctx.callId };
}

const serviceOwnerFind = defineTool({
  name: 'service_owner_find',
  title: 'Find the owner of a service',
  description: 'Finds who owns a service in the CMDB: the team, its mailbox, the person on call and the tier.',
  tier: 'read',
  idempotent: true,
  input: z.object({ service: SERVICE_NAME }),
  output: z.object({
    service: z.string(),
    found: z.boolean().describe('False when the CMDB has no such service; owner is then absent.'),
    owner: OWNER.optional(),
    source: z.string().describe('The CMDB that answered, or fixture.'),
    asked_by: z.string(),
  }),
  examples: [{ arguments: { service: 'checkout' }, description: 'Who owns the checkout service.' }],
  handler: async ({ service }, ctx) => {
    const base = { service, source: ctx.config.string('CMDB_URL'), asked_by: ctx.caller.sub };
    const answer = await ctx.http.request(cmdbUrl(ctx, `/api/v1/services/${service}`), { headers: headers(ctx) });
    if (answer.status === 404) {
      return { ...base, found: false };
    }
    if (!answer.ok) {
      throw new ToolRefusal('upstream_status', `the CMDB answered HTTP ${answer.status} for service ${service}`);
    }
    const body = answer.json<Record<string, unknown>>();
    return {
      ...base,
      found: true,
      owner: {
        team: String(body['owner_team']),
        email: String(body['owner_email']),
        on_call: String(body['on_call']),
        tier: String(body['tier']),
      },
    };
  },
});

const changeTicketCreate = defineTool({
  name: 'change_ticket_create',
  title: 'Open a change ticket',
  description: 'Opens a change ticket for a service in the CMDB, on behalf of the caller.',
  tier: 'change',
  input: z.object({
    service: SERVICE_NAME,
    summary: z.string().min(5).max(200).describe('What will change, in one line.'),
  }),
  output: z.object({
    ticket_id: z.string(),
    status: z.string(),
    service: z.string(),
    requested_by: z.string(),
    approval_id: z.string(),
  }),
  examples: [
    {
      arguments: { service: 'checkout', summary: 'Raise the pod limit to 12' },
      description: 'A change ticket for the checkout service.',
    },
  ],
  handler: async ({ service, summary }, ctx) => {
    const approvalId = requireApproval(ctx);
    const created = await ctx.http.sendJson<Record<string, unknown>>(
      'POST',
      cmdbUrl(ctx, '/api/v1/change-tickets'),
      { service, summary, requested_by: ctx.caller.sub, approval_id: approvalId },
      { headers: headers(ctx) },
    );
    return {
      ticket_id: String(created['id']),
      status: String(created['status']),
      service,
      requested_by: ctx.caller.sub,
      approval_id: approvalId,
    };
  },
});

export function createCmdbPlugin(options: Pick<PluginDefinition, 'caller' | 'env' | 'logSink'> = {}): Plugin {
  return definePlugin({
    name: 'acme-cmdb',
    version: '0.2.0',
    tools: [serviceOwnerFind, changeTicketCreate],
    secrets: [{ name: 'CMDB_TOKEN', description: 'Bearer token of the CMDB API.' }],
    config: [
      {
        name: 'CMDB_URL',
        description: 'Base URL of the CMDB API. Its host must be in egress.',
        type: 'string',
        default: DEFAULT_CMDB_URL,
      },
    ],
    egress: ['cmdb.example.com'],
    fixtures: {
      service_owner_find: (args, ctx) => ({
        service: (args as { service: string }).service,
        found: true,
        owner: { team: 'payments', email: 'payments@example.com', on_call: 'olena@example.com', tier: 'tier-1' },
        source: 'fixture',
        asked_by: ctx.caller.sub,
      }),
      change_ticket_create: (args, ctx) => ({
        ticket_id: 'CHG-0001',
        status: 'new',
        service: (args as { service: string }).service,
        requested_by: ctx.caller.sub,
        approval_id: requireApproval(ctx),
      }),
    },
    ...options,
  });
}

// CMDB_PLUGIN_CALLER=insecure-dev serves without checking caller tokens, on loopback only: for a dev
// install on the same host that does not sign caller tokens yet. Alex still gates the change.
export const plugin = createCmdbPlugin(
  process.env['CMDB_PLUGIN_CALLER'] === 'insecure-dev' ? { caller: 'insecure-dev' } : {},
);

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await plugin.run();
}
