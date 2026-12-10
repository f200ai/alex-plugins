// The conformance suite of sdk/conformance, run against this SDK. The Python SDK runs the same files in
// sdk/plugin-py/tests/test_conformance.py. A case is changed in the fixture, never in one harness only.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { z } from 'zod';

import {
  annotationsForTier,
  CALLER_META_KEY,
  CallerTokenError,
  createCallerVerifier,
  defaultAccessForTier,
  definePlugin,
  defineTool,
  ENV_AUDIENCE,
  ENV_ISSUER,
  ENV_JWKS_URL,
  JWKS_PATH,
  MANIFEST_FILE,
  MANIFEST_MIME_TYPE,
  MANIFEST_SCHEMA_SHA256,
  MANIFEST_SDK,
  MANIFEST_URI,
  manifestProblems,
  PluginDefinitionError,
  REFUSAL_META_KEY,
  TIERS,
  ToolRefusal,
  type Access,
  type AnyTool,
  type ArgumentAudit,
  type ConfigDeclaration,
  type Manifest,
  type SecretDeclaration,
  type Tier,
} from '../src/index.ts';
import { captureLogs, newSigner, startInstall, type Install, type Signer } from './helpers.ts';

type Json = Record<string, unknown>;

function conformance<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../../conformance/${name}`, import.meta.url), 'utf8')) as T;
}

const SCHEMA_TEXT = readFileSync(new URL('../schema/plugin.schema.json', import.meta.url), 'utf8');

interface ToolSpec {
  name: string;
  description: string;
  tier: string;
  default_access?: string;
  title?: string;
  examples?: { arguments: Record<string, unknown>; description: string }[];
  timeout_seconds?: number;
  idempotent?: boolean;
}

type TokenSpec =
  | { kind: 'none' }
  | { kind: 'raw'; value: unknown }
  | { kind: 'signed'; key: 'trusted' | 'untrusted'; expires_in: number; claims: Json };

const TIER_CASES = conformance<{
  tiers: { tier: Tier; annotations: Json; default_access: string }[];
  refused: string[];
}>('tiers.json');

const MANIFEST_CASES = conformance<{
  constants: { uri: string; mime_type: string; file: string; sdk: string; schema_sha256: string };
  definitions: {
    name: string;
    plugin: {
      name: string;
      version: string;
      secrets?: SecretDeclaration[];
      config?: ConfigDeclaration[];
      egress?: string[];
      audit_arguments?: string;
    };
    tools: ToolSpec[];
    manifest: Json;
  }[];
  problems: { name: string; manifest: Json; fields: string[] }[];
}>('manifest.json');

const CALLER_CASES = conformance<{
  meta_key: string;
  jwks_path: string;
  env: { issuer: string; audience: string; jwks_url: string };
  audience: string;
  base_claims: Json;
  cases: { name: string; token: TokenSpec; expect: { caller?: Json; rejected?: string } }[];
}>('caller.json');

const SERVED = conformance<{
  plugin: { name: string; version: string };
  tools: ToolSpec[];
  expect: {
    mcp_path: string;
    health: { path: string; body: Json };
    manifest_resource: { uri: string; mime_type: string };
    manifest: Json;
    tools: Json[];
  };
  calls: {
    name: string;
    tool: string;
    arguments: Json;
    token: TokenSpec;
    expect: {
      is_error: boolean;
      structured_content?: Json;
      text_is_json_of_structured_content?: boolean;
      text_contains?: string;
      text_excludes?: string;
      refusal_reason?: string;
      handler_called?: boolean;
    };
  }[];
  logs: { required_fields: string[]; call_fields: string[] };
}>('served.json');

function toolFrom(spec: ToolSpec): AnyTool {
  return defineTool({
    name: spec.name,
    description: spec.description,
    tier: spec.tier as Tier,
    ...(spec.default_access === undefined ? {} : { defaultAccess: spec.default_access as Access }),
    ...(spec.title === undefined ? {} : { title: spec.title }),
    ...(spec.examples === undefined ? {} : { examples: spec.examples }),
    ...(spec.timeout_seconds === undefined ? {} : { timeoutSeconds: spec.timeout_seconds }),
    ...(spec.idempotent === undefined ? {} : { idempotent: spec.idempotent }),
    input: z.looseObject({}),
    output: z.object({}),
    handler: () => ({}),
  });
}

function validateAgainstSchema(manifest: unknown): void {
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(JSON.parse(SCHEMA_TEXT) as Json);
  expect(validate(manifest), JSON.stringify(validate.errors)).toBe(true);
}

/** Builds the token of a conformance case: see the description of sdk/conformance/caller.json. */
function tokenBuilder(install: Install, signers: Record<'trusted' | 'untrusted', Signer>) {
  return async (spec: TokenSpec): Promise<unknown> => {
    if (spec.kind === 'none') {
      return undefined;
    }
    if (spec.kind === 'raw') {
      return spec.value;
    }
    const claims: Json = { ...CALLER_CASES.base_claims };
    for (const [name, value] of Object.entries(spec.claims)) {
      claims[name] = value === null ? undefined : value === '$ISSUER' ? install.issuer : value;
    }
    for (const name of ['sub', 'email', 'groups', 'call_id', 'aud']) {
      if (!(name in claims)) {
        claims[name] = undefined;
      }
    }
    return signers[spec.key].mint(install.issuer, claims, spec.expires_in);
  };
}

describe('conformance: tiers', () => {
  for (const tierCase of TIER_CASES.tiers) {
    it(`${tierCase.tier}: annotations and default access`, () => {
      expect(annotationsForTier(tierCase.tier)).toEqual(tierCase.annotations);
      expect(defaultAccessForTier(tierCase.tier)).toBe(tierCase.default_access);

      const tool = toolFrom({ name: 't_get', description: 'A tool.', tier: tierCase.tier });

      expect(tool.annotations).toEqual(tierCase.annotations);
      expect(tool.manifest.default_access).toBe(tierCase.default_access);
    });
  }

  it('the tier list', () => {
    expect([...TIERS]).toEqual(TIER_CASES.tiers.map((tierCase) => tierCase.tier));
  });

  for (const tier of TIER_CASES.refused) {
    it(`refuses the tier ${JSON.stringify(tier)}`, () => {
      expect(() => annotationsForTier(tier as Tier)).toThrow(TypeError);
      expect(() => toolFrom({ name: 't_get', description: 'A tool.', tier })).toThrow(PluginDefinitionError);
    });
  }
});

describe('conformance: manifest', () => {
  it('constants', () => {
    const { constants } = MANIFEST_CASES;

    expect(MANIFEST_URI).toBe(constants.uri);
    expect(MANIFEST_MIME_TYPE).toBe(constants.mime_type);
    expect(MANIFEST_FILE).toBe(constants.file);
    expect(MANIFEST_SDK).toBe(constants.sdk);
    expect(MANIFEST_SCHEMA_SHA256).toBe(constants.schema_sha256);
    expect(createHash('sha256').update(SCHEMA_TEXT).digest('hex')).toBe(constants.schema_sha256);
  });

  for (const definition of MANIFEST_CASES.definitions) {
    it(`generates the manifest: ${definition.name}`, () => {
      const options = definition.plugin;
      const plugin = definePlugin({
        name: options.name,
        version: options.version,
        tools: definition.tools.map(toolFrom),
        ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
        ...(options.config === undefined ? {} : { config: options.config }),
        ...(options.egress === undefined ? {} : { egress: options.egress }),
        ...(options.audit_arguments === undefined ? {} : { auditArguments: options.audit_arguments as ArgumentAudit }),
      });

      expect(plugin.manifest()).toEqual(definition.manifest);
      expect(parse(plugin.manifestYaml())).toEqual(definition.manifest);
      expect(Object.keys(plugin.manifest())).toEqual(Object.keys(definition.manifest));
      validateAgainstSchema(plugin.manifest());
    });
  }

  for (const problemCase of MANIFEST_CASES.problems) {
    it(`names the problems: ${problemCase.name}`, () => {
      const fields = manifestProblems(problemCase.manifest as unknown as Manifest).map((problem) => problem.field);

      expect(fields.sort()).toEqual(problemCase.fields);
    });
  }
});

describe('conformance: caller verification', () => {
  let install: Install;
  let build: ReturnType<typeof tokenBuilder>;

  beforeAll(async () => {
    const trusted = await newSigner('key-1');
    const untrusted = await newSigner('key-2');
    install = await startInstall([trusted.jwk]);
    build = tokenBuilder(install, { trusted, untrusted });
  });

  afterAll(async () => {
    await install.close();
  });

  it('constants', () => {
    expect(CALLER_META_KEY).toBe(CALLER_CASES.meta_key);
    expect(JWKS_PATH).toBe(CALLER_CASES.jwks_path);
    expect(ENV_ISSUER).toBe(CALLER_CASES.env.issuer);
    expect(ENV_AUDIENCE).toBe(CALLER_CASES.env.audience);
    expect(ENV_JWKS_URL).toBe(CALLER_CASES.env.jwks_url);
  });

  for (const callerCase of CALLER_CASES.cases) {
    it(callerCase.name, async () => {
      const verify = createCallerVerifier({ issuer: install.issuer, audience: CALLER_CASES.audience });
      const token = await build(callerCase.token);

      if (callerCase.expect.rejected !== undefined) {
        const rejected = await verify(token).then(
          () => undefined,
          (err: unknown) => err,
        );

        expect(rejected).toBeInstanceOf(CallerTokenError);
        expect((rejected as CallerTokenError).reason).toBe(callerCase.expect.rejected);
        if (typeof token === 'string' && token !== '') {
          expect((rejected as CallerTokenError).message).not.toContain(token);
        }
        return;
      }

      const caller = await verify(token);

      expect({
        sub: caller.sub,
        email: caller.email ?? null,
        groups: caller.groups,
        call_id: caller.callId,
        approval_id: caller.approvalId ?? null,
        audience: caller.audience,
        verified: caller.verified,
      }).toEqual(callerCase.expect.caller);
      expect(caller.issuer).toBe(install.issuer);
    });
  }
});

describe('conformance: a served plugin', () => {
  let install: Install;
  let build: ReturnType<typeof tokenBuilder>;

  beforeAll(async () => {
    const trusted = await newSigner('key-1');
    const untrusted = await newSigner('key-2');
    install = await startInstall([trusted.jwk]);
    build = tokenBuilder(install, { trusted, untrusted });
  });

  afterAll(async () => {
    await install.close();
  });

  async function start() {
    const logs = captureLogs();
    const handled: string[] = [];
    const spec = (name: string) => SERVED.tools.find((tool) => tool.name === name) as ToolSpec;
    const noteGet = spec('note_get');
    const noteSet = spec('note_set');
    const plugin = definePlugin({
      name: SERVED.plugin.name,
      version: SERVED.plugin.version,
      tools: [
        defineTool({
          name: noteGet.name,
          description: noteGet.description,
          tier: noteGet.tier as Tier,
          input: z.object({ note: z.string() }),
          output: z.object({ note: z.string(), read_by: z.string(), call_id: z.string() }),
          handler: ({ note }, ctx) => {
            handled.push('note_get');
            return { note, read_by: ctx.caller.sub, call_id: ctx.callId };
          },
        }),
        defineTool({
          name: noteSet.name,
          description: noteSet.description,
          tier: noteSet.tier as Tier,
          input: z.object({ note: z.string() }),
          output: z.object({ saved: z.boolean(), note: z.string() }),
          handler: async ({ note }) => {
            handled.push('note_set');
            if (note === 'boom') {
              throw new Error('storage is down');
            }
            if (note === 'missing') {
              throw new ToolRefusal('not_found', 'no note named missing');
            }
            if (note === 'broken') {
              return { saved: 'yes' } as unknown as { saved: boolean; note: string };
            }
            return { saved: true, note };
          },
        }),
      ],
      caller: { issuer: install.issuer, audience: CALLER_CASES.audience },
      env: {},
      logSink: logs.sink,
    });
    const running = await plugin.serve({ port: 0, host: '127.0.0.1' });
    const client = new Client({ name: 'conformance', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(running.url)));
    const close = async () => {
      await client.close();
      await running.close();
    };
    return { client, running, logs, handled, close };
  }

  it('serves health, the tool listing and the manifest resource', async () => {
    const { client, running, close } = await start();
    const { expect: expected } = SERVED;

    try {
      expect(running.url.endsWith(expected.mcp_path)).toBe(true);
      const health = await fetch(running.url.slice(0, -expected.mcp_path.length) + expected.health.path);
      expect(await health.json()).toEqual(expected.health.body);

      const { tools } = await client.listTools();
      expect(
        tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          annotations: tool.annotations,
          input_required: [...((tool.inputSchema.required as string[] | undefined) ?? [])].sort(),
          output_required: [...((tool.outputSchema?.required as string[] | undefined) ?? [])].sort(),
        })),
      ).toEqual(expected.tools);
      for (const tool of tools) {
        expect(tool.inputSchema.type).toBe('object');
        expect(tool.outputSchema?.type).toBe('object');
      }

      const { resources } = await client.listResources();
      expect(resources.map((resource) => resource.uri)).toEqual([expected.manifest_resource.uri]);
      expect(resources[0]?.mimeType).toBe(expected.manifest_resource.mime_type);

      const { contents } = await client.readResource({ uri: expected.manifest_resource.uri });
      expect(contents).toHaveLength(1);
      expect(contents[0]?.mimeType).toBe(expected.manifest_resource.mime_type);
      const manifest = parse((contents[0] as { text: string }).text) as { tools: { name: string }[] };
      expect(manifest).toEqual(expected.manifest);
      validateAgainstSchema(manifest);
      expect(manifest.tools.map((tool) => tool.name).sort()).toEqual(tools.map((tool) => tool.name).sort());
    } finally {
      await close();
    }
  });

  it('answers the calls and logs them', async () => {
    const { client, logs, handled, close } = await start();
    const sent: string[] = [];

    try {
      for (const call of SERVED.calls) {
        handled.length = 0;
        const token = await build(call.token);
        if (typeof token === 'string') {
          sent.push(token);
        }

        const result = await client.callTool({
          name: call.tool,
          arguments: call.arguments,
          ...(token === undefined ? {} : { _meta: { [CALLER_META_KEY]: token } }),
        });

        const text = result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
        expect(result.isError ?? false, call.name).toBe(call.expect.is_error);
        if (call.expect.structured_content !== undefined) {
          expect(result.structuredContent, call.name).toEqual(call.expect.structured_content);
        }
        if (call.expect.is_error) {
          expect(result.structuredContent, call.name).toBeUndefined();
        }
        if (call.expect.text_is_json_of_structured_content === true) {
          expect(JSON.parse(text), call.name).toEqual(call.expect.structured_content);
        }
        if (call.expect.text_contains !== undefined) {
          expect(text, call.name).toContain(call.expect.text_contains);
        }
        if (call.expect.text_excludes !== undefined) {
          expect(text, call.name).not.toContain(call.expect.text_excludes);
        }
        const refusal = result._meta?.[REFUSAL_META_KEY] as { reason?: string } | undefined;
        expect(refusal?.reason, call.name).toBe(call.expect.refusal_reason);
        if (call.expect.handler_called !== undefined) {
          expect(handled.includes(call.tool), call.name).toBe(call.expect.handler_called);
        }
      }
    } finally {
      await close();
    }

    const records = logs.records();
    expect(records.length).toBeGreaterThan(0);
    for (const record of records) {
      for (const field of SERVED.logs.required_fields) {
        expect(record).toHaveProperty(field);
      }
    }
    const started = records.filter((record) => record['msg'] === 'tool call started');
    expect(started).toHaveLength(SERVED.calls.filter((call) => call.expect.handler_called !== false).length);
    for (const record of started) {
      for (const field of SERVED.logs.call_fields) {
        expect(record[field]).toBeTruthy();
      }
    }
    for (const token of sent) {
      expect(logs.lines.some((line) => line.includes(token))).toBe(false);
    }
  });
});
