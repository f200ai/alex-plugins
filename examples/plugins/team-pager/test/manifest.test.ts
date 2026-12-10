import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { MANIFEST_SCHEMA_SHA256, MANIFEST_SDK, manifestProblems } from '@f200/alex-plugin';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { teamPager } from '../src/plugin.ts';

const MANIFEST = fileURLToPath(new URL('../plugin.yaml', import.meta.url));

interface CommittedManifest {
  name: string;
  sdk: string;
  audit?: { arguments: string };
  tools: { name: string; tier: string; default_access: string; idempotent?: boolean }[];
  secrets: Record<string, unknown>[];
  config: Record<string, unknown>[];
  egress: string[];
}

describe('plugin.yaml', () => {
  it('is the manifest the plugin generates (npm run manifest)', async () => {
    const generated = teamPager().manifestYaml();
    if (process.env['UPDATE_FIXTURES'] === '1') {
      await writeFile(MANIFEST, generated, 'utf8');
    }

    expect(await readFile(MANIFEST, 'utf8')).toBe(generated);
  });

  it('validates against the manifest JSON Schema the SDK ships', async () => {
    const schemaText = await readFile(fileURLToPath(import.meta.resolve('@f200/alex-plugin/plugin.schema.json')));
    expect(createHash('sha256').update(schemaText).digest('hex')).toBe(MANIFEST_SCHEMA_SHA256);
    const validate = new Ajv2020({ allErrors: true, strict: false }).compile(JSON.parse(schemaText.toString('utf8')));

    expect(validate(parse(await readFile(MANIFEST, 'utf8'))), JSON.stringify(validate.errors)).toBe(true);
  });

  it('passes the manifest rules of the SDK', () => {
    expect(manifestProblems(teamPager().manifest())).toEqual([]);
  });

  it('declares the tiers, the default access, the token, the pager URL setting and the one pager host', async () => {
    const manifest = parse(await readFile(MANIFEST, 'utf8')) as CommittedManifest;

    expect(manifest.name).toBe('team-pager');
    expect(manifest.sdk).toBe(MANIFEST_SDK);
    expect(manifest.audit).toEqual({ arguments: 'hash' });
    expect(manifest.tools.map((tool) => [tool.name, tool.tier, tool.default_access, tool.idempotent])).toEqual([
      ['page_team', 'change', 'ask', undefined],
      ['page_status', 'read', 'allow', true],
      ['team_list', 'read', 'allow', true],
    ]);
    expect(manifest.secrets.map((secret) => secret['name'])).toEqual(['PAGER_API_TOKEN']);
    expect(manifest.config).toEqual([
      expect.objectContaining({ name: 'PAGER_URL', type: 'string', default: 'https://pager.example.com' }),
    ]);
    expect(manifest.egress).toEqual(['pager.example.com']);
  });
});
