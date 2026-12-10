// The plugin: one verdict tool. It answers a yes/no question with the partition behind it: what passed,
// what failed and what could not be read (unknown counts as not ok). The rule is code, never a model.
// `npm start` serves MCP on $PORT; `npm run manifest` writes plugin.yaml from this definition.
import { pathToFileURL } from 'node:url';

import { definePlugin, defineTool, verdict, verdictShape, type VerdictItem } from '@f200/alex-plugin';
import { z } from 'zod';

export const MAX_AGE_DAYS = 90;

const secretItem = z.object({
  name: z.string().min(1).describe('Secret name.'),
  rotated_days_ago: z.number().int().min(0).optional().describe('Days since the last rotation; absent when unknown.'),
});

/** The rule: a secret passes when it was rotated within maxAgeDays; an unknown age is unknown, not a pass. */
export function rotationVerdict(secrets: readonly z.infer<typeof secretItem>[], maxAgeDays: number) {
  const passed: string[] = [];
  const failed: VerdictItem[] = [];
  const unknown: VerdictItem[] = [];
  for (const secret of secrets) {
    if (secret.rotated_days_ago === undefined) {
      unknown.push({ id: secret.name, reason: 'the last rotation is not known' });
    } else if (secret.rotated_days_ago > maxAgeDays) {
      failed.push({ id: secret.name, reason: `rotated ${secret.rotated_days_ago} days ago, over ${maxAgeDays}` });
    } else {
      passed.push(secret.name);
    }
  }
  return verdict({
    subject: `rotation of ${secrets.length} secret(s), at most ${maxAgeDays} days`,
    passed,
    failed,
    unknown,
  });
}

const secretRotationCheck = defineTool({
  name: 'secret_rotation_check',
  title: 'Check secret rotation',
  description: 'Answers whether every given secret was rotated within the allowed age, with the ones that were not.',
  tier: 'read',
  idempotent: true,
  input: z.object({ secrets: z.array(secretItem).min(1).max(500).describe('The secrets to check.') }),
  output: z.object({ ...verdictShape }),
  examples: [
    {
      arguments: {
        secrets: [
          { name: 'db-password', rotated_days_ago: 12 },
          { name: 'api-key', rotated_days_ago: 200 },
        ],
      },
      description: 'One secret in time, one overdue.',
    },
  ],
  handler: ({ secrets }) => rotationVerdict(secrets, MAX_AGE_DAYS),
});

export const plugin = definePlugin({
  name: 'my-plugin',
  version: '0.1.0',
  description: 'Replace with one line on what this plugin does.',
  tools: [secretRotationCheck],
  // ALEX_PLUGIN_FIXTURES=1 serves these instead of the handlers. The rule needs no upstream, so the fixture runs it.
  fixtures: {
    secret_rotation_check: (args) =>
      rotationVerdict((args as { secrets: z.infer<typeof secretItem>[] }).secrets, MAX_AGE_DAYS),
  },
});

// No argument serves MCP. `manifest [file]` writes plugin.yaml. Tests import `plugin` without serving it.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await plugin.run();
}
