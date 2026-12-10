import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { MANIFEST_SCHEMA_SHA256, MANIFEST_SDK, manifestProblems } from '@f200/alex-plugin';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { changeTickets } from '../src/plugin.ts';

const MANIFEST = fileURLToPath(new URL('../plugin.yaml', import.meta.url));

interface CommittedManifest {
  name: string;
  sdk: string;
  tools: { name: string; tier: string; default_access: string }[];
  secrets: Record<string, unknown>[];
  config: Record<string, unknown>[];
  egress: string[];
}

describe('plugin.yaml', () => {
  it('is the manifest the plugin generates (npm run manifest)', async () => {
    const generated = changeTickets().manifestYaml();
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
    expect(manifestProblems(changeTickets().manifest())).toEqual([]);
  });

  it('declares a read search, an ask-gated create, the token, the tracker URL setting and only its host', async () => {
    const manifest = parse(await readFile(MANIFEST, 'utf8')) as CommittedManifest;

    expect(manifest.name).toBe('change-tickets');
    expect(manifest.sdk).toBe(MANIFEST_SDK);
    expect(manifest.tools.map((tool) => [tool.name, tool.tier, tool.default_access])).toEqual([
      ['ticket_search', 'read', 'allow'],
      ['change_ticket_create', 'change', 'ask'],
    ]);
    expect(manifest.secrets.map((secret) => secret['name'])).toEqual(['TRACKER_TOKEN']);
    expect(manifest.config).toEqual([
      expect.objectContaining({ name: 'TRACKER_URL', type: 'string', default: 'https://tracker.example.com' }),
    ]);
    expect(manifest.egress).toEqual(['tracker.example.com']);
  });
});
