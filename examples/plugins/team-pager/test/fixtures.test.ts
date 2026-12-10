// Every fixtures/*.json, run the way `alex plugin test` runs it: in name order against one running plugin, a
// signed caller token per call, the expected structured content as a subset (arrays and scalars equal), and the
// plugin in fixture mode (ALEX_PLUGIN_FIXTURES=1), which answers from the demo pager and makes no request.
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { startTestPlugin, type TestPlugin } from '@f200/alex-plugin/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { teamPager } from '../src/plugin.ts';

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
    kit = await startTestPlugin(teamPager(), { fixtures: true });
  });

  afterAll(async () => {
    await kit.close();
  });

  it('has fixtures for every tool, and is ready without the token', async () => {
    expect(new Set(files.map((file) => file.split('.')[0]))).toEqual(
      new Set(['page_status', 'page_team', 'team_list']),
    );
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

  it('refuses a page without an approval in fixture mode too', async () => {
    const result = await kit.call('page_team', { team: 'data', summary: 'Lag on the warehouse', severity: 'low' });

    expect(result.refusal).toBe('approval_required');
  });

  it('keeps a page sent to the demo pager, so a later page_status shows it as triggered', async () => {
    const sent = await kit.call(
      'page_team',
      { team: 'security', summary: 'Root login from a new country', severity: 'critical' },
      { approval: true },
    );
    expect(sent.structured).toMatchObject({ source: 'fixture', sent: true, on_call: 'iryna.bondar' });

    const status = await kit.call('page_status', { page_id: String(sent.structured?.['page_id']) });
    expect(status.structured).toMatchObject({
      source: 'fixture',
      team: 'security',
      state: 'triggered',
      acknowledged: false,
    });
    expect(kit.requests).toEqual([]);
  });
});
