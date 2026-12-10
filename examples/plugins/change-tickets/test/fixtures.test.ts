// Every fixtures/*.json, run the way `alex plugin test` runs it: a signed caller token per call, the
// expected structured content as a subset (arrays and scalars equal), and the plugin in fixture mode
// (ALEX_PLUGIN_FIXTURES=1), which makes no request.
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { startTestPlugin, type TestPlugin } from '@f200/alex-plugin/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { changeTickets } from '../src/plugin.ts';

const DIR = fileURLToPath(new URL('../fixtures/', import.meta.url));

interface Fixture {
  arguments: Record<string, unknown>;
  caller?: { approval_id?: string; groups?: string[] };
  expect: { is_error: boolean; structured_content?: unknown };
}

/** `alex plugin test` semantics: objects match as a subset, arrays and scalars must be equal. */
function expectSubset(actual: unknown, expected: unknown, path: string): void {
  if (expected !== null && typeof expected === 'object' && !Array.isArray(expected)) {
    expect(actual, path).toBeTypeOf('object');
    for (const [key, value] of Object.entries(expected)) {
      expectSubset((actual as Record<string, unknown>)[key], value, `${path}.${key}`);
    }
    return;
  }
  expect(actual, path).toEqual(expected);
}

const files = (await readdir(DIR)).filter((name) => name.endsWith('.json')).sort();

describe('fixtures in fixture mode', () => {
  let kit: TestPlugin;

  beforeAll(async () => {
    kit = await startTestPlugin(changeTickets({ now: () => new Date('2026-12-01T08:00:00Z') }), { fixtures: true });
  });

  afterAll(async () => {
    await kit.close();
  });

  it('has fixtures, and is ready without the token', async () => {
    expect(files.length).toBeGreaterThan(0);
    expect((await kit.readiness()).ready).toBe(true);
  });

  for (const file of files) {
    it(file, async () => {
      const fixture = JSON.parse(await readFile(DIR + file, 'utf8')) as Fixture;

      const result = await kit.call(file.split('.')[0] ?? '', fixture.arguments, {
        ...(fixture.caller?.approval_id === undefined ? {} : { approval: fixture.caller.approval_id }),
        ...(fixture.caller?.groups === undefined ? {} : { groups: fixture.caller.groups }),
      });

      expect(result.isError).toBe(fixture.expect.is_error);
      if (!fixture.expect.is_error) {
        expect(result.structured?.['source']).toBe('fixture');
      }
      if (fixture.expect.structured_content !== undefined) {
        expectSubset(result.structured, fixture.expect.structured_content, 'structured_content');
      }
      expect(kit.requests).toEqual([]);
    });
  }

  it('refuses a create without an approval with approval_required, in fixture mode too', async () => {
    const result = await kit.call('change_ticket_create', {
      summary: 'Raise checkout-api replicas to 20',
      service: 'checkout',
      risk: 'medium',
      rollback_plan: 'Set replicas back to 12 with the same pipeline.',
    });

    expect(result.refusal).toBe('approval_required');
  });
});
