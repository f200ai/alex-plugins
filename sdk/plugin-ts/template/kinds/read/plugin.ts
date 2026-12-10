// The plugin: one file that defines the tools and serves them. `npm start` serves MCP on $PORT;
// `npm run manifest` writes plugin.yaml from this definition.
import { pathToFileURL } from 'node:url';

import { definePlugin, defineTool } from '@f200/alex-plugin';
import { z } from 'zod';

const statusGet = defineTool({
  name: 'status_get',
  title: 'Get the status of a service',
  description: 'Returns the status of a service and who asked for it.',
  tier: 'read',
  idempotent: true,
  input: z.object({ service: z.string().min(1).describe('Service name.') }),
  output: z.object({ service: z.string(), healthy: z.boolean(), checked_by: z.string() }),
  examples: [{ arguments: { service: 'billing' }, description: 'The status of the billing service.' }],
  handler: ({ service }, ctx) => ({ service, healthy: true, checked_by: ctx.caller.sub }),
});

export const plugin = definePlugin({
  name: 'my-plugin',
  version: '0.1.0',
  description: 'Replace with one line on what this plugin does.',
  tools: [statusGet],
  // ALEX_PLUGIN_FIXTURES=1 serves these instead of the handlers; `alex plugin test` turns it on when fixtures/ has files.
  fixtures: {
    status_get: (args, ctx) => ({
      service: (args as { service: string }).service,
      healthy: true,
      checked_by: ctx.caller.sub,
    }),
  },
});

// No argument serves MCP. `manifest [file]` writes plugin.yaml. Tests import `plugin` without serving it.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await plugin.run();
}
