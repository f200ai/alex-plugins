import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { MANIFEST_SCHEMA_SHA256, MANIFEST_SDK, manifestProblems } from '@f200/alex-plugin';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { runbookJobs } from '../src/plugin.ts';

const MANIFEST = fileURLToPath(new URL('../plugin.yaml', import.meta.url));

interface CommittedManifest {
  name: string;
  sdk: string;
  tools: { name: string; tier: string; default_access: string; idempotent?: boolean }[];
  secrets: Record<string, unknown>[];
  config: Record<string, unknown>[];
  egress: string[];
  audit: Record<string, unknown>;
}

const committed = async () => parse(await readFile(MANIFEST, 'utf8')) as CommittedManifest;

describe('plugin.yaml', () => {
  it('is the manifest the plugin generates (npm run manifest)', async () => {
    const generated = runbookJobs().manifestYaml();
    if (process.env['UPDATE_FIXTURES'] === '1') {
      await writeFile(MANIFEST, generated, 'utf8');
    }

    expect(await readFile(MANIFEST, 'utf8')).toBe(generated);
  });

  it('validates against the manifest JSON Schema the SDK ships', async () => {
    const schemaText = await readFile(fileURLToPath(import.meta.resolve('@f200/alex-plugin/plugin.schema.json')));
    expect(createHash('sha256').update(schemaText).digest('hex')).toBe(MANIFEST_SCHEMA_SHA256);
    const validate = new Ajv2020({ allErrors: true, strict: false }).compile(JSON.parse(schemaText.toString('utf8')));

    expect(validate(await committed()), JSON.stringify(validate.errors)).toBe(true);
  });

  it('passes the manifest rules of the SDK', () => {
    expect(manifestProblems(runbookJobs().manifest())).toEqual([]);
  });

  it('declares two idempotent reads and an asking change', async () => {
    const manifest = await committed();

    expect(manifest.name).toBe('runbook-jobs');
    expect(manifest.sdk).toBe(MANIFEST_SDK);
    expect(manifest.audit).toEqual({ arguments: 'hash' });
    expect(manifest.tools.map((tool) => [tool.name, tool.tier, tool.default_access, tool.idempotent])).toEqual([
      ['job_list', 'read', 'allow', true],
      ['job_status', 'read', 'allow', true],
      ['job_run', 'change', 'ask', undefined],
    ]);
  });

  it('holds only the token as a secret, the URL and allow-list as config, and reaches one host', async () => {
    const manifest = await committed();

    expect(manifest.secrets.map((secret) => secret['name'])).toEqual(['RUNBOOK_API_TOKEN']);
    expect(manifest.config.map((setting) => [setting['name'], setting['type'], setting['default']])).toEqual([
      ['RUNBOOK_API_URL', 'string', 'https://jobs.example.com'],
      ['RUNBOOK_JOBS_ALLOW', 'string', undefined],
    ]);
    expect(manifest.egress).toEqual(['jobs.example.com']);
  });
});
