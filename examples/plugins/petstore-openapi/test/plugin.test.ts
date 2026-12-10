import { startTestPlugin } from '@f200/alex-plugin/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { plugin } from '../plugin.ts';

let kit: Awaited<ReturnType<typeof startTestPlugin>> | undefined;

afterEach(async () => {
  await kit?.close();
  kit = undefined;
});

// The example call of every tool, and whether it needs an approval.
const calls: { tool: string; args: Record<string, unknown>; approval: boolean }[] = [
  { tool: 'list_pets', args: {}, approval: false },
  { tool: 'create_pet', args: { body: { name: 'Rex' } }, approval: true },
  { tool: 'get_pet', args: { petId: 42 }, approval: false },
  { tool: 'delete_pet', args: { petId: 42 }, approval: true },
];

describe('fixture mode', () => {
  it('answers every tool from its fixture', async () => {
    kit = await startTestPlugin(plugin, { fixtures: true });

    for (const { tool, args, approval } of calls) {
      const result = await kit.call(tool, args, { approval });
      expect(result.isError, `${tool}: ${result.text}`).toBe(false);
    }
  });

  it('refuses every change without an approval', async () => {
    kit = await startTestPlugin(plugin, { fixtures: true });

    for (const { tool, args } of calls.filter((c) => c.approval)) {
      expect((await kit.call(tool, args)).refusal, tool).toBe('approval_required');
    }
  });
});

describe('list_pets', () => {
  it('calls GET /pets and returns its answer', async () => {
    kit = await startTestPlugin(plugin, {
      env: { PETSTORE_OPENAPI_API_TOKEN: 'test-token' },
      http: [
        {
          method: 'GET',
          host: 'petstore.example.com',
          path: '/v2/pets',
          respond: { body: [{ id: 42, name: 'Rex', status: 'available' }] },
        },
      ],
    });

    const result = await kit.call('list_pets', {});

    expect(result.isError, result.text).toBe(false);
    expect(result.structured).toMatchObject({
      source: 'petstore.example.com',
      data: [{ id: 42, name: 'Rex', status: 'available' }],
    });
  });
});
