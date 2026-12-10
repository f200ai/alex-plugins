// Every fixtures/*.json, run the way `alex plugin test` runs it: a signed caller token per call, the
// expected structured content as a subset (arrays and scalars equal), and the plugin in fixture mode
// (ALEX_PLUGIN_FIXTURES=1), which makes no request.
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { startTestPlugin, type TestPlugin } from '@f200/alex-plugin/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { postmortemWiki } from '../src/plugin.ts';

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
  if (Array.isArray(expected)) {
    expect(Array.isArray(actual), path).toBe(true);
    expect((actual as unknown[]).length, path).toBe(expected.length);
    expected.forEach((item, i) => expectSubset((actual as unknown[])[i], item, `${path}[${i}]`));
    return;
  }
  expect(actual, path).toEqual(expected);
}

const files = (await readdir(DIR)).filter((name) => name.endsWith('.json')).sort();

describe('fixtures in fixture mode', () => {
  let kit: TestPlugin;

  beforeAll(async () => {
    // No wiki and no token: fixture mode needs neither.
    kit = await startTestPlugin(postmortemWiki(), { fixtures: true });
  });

  afterAll(async () => {
    await kit.close();
  });

  it('has fixtures, and is ready', async () => {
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

  it('refuses a create without an approval, with approval_required', async () => {
    const result = await kit.call('postmortem_page_create', {
      space: 'SRE',
      parent_id: '100',
      title: 'INC-2091: Unapproved',
      incident_id: 'INC-2091',
      body_markdown: 'No approval.',
    });

    expect(result.refusal).toBe('approval_required');
  });

  it('refuses a second page for an incident, with invalid_request naming the page', async () => {
    const result = await kit.call(
      'postmortem_page_create',
      { space: 'SRE', parent_id: '100', title: 'Again', incident_id: 'INC-2056', body_markdown: 'Again.' },
      { approval: 'apr-demo-2' },
    );

    expect(result.refusal).toBe('invalid_request');
    expect(result.text).toContain('space SRE on wiki.fixture.invalid already has a page for incident INC-2056');
  });

  it('finds a page it created', async () => {
    const created = await kit.call(
      'postmortem_page_create',
      { space: 'PAY', parent_id: '200', title: 'INC-2100: Refund delay', incident_id: 'INC-2100', body_markdown: 'x' },
      { approval: 'apr-demo-3' },
    );
    const found = await kit.call('page_find', { space: 'PAY', incident_id: 'INC-2100' });

    expect(created.isError, created.text).toBe(false);
    expect(found.structured).toMatchObject({ source: 'fixture', count: 1, found: true });
  });
});
