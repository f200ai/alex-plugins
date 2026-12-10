// The plugin: one change tool. It runs only through an approval in Alex (requireApproval) and is not
// idempotent: a repeat opens a second ticket. TICKETS_API_URL (a setting) is the API's base URL,
// TICKETS_API_TOKEN (a secret) its bearer token. `npm start` serves MCP on $PORT; `npm run manifest`
// writes plugin.yaml from this definition.
import { pathToFileURL } from 'node:url';

import { definePlugin, defineTool, requireApproval, type ToolContext } from '@f200/alex-plugin';
import { z } from 'zod';

export const DEFAULT_TICKETS_API_URL = 'https://tickets.example.com';

function apiUrl(ctx: ToolContext, path: string): string {
  return `${ctx.config.string('TICKETS_API_URL').replace(/\/+$/, '')}${path}`;
}

const output = z.object({
  ticket_id: z.string(),
  service: z.string(),
  requested_by: z.string(),
  approval_id: z.string(),
});

const changeTicketCreate = defineTool({
  name: 'change_ticket_create',
  title: 'Open a change ticket',
  description: 'Opens a change ticket for a service, on behalf of the caller, once the change is approved.',
  tier: 'change',
  idempotent: false,
  input: z.object({
    service: z
      .string()
      .regex(/^[a-z0-9-]{1,63}$/)
      .describe('Service name: lower-case letters, digits and dashes.'),
    summary: z.string().min(5).max(200).describe('What will change, in one line.'),
  }),
  output,
  examples: [
    {
      arguments: { service: 'billing', summary: 'Raise the pod limit to 12' },
      description: 'A change ticket for the billing service.',
    },
  ],
  handler: async ({ service, summary }, ctx) => {
    const approvalId = requireApproval(ctx);
    const created = await ctx.http.sendJson<{ id?: unknown }>(
      'POST',
      apiUrl(ctx, '/api/v1/tickets'),
      { service, summary, requested_by: ctx.caller.sub, approval_id: approvalId },
      { headers: { authorization: `Bearer ${ctx.secrets.get('TICKETS_API_TOKEN')}`, 'idempotency-key': ctx.callId } },
    );
    return { ticket_id: String(created.id), service, requested_by: ctx.caller.sub, approval_id: approvalId };
  },
});

export const plugin = definePlugin({
  name: 'my-plugin',
  version: '0.1.0',
  description: 'Replace with one line on what this plugin does.',
  tools: [changeTicketCreate],
  secrets: [{ name: 'TICKETS_API_TOKEN', description: 'Bearer token of the tickets API.' }],
  config: [
    {
      name: 'TICKETS_API_URL',
      description: 'Base URL of the tickets API. Its host must be in egress.',
      type: 'string',
      default: DEFAULT_TICKETS_API_URL,
    },
  ],
  egress: ['tickets.example.com'],
  // ALEX_PLUGIN_FIXTURES=1 serves these instead of the handlers. A change fixture still asks for the approval.
  fixtures: {
    change_ticket_create: (args, ctx) => ({
      ticket_id: 'CHG-0001',
      service: (args as { service: string }).service,
      requested_by: ctx.caller.sub,
      approval_id: requireApproval(ctx),
    }),
  },
});

// No argument serves MCP. `manifest [file]` writes plugin.yaml. Tests import `plugin` without serving it.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await plugin.run();
}
