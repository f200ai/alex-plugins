import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { z } from 'zod';

import { plugin as minimal } from '../examples/minimal/plugin.ts';
import {
  definePlugin,
  defineTool,
  MANIFEST_SCHEMA_SHA256,
  manifestProblems,
  PluginDefinitionError,
  RESERVED_ENV_PREFIX,
  type DefinitionProblem,
  type Manifest,
  type PluginDefinition,
} from '../src/index.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const schemaFile = join(root, 'schema', 'plugin.schema.json');
const minimalFixture = join(root, 'examples', 'minimal', 'plugin.yaml');
const minimalTools = join(root, 'examples', 'minimal', 'tools.json');

async function schemaValidator() {
  const schema = JSON.parse(await readFile(schemaFile, 'utf8')) as object;
  return new Ajv2020({ allErrors: true, strict: false }).compile(schema);
}

const invoicesList = defineTool({
  name: 'erp_invoices_list',
  description: 'Lists ERP invoices for a month.',
  tier: 'read',
  input: z.object({
    month: z.string().regex(/^[0-9]{4}-[0-9]{2}$/),
    limit: z.number().int().min(1).max(500).optional(),
  }),
  output: z.object({ invoices: z.array(z.object({ id: z.string(), amount: z.string(), currency: z.string() })) }),
  handler: () => ({ invoices: [] }),
});

const ticketOpen = defineTool({
  name: 'erp_ticket_open',
  description: 'Opens an ERP ticket.',
  tier: 'change',
  input: z.object({ title: z.string() }),
  output: z.object({ ticket_id: z.string() }),
  handler: () => ({ ticket_id: 'T-1' }),
});

const invoiceDelete = defineTool({
  name: 'erp_invoice_delete',
  description: 'Deletes an ERP invoice; the ERP cannot restore it.',
  tier: 'destructive',
  defaultAccess: 'ask',
  input: z.object({ id: z.string() }),
  output: z.object({ deleted: z.boolean() }),
  handler: () => ({ deleted: true }),
});

const secrets = [
  { name: 'ERP_TOKEN', description: 'Service token from the ERP admin console.' },
  { name: 'CMDB_KEY', description: 'Key of the CMDB.' },
];

const erp: PluginDefinition = {
  name: 'acme-erp',
  version: '0.1.0',
  tools: [invoicesList, ticketOpen, invoiceDelete],
  secrets,
  egress: ['erp.example.com', '*.cmdb.example.com', '10.20.0.15'],
  auditArguments: 'redacted',
  caller: 'insecure-dev',
};

function problemsOf(def: PluginDefinition): readonly DefinitionProblem[] {
  try {
    definePlugin(def);
  } catch (err) {
    expect(err).toBeInstanceOf(PluginDefinitionError);
    return (err as PluginDefinitionError).problems;
  }
  return [];
}

describe('manifest generation', () => {
  it('builds the manifest v1 from the definition', () => {
    expect(definePlugin(erp).manifest()).toEqual({
      name: 'acme-erp',
      version: '0.1.0',
      sdk: '1.1',
      tools: [
        {
          name: 'erp_invoices_list',
          tier: 'read',
          default_access: 'allow',
          description: 'Lists ERP invoices for a month.',
        },
        { name: 'erp_ticket_open', tier: 'change', default_access: 'ask', description: 'Opens an ERP ticket.' },
        {
          name: 'erp_invoice_delete',
          tier: 'destructive',
          default_access: 'ask',
          description: 'Deletes an ERP invoice; the ERP cannot restore it.',
        },
      ],
      secrets,
      egress: ['erp.example.com', '*.cmdb.example.com', '10.20.0.15'],
      audit: { arguments: 'redacted' },
    } satisfies Manifest);
  });

  it('produces a manifest that the v1 schema of the Go validator accepts', async () => {
    const validate = await schemaValidator();

    for (const manifest of [definePlugin(erp).manifest(), minimal.manifest()]) {
      expect(validate(manifest), JSON.stringify(validate.errors)).toBe(true);
    }
  });

  it('omits secrets and egress when the plugin has none, and audits argument hashes by default', () => {
    expect(Object.keys(minimal.manifest())).toEqual(['name', 'version', 'sdk', 'tools', 'audit']);
    expect(minimal.manifest().audit).toEqual({ arguments: 'hash' });
  });

  it('writes optional: true only on an optional secret', () => {
    const plugin = definePlugin({
      ...erp,
      secrets: [
        { name: 'ERP_TOKEN', description: 'Token.' },
        { name: 'CMDB_KEY', description: 'Key.', optional: true },
      ],
    });

    expect(plugin.manifest().secrets).toEqual([
      { name: 'ERP_TOKEN', description: 'Token.' },
      { name: 'CMDB_KEY', description: 'Key.', optional: true },
    ]);
  });

  it('never writes a secret value, only the declared name', () => {
    const plugin = definePlugin({ ...erp, env: { ERP_TOKEN: 'tok-s3cr3t-value', CMDB_KEY: 'cmdb-s3cr3t-value' } });

    expect(plugin.manifestYaml()).not.toContain('s3cr3t');
    expect(plugin.manifestYaml()).toContain('name: ERP_TOKEN');
  });

  it('writes YAML that parses back to the manifest, the same bytes every time', () => {
    const plugin = definePlugin(erp);

    expect(parse(plugin.manifestYaml())).toEqual(plugin.manifest());
    expect(definePlugin(erp).manifestYaml()).toBe(plugin.manifestYaml());
  });

  it('starts plugin.yaml with the schema line of the YAML language server, then the document', () => {
    const [first, second] = definePlugin(erp).manifestYaml().split('\n');

    expect(first).toBe(
      '# yaml-language-server: $schema=https://f200.tech/schemas/plugin-manifest/v1/plugin.schema.json',
    );
    expect(second).toBe('name: acme-erp');
  });

  it('returns a copy, so changing it does not change the plugin', () => {
    const plugin = definePlugin(erp);
    plugin.manifest().tools.length = 0;

    expect(plugin.manifest().tools).toHaveLength(3);
  });

  it('pins the vendored schema to the hash of the schema the Go validator embeds', async () => {
    const hash = createHash('sha256')
      .update(await readFile(schemaFile))
      .digest('hex');

    expect(hash).toBe(MANIFEST_SCHEMA_SHA256);
  });
});

describe('plugin.yaml', () => {
  it('writes the manifest to the given file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'alex-plugin-'));
    const file = join(dir, 'plugin.yaml');

    expect(await definePlugin(erp).writeManifest(file)).toBe(file);

    expect(parse(await readFile(file, 'utf8'))).toEqual(definePlugin(erp).manifest());
    await rm(dir, { recursive: true });
  });

  it('writes plugin.yaml through the manifest command of run()', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'alex-plugin-'));
    const file = join(dir, 'out.yaml');
    const lines: string[] = [];

    const running = await definePlugin({ ...erp, logSink: (line) => lines.push(line) }).run(['manifest', file]);

    expect(running).toBeUndefined();
    expect(await readFile(file, 'utf8')).toBe(definePlugin(erp).manifestYaml());
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({
      msg: 'manifest written',
      file,
      plugin: 'acme-erp',
      tools: 3,
    });
    await rm(dir, { recursive: true });
  });

  it('needs no caller settings to write the manifest', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'alex-plugin-'));
    const { caller: _caller, ...unconfigured } = erp;

    await definePlugin({ ...unconfigured, env: {}, logSink: () => {} }).run(['manifest', join(dir, 'plugin.yaml')]);

    await rm(dir, { recursive: true });
  });

  // The fixture is what the Go manifest check reads. UPDATE_FIXTURES=1 rewrites it after a deliberate change.
  it('keeps the committed plugin.yaml of the minimal example in step with the SDK', async () => {
    if (process.env['UPDATE_FIXTURES'] === '1') {
      await minimal.writeManifest(minimalFixture);
    }

    expect(await readFile(minimalFixture, 'utf8')).toBe(minimal.manifestYaml());
  });

  // The other input of the Go check: what the plugin's MCP server answers to tools/list.
  it('keeps the committed tools.json of the minimal example in step with what the server lists', async () => {
    const mcp = minimal.handler();
    const client = new Client({ name: 'fixture', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://plugin.invalid/mcp'), {
        fetch: (input, init) => mcp.fetch(new Request(input, init)),
      }),
    );
    const { tools } = await client.listTools();
    await client.close();
    const listed = `${JSON.stringify(tools, null, 2)}\n`;
    if (process.env['UPDATE_FIXTURES'] === '1') {
      await writeFile(minimalTools, listed, 'utf8');
    }

    expect(await readFile(minimalTools, 'utf8')).toBe(listed);
    expect(tools.map((tool) => tool.name)).toEqual(minimal.manifest().tools.map((tool) => tool.name));
  });
});

describe('definition problems', () => {
  it('rejects a name outside the spec', () => {
    expect(problemsOf({ ...erp, name: 'Acme_ERP' }).map((p) => p.field)).toEqual(['name']);
    expect(problemsOf({ ...erp, name: 'p' }).map((p) => p.field)).toEqual(['name']);
    expect(problemsOf({ ...erp, name: 'erp-' }).map((p) => p.field)).toEqual(['name']);
  });

  it('rejects a version that is not semver', () => {
    expect(problemsOf({ ...erp, version: 'v1.0' }).map((p) => p.field)).toEqual(['version']);
  });

  it('rejects a plugin without tools', () => {
    expect(problemsOf({ ...erp, tools: [] }).map((p) => p.field)).toEqual(['tools']);
  });

  it('rejects two tools of one name', () => {
    expect(problemsOf({ ...erp, tools: [ticketOpen, ticketOpen] })).toEqual([
      { field: 'tools[1].name', message: '"erp_ticket_open" is already declared at tools[0]' },
    ]);
  });

  it('rejects a secret name that is not an environment variable name', () => {
    const problems = problemsOf({ ...erp, secrets: [{ name: 'erp-token', description: 'Token.' }] });

    expect(problems.map((p) => p.field)).toEqual(['secrets[0].name']);
  });

  it('rejects a secret without a description, and one declared twice', () => {
    const problems = problemsOf({
      ...erp,
      secrets: [{ name: 'ERP_TOKEN', description: ' ' }, secrets[1], secrets[1]] as PluginDefinition['secrets'],
    });

    expect(problems.map((p) => p.field)).toEqual(['secrets[0].description', 'secrets[2].name']);
  });

  it('rejects a setting under the reserved prefix the index exports', () => {
    const problems = problemsOf({
      ...erp,
      config: [{ name: `${RESERVED_ENV_PREFIX}REGION`, description: 'Region.', type: 'string' }],
    });

    expect(RESERVED_ENV_PREFIX).toBe('ALEX_');
    expect(problems).toEqual([
      { field: 'config[0].name', message: '"ALEX_REGION" starts with ALEX_, which the runtime reserves' },
    ]);
  });

  it('rejects an egress host with a scheme, a port, a broad wildcard, a bad address and a duplicate', () => {
    const problems = problemsOf({
      ...erp,
      egress: [
        'https://erp.example.com',
        'erp.example.com:8443',
        '*.example',
        '10.20.0.256',
        '*.10.20.0.15',
        'b.example',
        'b.example',
        'ERP.example.com',
      ],
    });

    expect(problems.map((p) => p.field)).toEqual([
      'egress[0]',
      'egress[1]',
      'egress[2]',
      'egress[3]',
      'egress[4]',
      'egress[6]',
      'egress[7]',
    ]);
    expect(problems[2]?.message).toContain('too broad');
    expect(problems[3]?.message).toContain('not an IPv4 address');
    expect(problems[5]?.message).toBe('"b.example" is already listed at egress[5]');
  });

  it('rejects an audit mode outside the spec', () => {
    const problems = problemsOf({ ...erp, auditArguments: 'full' as PluginDefinition['auditArguments'] });

    expect(problems).toEqual([{ field: 'audit.arguments', message: 'must be one of hash, redacted' }]);
  });

  it('reports every problem at once', () => {
    const err = (() => {
      try {
        definePlugin({ ...erp, name: 'Bad Name', version: '1', egress: ['x:1'] });
      } catch (caught) {
        return caught as PluginDefinitionError;
      }
      return undefined;
    })();

    expect(err?.problems.map((p) => p.field)).toEqual(['name', 'version', 'egress[0]']);
    expect(err?.message).toContain('name: ');
    expect(err?.message).toContain('version: ');
  });

  it('finds the same problems in a hand-built manifest', () => {
    const manifest = {
      name: 'ok',
      version: '1.0.0',
      sdk: '2.0',
      tools: [{ name: 'bad name', tier: 'read', default_access: 'sometimes', description: '' }],
      audit: { arguments: 'hash' },
    } as unknown as Manifest;

    expect(manifestProblems(manifest).map((p) => p.field)).toEqual([
      'sdk',
      'tools[0].name',
      'tools[0].default_access',
      'tools[0].description',
    ]);
  });
});
