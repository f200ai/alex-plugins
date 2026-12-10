// Every fixtures/*.json, run the way `alex plugin test` runs it: a signed caller token per call, the
// expected structured content as a subset (arrays and scalars equal), and the plugin in fixture mode
// (ALEX_PLUGIN_FIXTURES=1), which judges against the demo register and makes no request.
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { startTestPlugin, type TestPlugin } from '@f200/alex-plugin/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { driftExceptions } from '../src/plugin.ts';

const DIR = fileURLToPath(new URL('../fixtures/', import.meta.url));

interface Fixture {
  arguments: Record<string, unknown>;
  caller?: { approval_id?: string; groups?: string[] };
  expect: { is_error?: boolean; structured_content?: unknown };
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
const load = async (file: string) => JSON.parse(await readFile(DIR + file, 'utf8')) as Fixture;

describe('fixtures in fixture mode', () => {
  let kit: TestPlugin;

  beforeAll(async () => {
    kit = await startTestPlugin(driftExceptions(), { fixtures: true });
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
      const fixture = await load(file);

      const result = await kit.call(file.split('.')[0] ?? '', fixture.arguments, {
        ...(fixture.caller?.approval_id === undefined ? {} : { approval: fixture.caller.approval_id }),
        ...(fixture.caller?.groups === undefined ? {} : { groups: fixture.caller.groups }),
      });

      expect(result.isError, result.text).toBe(fixture.expect.is_error ?? false);
      if (!result.isError) {
        expect(result.structured?.['source']).toBe('fixture');
      }
      if (fixture.expect.structured_content !== undefined) {
        expectSubset(result.structured, fixture.expect.structured_content, 'structured_content');
      }
      expect(kit.requests).toEqual([]);
    });
  }

  it('names the register entry behind every verdict of the demo changes', async () => {
    const result = await kit.call('drift_triage', (await load('drift_triage.json')).arguments);
    const judged = result.structured?.['results'] as { verdict: string; exception: { id: string } | null }[];

    expect(judged.map((j) => [j.verdict, j.exception?.id ?? null])).toEqual([
      ['real_drift', null],
      ['expired_exception', 'EXC-102'],
      ['unknown', 'EXC-104'],
      ['policy_violation', 'EXC-103'],
      ['sanctioned_exception', 'EXC-101'],
    ]);
  });
});
