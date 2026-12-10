import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { MANIFEST_SCHEMA_SHA256, MANIFEST_SDK, manifestProblems } from '@f200/alex-plugin';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { prCostCheck } from '../src/plugin.ts';

const MANIFEST = fileURLToPath(new URL('../plugin.yaml', import.meta.url));

interface CommittedManifest {
  name: string;
  sdk: string;
  audit: Record<string, unknown>;
  tools: { name: string; tier: string; default_access: string }[];
  secrets: Record<string, unknown>[];
  config: Record<string, unknown>[];
  egress: string[];
}

describe('plugin.yaml', () => {
  it('is the manifest the plugin generates (npm run manifest)', async () => {
    const generated = prCostCheck().manifestYaml();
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
    expect(manifestProblems(prCostCheck().manifest())).toEqual([]);
  });

  it('declares one read tool, the token, three settings and only the cost service host', async () => {
    const manifest = parse(await readFile(MANIFEST, 'utf8')) as CommittedManifest;

    expect(manifest.name).toBe('pr-cost-check');
    expect(manifest.sdk).toBe(MANIFEST_SDK);
    expect(manifest.audit).toEqual({ arguments: 'hash' });
    expect(manifest.tools.map((tool) => [tool.name, tool.tier, tool.default_access])).toEqual([
      ['pull_request_cost', 'read', 'allow'],
    ]);
    expect(manifest.secrets.map((secret) => secret['name'])).toEqual(['COST_SERVICE_TOKEN']);
    expect(manifest.config).toEqual([
      expect.objectContaining({ name: 'COST_SERVICE_URL', type: 'string', default: 'https://cost.example.com' }),
      expect.objectContaining({ name: 'PR_COST_THRESHOLD_MONTHLY', type: 'number' }),
      expect.objectContaining({ name: 'PR_COST_RATE_CARD_FILE', type: 'string' }),
    ]);
    expect(manifest.config[1]).not.toHaveProperty('default');
    expect(manifest.egress).toEqual(['cost.example.com']);
  });
});
