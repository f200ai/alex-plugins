import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer, type CallToolResult, type McpHttpHandler } from '@modelcontextprotocol/server';
import type { ZodObject } from 'zod';

import {
  CALLER_META_KEY,
  callerVerificationFromEnv,
  createCallerVerifier,
  jwksUrlFor,
  type Caller,
  type CallerVerification,
  type CallerVerifier,
} from './caller.ts';
import { createConfig, invalidConfig, missingConfig, type ConfigDeclaration } from './config.ts';
import { CallerTokenError, PluginDefinitionError } from './errors.ts';
import { createHttp, type Fetch } from './http.ts';
import { createLogger, stdoutSink, type Logger, type LogSink } from './log.ts';
import {
  MANIFEST_FILE,
  MANIFEST_MIME_TYPE,
  MANIFEST_URI,
  manifestProblems,
  MANIFEST_SDK,
  manifestYaml,
  type ArgumentAudit,
  type Manifest,
  type ManifestConfig,
} from './manifest.ts';
import { REFUSAL_META_KEY, ToolRefusal } from './refusal.ts';
import { envelope } from './result.ts';
import { createSecrets, missingSecrets, type Env, type SecretDeclaration } from './secrets.ts';
import type { AnyTool, ToolContext } from './tool.ts';

/** Path of the MCP endpoint (streamable HTTP). */
export const MCP_PATH = '/mcp';
/** Liveness: 200 while the process serves HTTP. */
export const HEALTH_PATH = '/healthz';
/** Readiness: 200 only when every required secret and setting is set and valid and the JWKS was read once. */
export const READY_PATH = '/readyz';
/** Set to 1 to serve each tool's fixture instead of its handler. */
export const ENV_FIXTURES = 'ALEX_PLUGIN_FIXTURES';
/** The value a required secret gets in fixture mode when it is unset. */
export const FIXTURE_SECRET_PLACEHOLDER = 'fixture-placeholder';

/**
 * A canned result of a tool for fixture mode: the result itself, or a function of the arguments. It is
 * checked against the tool's output schema like a handler's result.
 */
export type Fixture = Record<string, unknown> | ((args: unknown, ctx: ToolContext) => unknown);

export interface PluginDefinition {
  /** The manifest `name`, unique in an install: 2 to 64 of a-z, 0-9 and `-`, starting with a letter. */
  name: string;
  /** Semantic Versioning 2.0.0. */
  version: string;
  /**
   * One line on what the plugin does, sent to clients as the MCP server description. It is not part
   * of the manifest: Alex shows the tool descriptions of plugin.yaml.
   */
  description?: string;
  tools: readonly AnyTool[];
  /**
   * Secrets the handlers may read, by environment variable name, each with a description for the admin
   * who provides it. Values never appear in the manifest. Mark a secret `optional: true` when the plugin
   * works without it: the plugin is then ready with it unset, and a handler checks `ctx.secrets.has(name)`.
   */
  secrets?: readonly SecretDeclaration[];
  /**
   * Non-secret settings the install admin sets per plugin connection, read with `ctx.config`. A required
   * setting that is unset keeps the plugin not ready, naming it.
   */
  config?: readonly ConfigDeclaration[];
  /**
   * Hosts the plugin calls: lower-case DNS names (optionally starting with `*.`) or IPv4 addresses,
   * without scheme, port or path. ctx.http refuses anything else; the runtime blocks it too.
   */
  egress?: readonly string[];
  /**
   * How Alex keeps the arguments of calls in its audit log: `hash` (their SHA-256, the default) or
   * `redacted` (the arguments with secret-looking values removed).
   */
  auditArguments?: ArgumentAudit;
  /** Canned results by tool name, served instead of the handlers when ALEX_PLUGIN_FIXTURES=1. */
  fixtures?: Readonly<Record<string, Fixture>>;
  /**
   * How the caller token of each call is verified. Defaults to ALEX_ISSUER, ALEX_PLUGIN_AUDIENCE and
   * ALEX_JWKS_URL from the environment. `'insecure-dev'` checks nothing and listens on loopback only.
   */
  caller?: CallerVerification | 'insecure-dev';
  /** Where secrets, settings and caller settings are read from. Defaults to process.env. */
  env?: Env;
  /** Where log lines go. Defaults to stdout. */
  logSink?: LogSink;
}

/** What a test or a host may replace when it serves a plugin. Anything left out comes from the definition. */
export interface RuntimeOverrides {
  env?: Env;
  caller?: CallerVerification | 'insecure-dev';
  /** The fetch behind ctx.http. */
  fetch?: Fetch;
  logSink?: LogSink;
  /** Base of the retry backoff of ctx.http, in ms. */
  httpBackoffMs?: number;
}

export interface ServeOptions extends RuntimeOverrides {
  /** Defaults to PORT from the environment, then 8080. 0 picks a free port. */
  port?: number;
  /** Defaults to 0.0.0.0, or 127.0.0.1 in insecure dev mode. */
  host?: string;
}

export interface RunningPlugin {
  /** URL of the MCP endpoint. */
  url: string;
  port: number;
  close(): Promise<void>;
}

export interface Readiness {
  ready: boolean;
  /**
   * Why not, sorted: `secret_unset:NAME`, `config_unset:NAME`, `config_invalid:NAME` and
   * `jwks_never_fetched`.
   */
  reasons: string[];
}

export interface Plugin {
  readonly name: string;
  readonly version: string;
  readonly description: string | undefined;
  /** The definition, for the testing kit and tools that inspect a plugin. */
  readonly definition: PluginDefinition;
  /** The manifest v1 of this plugin. */
  manifest(): Manifest;
  /** The text of plugin.yaml. */
  manifestYaml(): string;
  /** Writes plugin.yaml (or `file`) and returns the path written. */
  writeManifest(file?: string): Promise<string>;
  /** A web-standard handler of the MCP endpoint, for runtimes other than node:http and for tests. */
  handler(overrides?: RuntimeOverrides): McpHttpHandler;
  /**
   * Serves MCP over streamable HTTP at /mcp, with /healthz and /readyz. It starts while a required secret
   * or setting is unset: /readyz then answers 503 naming it and every call is refused as `not_ready`.
   */
  serve(options?: ServeOptions): Promise<RunningPlugin>;
  /** The entry point of a plugin program: `manifest [file]` writes plugin.yaml, anything else serves. */
  run(argv?: readonly string[]): Promise<RunningPlugin | undefined>;
}

function declarations(secrets: PluginDefinition['secrets']): SecretDeclaration[] {
  return (secrets ?? []).map((secret) => ({
    name: secret.name,
    description: secret.description,
    ...(secret.optional === true ? { optional: true } : {}),
  }));
}

function configDeclarations(config: PluginDefinition['config']): ManifestConfig[] {
  return (config ?? []).map((setting) => ({
    name: setting.name,
    description: setting.description,
    type: setting.type,
    ...(setting.enum === undefined ? {} : { enum: [...setting.enum] }),
    ...(setting.default === undefined ? {} : { default: setting.default }),
    ...(setting.required === true ? { required: true } : {}),
  }));
}

function buildManifest(def: PluginDefinition, secrets: SecretDeclaration[], config: ManifestConfig[]): Manifest {
  return {
    name: def.name,
    version: def.version,
    sdk: MANIFEST_SDK,
    tools: def.tools.map((tool) => structuredClone(tool.manifest)),
    ...(secrets.length === 0 ? {} : { secrets }),
    ...(config.length === 0 ? {} : { config }),
    ...(def.egress === undefined || def.egress.length === 0 ? {} : { egress: [...def.egress] }),
    audit: { arguments: def.auditArguments ?? 'hash' },
  };
}

function fixtureProblems(def: PluginDefinition): { field: string; message: string }[] {
  const names = new Set(def.tools.map((tool) => tool.name));
  return Object.keys(def.fixtures ?? {})
    .filter((name) => !names.has(name))
    .sort()
    .map((name) => ({ field: `fixtures.${name}`, message: `${JSON.stringify(name)} is not a tool of this plugin` }));
}

function devCaller(): Caller {
  return {
    sub: 'dev',
    groups: [],
    callId: randomUUID(),
    issuer: 'insecure-dev',
    audience: 'insecure-dev',
    expiresAt: new Date(Date.now() + 60_000),
    verified: false,
  };
}

function errorResult(text: string, meta?: Record<string, unknown>): CallToolResult {
  return { isError: true, content: [{ type: 'text', text }], ...(meta === undefined ? {} : { _meta: meta }) };
}

function refusalResult(tool: string, refusal: ToolRefusal): CallToolResult {
  return errorResult(`${tool}: refused (${refusal.reason}): ${refusal.message}`, {
    [REFUSAL_META_KEY]: { reason: refusal.reason },
  });
}

/** Fixture mode gives required secrets and settings a placeholder, so a plugin runs with no real values. */
function fixtureEnv(env: Env, secrets: SecretDeclaration[], config: ManifestConfig[]): Env {
  const filled: Env = { ...env };
  for (const secret of secrets) {
    if (!secret.optional && !filled[secret.name]) {
      filled[secret.name] = FIXTURE_SECRET_PLACEHOLDER;
    }
  }
  for (const setting of config) {
    if (setting.required && !filled[setting.name]) {
      const placeholder = { string: 'fixture', number: '0', boolean: 'false', enum: setting.enum?.[0] ?? '' };
      filled[setting.name] = placeholder[setting.type];
    }
  }
  return filled;
}

interface Runtime {
  manifestText: string;
  env: Env;
  fixtures: boolean;
  log: Logger;
  insecure: boolean;
  fetch: Fetch | undefined;
  httpBackoffMs: number | undefined;
  verifier: CallerVerifier;
  readiness(): Readiness;
  /** Reads the JWKS once so readiness can say the install is reachable. */
  prefetchJwks(): Promise<void>;
}

interface CallEnv {
  token: unknown;
  signal: AbortSignal;
  progressToken: string | number | undefined;
  notify: (notification: { method: string; params: Record<string, unknown> }) => Promise<void>;
}

function abortRace<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

async function callTool(
  def: PluginDefinition,
  tool: AnyTool,
  args: unknown,
  call: CallEnv,
  rt: Runtime,
): Promise<CallToolResult> {
  let caller: Caller;
  try {
    caller = await rt.verifier(call.token);
  } catch (err) {
    const reason = err instanceof CallerTokenError ? err.reason : 'jwks_unavailable';
    rt.log.warn('caller rejected', { tool: tool.name, reason });
    return errorResult(err instanceof CallerTokenError ? err.message : 'caller token rejected');
  }

  const log = rt.log.with({ tool: tool.name, call_id: caller.callId });
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  log.info('tool call started', { sub: caller.sub, approval_id: caller.approvalId, tier: tool.tier });

  const readiness = rt.readiness();
  const notReady = readiness.reasons.filter((reason) => reason !== 'jwks_never_fetched');
  if (notReady.length > 0) {
    log.warn('tool call', { outcome: 'refused', reason: 'not_ready', not_ready: notReady });
    return refusalResult(tool.name, new ToolRefusal('not_ready', `the plugin is not ready: ${notReady.join(', ')}`));
  }

  const timeout = AbortSignal.timeout(tool.timeoutSeconds * 1000);
  const signal = AbortSignal.any([call.signal, timeout]);
  const ctx: ToolContext = {
    caller,
    callId: caller.callId,
    secrets: createSecrets(declarations(def.secrets), rt.env),
    config: createConfig(configDeclarations(def.config), rt.env),
    http: createHttp({
      egress: def.egress ?? [],
      signal,
      ...(rt.fetch === undefined ? {} : { fetch: rt.fetch }),
      ...(rt.httpBackoffMs === undefined ? {} : { backoffMs: rt.httpBackoffMs }),
    }),
    log,
    signal,
    fixtures: rt.fixtures,
    envelope: (input) => envelope(rt.fixtures ? { ...input, source: 'fixture' } : input),
    progress: async (fraction, message) => {
      if (call.progressToken === undefined) {
        return;
      }
      const progress = Math.min(1, Math.max(0, fraction));
      await call.notify({
        method: 'notifications/progress',
        params: { progressToken: call.progressToken, progress, total: 1, ...(message ? { message } : {}) },
      });
    },
  };

  let result: unknown;
  try {
    const run = async (): Promise<unknown> => {
      if (!rt.fixtures) {
        return tool.handler(args, ctx);
      }
      const fixture = def.fixtures?.[tool.name];
      if (fixture === undefined) {
        throw new ToolRefusal('no_fixture', `fixture mode is on and ${tool.name} has no fixture`);
      }
      return typeof fixture === 'function' ? fixture(args, ctx) : structuredClone(fixture);
    };
    result = await abortRace(run(), signal);
  } catch (err) {
    if (err instanceof ToolRefusal) {
      log.info('tool call', { outcome: 'refused', reason: err.reason, duration_ms: elapsed() });
      return refusalResult(tool.name, err);
    }
    if (timeout.aborted && !call.signal.aborted) {
      log.warn('tool call', { outcome: 'timeout', duration_ms: elapsed() });
      return refusalResult(
        tool.name,
        new ToolRefusal('timeout', `the call ran past its timeout of ${tool.timeoutSeconds} seconds`),
      );
    }
    log.error('tool call', { outcome: 'crash', duration_ms: elapsed(), error: err });
    return errorResult(`${tool.name}: internal error (call ${caller.callId})`);
  }

  const parsed = (tool.output as ZodObject).safeParse(result);
  if (!parsed.success) {
    const paths = parsed.error.issues.map((issue) => issue.path.join('.') || '(root)').sort();
    log.error('tool call', { outcome: 'invalid_output', duration_ms: elapsed(), paths });
    return errorResult(`${tool.name}: the result does not match the declared output schema at ${paths.join(', ')}`);
  }
  log.info('tool call', { outcome: 'ok', duration_ms: elapsed(), fixture: rt.fixtures || undefined });
  return {
    structuredContent: parsed.data as Record<string, unknown>,
    content: [{ type: 'text', text: JSON.stringify(parsed.data) }],
  };
}

function buildServer(def: PluginDefinition, rt: Runtime): McpServer {
  const server = new McpServer({
    name: def.name,
    version: def.version,
    ...(def.description === undefined ? {} : { description: def.description }),
  });
  for (const tool of def.tools) {
    server.registerTool(
      tool.name,
      {
        ...(tool.title === undefined ? {} : { title: tool.title }),
        description: tool.description,
        inputSchema: tool.input,
        outputSchema: tool.output,
        annotations: tool.annotations,
      },
      (args: unknown, ctx) => {
        const meta = ctx.mcpReq._meta;
        const progressToken = meta?.progressToken;
        return callTool(
          def,
          tool,
          args,
          {
            token: meta?.[CALLER_META_KEY],
            signal: ctx.mcpReq.signal,
            progressToken:
              typeof progressToken === 'string' || typeof progressToken === 'number' ? progressToken : undefined,
            notify: (notification) => ctx.mcpReq.notify(notification as Parameters<typeof ctx.mcpReq.notify>[0]),
          },
          rt,
        );
      },
    );
  }
  server.registerResource(
    'manifest',
    MANIFEST_URI,
    { description: 'F200 plugin manifest v1 of this plugin.', mimeType: MANIFEST_MIME_TYPE },
    () => ({ contents: [{ uri: MANIFEST_URI, mimeType: MANIFEST_MIME_TYPE, text: rt.manifestText }] }),
  );
  return server;
}

function listen(server: HttpServer, port: number, host: string): Promise<AddressInfo> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(server.address() as AddressInfo);
    });
  });
}

function portFromEnv(env: Env): number {
  const raw = env['PORT'];
  if (raw === undefined || raw === '') {
    return 8080;
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`PORT must be an integer from 0 to 65535`);
  }
  return port;
}

function buildRuntime(
  def: PluginDefinition,
  manifestText: string,
  secrets: SecretDeclaration[],
  config: ManifestConfig[],
  overrides: RuntimeOverrides,
): Runtime {
  const baseEnv = overrides.env ?? def.env ?? process.env;
  const fixtures = baseEnv[ENV_FIXTURES] === '1';
  const env = fixtures ? fixtureEnv(baseEnv, secrets, config) : baseEnv;
  const callerConfig = overrides.caller ?? def.caller;
  const insecure = callerConfig === 'insecure-dev';
  let verifier: CallerVerifier | undefined;
  let verification: CallerVerification | undefined;
  let jwksFetched = insecure;
  const getVerifier = (): CallerVerifier => {
    if (verifier === undefined) {
      if (callerConfig === 'insecure-dev') {
        verifier = () => Promise.resolve(devCaller());
      } else {
        verification = callerConfig ?? callerVerificationFromEnv(env);
        const verify = createCallerVerifier(verification);
        verifier = async (token) => {
          const caller = await verify(token);
          jwksFetched = true;
          return caller;
        };
      }
    }
    return verifier;
  };
  return {
    manifestText,
    env,
    fixtures,
    insecure,
    fetch: overrides.fetch,
    httpBackoffMs: overrides.httpBackoffMs,
    log: createLogger(overrides.logSink ?? def.logSink ?? stdoutSink, {
      plugin: def.name,
      plugin_version: def.version,
    }),
    get verifier() {
      return getVerifier();
    },
    readiness: () => {
      const reasons = [
        ...missingSecrets(secrets, env).map((name) => `secret_unset:${name}`),
        ...missingConfig(config, env).map((name) => `config_unset:${name}`),
        ...invalidConfig(config, env).map((problem) => `config_invalid:${problem.split(':')[0]}`),
        ...(jwksFetched ? [] : ['jwks_never_fetched']),
      ].sort();
      return { ready: reasons.length === 0, reasons };
    },
    prefetchJwks: async () => {
      getVerifier();
      if (jwksFetched || verification === undefined) {
        return;
      }
      try {
        const response = await fetch(jwksUrlFor(verification), { signal: AbortSignal.timeout(5_000) });
        jwksFetched = response.ok;
        await response.body?.cancel();
      } catch {
        jwksFetched = false;
      }
    },
  };
}

/**
 * Checks a plugin definition against the manifest v1 rules and returns the plugin. Throws
 * PluginDefinitionError naming every problem, so an invalid plugin fails at import, not at registration.
 */
export function definePlugin(def: PluginDefinition): Plugin {
  const declared = declarations(def.secrets);
  const config = configDeclarations(def.config);
  const manifest = buildManifest(def, declared, config);
  const problems = [...manifestProblems(manifest), ...fixtureProblems(def)];
  if (problems.length > 0) {
    throw new PluginDefinitionError(problems);
  }
  const manifestText = manifestYaml(manifest);
  const runtime = (overrides: RuntimeOverrides = {}) => buildRuntime(def, manifestText, declared, config, overrides);

  const handler = (overrides: RuntimeOverrides = {}): McpHttpHandler => {
    const rt = runtime(overrides);
    return createMcpHandler(() => buildServer(def, rt), {
      onerror: (error) => rt.log.error('mcp handler', { error }),
    });
  };

  const serve = async (options: ServeOptions = {}): Promise<RunningPlugin> => {
    const rt = runtime(options);
    if (rt.insecure) {
      rt.log.warn('insecure dev mode: caller tokens are not verified, listening on loopback only');
    }
    if (rt.fixtures) {
      rt.log.warn('fixture mode: tools answer with fixtures, results are marked source fixture');
    }
    await rt.prefetchJwks();
    const start = rt.readiness();
    if (!start.ready) {
      rt.log.error('plugin not ready', { reasons: start.reasons });
    }

    const mcp = createMcpHandler(() => buildServer(def, rt), {
      onerror: (error) => rt.log.error('mcp handler', { error }),
    });
    const node = toNodeHandler(mcp, { onerror: (error) => rt.log.error('http', { error }) });
    const http = createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0];
      if (path === MCP_PATH) {
        void node(req, res);
        return;
      }
      if (path === HEALTH_PATH && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', plugin: def.name, version: def.version }));
        return;
      }
      if (path === READY_PATH && req.method === 'GET') {
        void rt.prefetchJwks().then(() => {
          const readiness = rt.readiness();
          res.writeHead(readiness.ready ? 200 : 503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ...readiness, plugin: def.name, version: def.version, fixtures: rt.fixtures }));
        });
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });

    const env = options.env ?? def.env ?? process.env;
    const host = rt.insecure ? '127.0.0.1' : (options.host ?? '0.0.0.0');
    const address = await listen(http, options.port ?? portFromEnv(env), host);
    const urlHost = host === '0.0.0.0' ? '127.0.0.1' : host;
    const url = `http://${urlHost}:${address.port}${MCP_PATH}`;
    rt.log.info('plugin listening', { host, port: address.port, tools: def.tools.length, ready: start.ready });
    return {
      url,
      port: address.port,
      close: async () => {
        await mcp.close();
        await new Promise<void>((resolve, reject) => {
          http.close((err) => (err ? reject(err) : resolve()));
          http.closeAllConnections();
        });
      },
    };
  };

  const writeManifest = async (file: string = MANIFEST_FILE): Promise<string> => {
    await writeFile(file, manifestText, 'utf8');
    return file;
  };

  return {
    name: def.name,
    version: def.version,
    description: def.description,
    definition: def,
    manifest: () => structuredClone(manifest),
    manifestYaml: () => manifestText,
    writeManifest,
    handler,
    serve,
    run: async (argv = process.argv.slice(2)) => {
      if (argv[0] === 'manifest') {
        const file = await writeManifest(argv[1]);
        createLogger(def.logSink ?? stdoutSink, { plugin: def.name, plugin_version: def.version }).info(
          'manifest written',
          { file, tools: def.tools.length },
        );
        return undefined;
      }
      return serve();
    },
  };
}
