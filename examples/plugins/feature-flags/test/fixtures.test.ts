// Every fixtures/*.json, run the way `alex plugin test` runs it: a signed caller token per call (the same
// subject, email and groups that command mints), the expected structured content as a subset (arrays and
// scalars equal), and the plugin in fixture mode (ALEX_PLUGIN_FIXTURES=1), which makes no request.
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { startTestPlugin, type TestPlugin } from '@f200/alex-plugin/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { featureFlags } from '../src/plugin.ts';

const DIR = fileURLToPath(new URL('../fixtures/', import.meta.url));
const SUBJECT = 'alex-plugin-test';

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
    kit = await startTestPlugin(featureFlags({ now: () => new Date('2026-12-01T10:00:00Z') }), { fixtures: true });
  });

  afterAll(async () => {
    await kit.close();
  });

  it('has a fixture for every tool, and is ready without the token', async () => {
    expect([...new Set(files.map((file) => file.split('.')[0]))].sort()).toEqual([
      'flag_history',
      'flag_list',
      'flag_switch',
    ]);
    expect((await kit.readiness()).ready).toBe(true);
  });

  for (const file of files) {
    it(file, async () => {
      const fixture = JSON.parse(await readFile(DIR + file, 'utf8')) as Fixture;

      const result = await kit.call(file.split('.')[0] ?? '', fixture.arguments, {
        sub: SUBJECT,
        email: `${SUBJECT}@localhost`,
        groups: fixture.caller?.groups ?? ['plugin-developers'],
        ...(fixture.caller?.approval_id === undefined ? {} : { approval: fixture.caller.approval_id }),
      });

      expect(result.isError, result.text).toBe(fixture.expect.is_error);
      if (!fixture.expect.is_error) {
        expect(result.structured?.['source']).toBe('fixture');
      }
      if (fixture.expect.structured_content !== undefined) {
        expectSubset(result.structured, fixture.expect.structured_content, 'structured_content');
      }
      expect(kit.requests).toEqual([]);
    });
  }

  it('refuses the unapproved switch, a no-op and an unknown project with a reason, not a crash', async () => {
    const unapproved = await kit.call('flag_switch', {
      project: 'checkout',
      environment: 'staging',
      flag: 'search-reranker',
      state: 'off',
    });
    const noop = await kit.call(
      'flag_switch',
      { project: 'checkout', environment: 'staging', flag: 'new-checkout-flow', state: 'on' },
      { approval: 'a-1' },
    );
    const unknown = await kit.call('flag_list', { project: 'payments', environment: 'production' });

    expect(unapproved.refusal).toBe('approval_required');
    expect(noop.refusal).toBe('invalid_request');
    expect(unknown.refusal).toBe('not_found');
  });

  it('keeps a switch in memory, so a later list and history show it', async () => {
    const switched = await kit.call(
      'flag_switch',
      { project: 'checkout', environment: 'production', flag: 'search-reranker', state: 'on' },
      { approval: 'apr-memory' },
    );
    expect(switched.isError, switched.text).toBe(false);
    const { changed_at: at, call_id: callId } = switched.structured as { changed_at: string; call_id: string };

    const list = await kit.call('flag_list', { project: 'checkout', environment: 'production' });
    expect(list.structured).toMatchObject({ source: 'fixture', upstream_host: 'fixture', counts: { on: 5, off: 2 } });

    const history = await kit.call('flag_history', {
      project: 'checkout',
      environment: 'production',
      flag: 'search-reranker',
      around: at,
      window_minutes: 1,
    });
    expect(history.structured).toMatchObject({
      count: 1,
      changes: [{ flag: 'search-reranker', to_state: 'on', approval_id: 'apr-memory', call_id: callId }],
    });
  });
});
