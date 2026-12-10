// The smallest useful plugin. `node plugin.ts manifest` writes plugin.yaml; `node plugin.ts` serves.
import { pathToFileURL } from 'node:url';

import { z } from 'zod';

import { definePlugin, defineTool } from '../../src/index.ts';

const statusGet = defineTool({
  name: 'status_get',
  description: 'Returns the status of a service.',
  tier: 'read',
  input: z.object({ service: z.string().min(1).describe('Service name.') }),
  output: z.object({ service: z.string(), healthy: z.boolean(), checked_by: z.string() }),
  handler: ({ service }, ctx) => ({ service, healthy: true, checked_by: ctx.caller.sub }),
});

export const plugin = definePlugin({
  name: 'minimal',
  version: '0.1.0',
  tools: [statusGet],
});

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await plugin.run();
}
