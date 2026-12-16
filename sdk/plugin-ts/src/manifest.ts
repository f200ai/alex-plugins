import { stringify } from 'yaml';

import type { DefinitionProblem } from './errors.ts';
import type { SecretDeclaration } from './secrets.ts';
import { isTier, TIERS, type Tier } from './tier.ts';

/** URI of the MCP resource that serves the manifest. */
export const MANIFEST_URI = 'alex-plugin://manifest';
export const MANIFEST_MIME_TYPE = 'application/yaml';
export const MANIFEST_FILE = 'plugin.yaml';

/** The plugin SDK contract this package writes into the manifest field `sdk`. Manifest v1 is major 1. */
export const MANIFEST_SDK = '1.1';

/**
 * SHA-256 of schema/plugin.schema.json: the F200 plugin manifest v1 schema, a byte-for-byte copy of
 * pkg/pluginsdk/manifest/plugin.schema.json, which is generated from the Go types.
 */
export const MANIFEST_SCHEMA_SHA256 = '2f116789f9be41f66c1da06d39fd3ff59b71b6e231fd54b631e00ec03c05c7b6';

/** What happens to a call before an admin sets a policy for the tool. */
export const ACCESSES = ['allow', 'ask', 'deny'] as const;
export type Access = (typeof ACCESSES)[number];

/** How call arguments are kept in the audit log: their SHA-256, or the arguments with secret-looking values removed. */
export const ARGUMENT_AUDITS = ['hash', 'redacted'] as const;
export type ArgumentAudit = (typeof ARGUMENT_AUDITS)[number];

const DEFAULT_ACCESS: Record<Tier, Access> = { read: 'allow', change: 'ask', destructive: 'deny' };

/** The default access of a tier: a read is allowed, a change asks, a destructive call is denied. */
export function defaultAccessForTier(tier: Tier): Access {
  return DEFAULT_ACCESS[tier];
}

/** A sample call of a tool: shown to the model and the admin, and run by `alex plugin test` against the input schema. */
export interface ManifestExample {
  arguments: Record<string, unknown>;
  description: string;
}

export interface ManifestTool {
  /** Exactly as the MCP server lists it. */
  name: string;
  /** A short human name for the tool. */
  title?: string;
  tier: Tier;
  default_access: Access;
  /** One line for the admin who reviews the plugin. */
  description: string;
  examples?: ManifestExample[];
  /** How long one call may run, 1 to 900 seconds. Left out: the SDK default of 60. */
  timeout_seconds?: number;
  /** True when calling twice with the same arguments has the effect of calling once. */
  idempotent?: boolean;
}

/** The types of a non-secret setting. */
export const CONFIG_TYPES = ['string', 'number', 'boolean', 'enum'] as const;
export type ConfigType = (typeof CONFIG_TYPES)[number];

/** A non-secret setting the install admin sets per plugin connection. Reaches the plugin as an environment variable. */
export interface ManifestConfig {
  name: string;
  description: string;
  type: ConfigType;
  /** The allowed values of an enum setting. */
  enum?: string[];
  /** The value when the admin sets none. Not allowed on a required setting. */
  default?: string | number | boolean;
  /** True when the plugin cannot run until the admin sets it. */
  required?: boolean;
}

export interface ManifestAudit {
  arguments: ArgumentAudit;
}

/** The F200 plugin manifest v1, as written to plugin.yaml. Key order here is the order in the file. */
export interface Manifest {
  name: string;
  version: string;
  sdk: string;
  tools: ManifestTool[];
  secrets?: SecretDeclaration[];
  config?: ManifestConfig[];
  /** Lower-case DNS names (optionally starting with `*.`) or IPv4 addresses. No scheme, port or path. */
  egress?: string[];
  audit: ManifestAudit;
}

// The patterns and limits of pkg/pluginsdk/manifest/validate.go.
const NAME = /^[a-z][a-z0-9-]{0,62}[a-z0-9]$/;
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const SDK = /^1(\.(0|[1-9][0-9]*))?$/;
export const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const HOST = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const NUMERIC_LAST_LABEL = /(^|\.)[0-9]+$/;
const IPV4 = /^(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])){3}$/;

const MAX_TOOLS = 256;
const MAX_SECRETS = 64;
const MAX_EGRESS = 64;
const MAX_DESCRIPTION = 1024;
const MAX_HOST_LENGTH = 253;
const MAX_CONFIG = 64;
const MAX_EXAMPLES = 5;
const MAX_ENUM = 64;
const MAX_TITLE = 128;
const MAX_ENUM_VALUE = 128;
/** The longest `timeout_seconds` a tool may declare. */
export const MAX_TIMEOUT_SECONDS = 900;
const MAX_TIMEOUT = MAX_TIMEOUT_SECONDS;
/** Environment variables with this prefix belong to the runtime, never to a plugin's config. */
export const RESERVED_ENV_PREFIX = 'ALEX_';

function checkDescription(field: string, value: unknown, problems: DefinitionProblem[]): void {
  if (typeof value !== 'string' || value.trim() === '') {
    problems.push({ field, message: 'a description is required' });
    return;
  }
  const length = [...value].length;
  if (length > MAX_DESCRIPTION) {
    problems.push({ field, message: `${length} characters, at most ${MAX_DESCRIPTION}` });
  }
}

/** Checks `name` against `pattern` and against the names seen so far, as the Go validator does. */
function checkName(
  list: string,
  index: number,
  name: string,
  pattern: RegExp,
  accepted: string,
  seen: Map<string, number>,
  problems: DefinitionProblem[],
): void {
  const field = `${list}[${index}].name`;
  const first = seen.get(name);
  if (typeof name !== 'string' || !pattern.test(name)) {
    problems.push({ field, message: `${JSON.stringify(name)} is not ${accepted}` });
  } else if (first !== undefined) {
    problems.push({ field, message: `${JSON.stringify(name)} is already declared at ${list}[${first}]` });
  } else {
    seen.set(name, index);
  }
}

function checkTools(tools: readonly ManifestTool[], problems: DefinitionProblem[]): void {
  if (tools.length === 0) {
    problems.push({ field: 'tools', message: 'a plugin declares at least one tool' });
  }
  if (tools.length > MAX_TOOLS) {
    problems.push({ field: 'tools', message: `${tools.length} tools, at most ${MAX_TOOLS}` });
  }
  const seen = new Map<string, number>();
  tools.forEach((tool, index) => {
    const at = `tools[${index}]`;
    checkName(
      'tools',
      index,
      tool.name,
      TOOL_NAME,
      'a tool name: 1 to 128 of A-Z, a-z, 0-9, _, . and -',
      seen,
      problems,
    );
    if (!isTier(tool.tier)) {
      problems.push({ field: `${at}.tier`, message: `must be one of ${TIERS.join(', ')}` });
    }
    if (!ACCESSES.includes(tool.default_access)) {
      problems.push({ field: `${at}.default_access`, message: `must be one of ${ACCESSES.join(', ')}` });
    }
    checkDescription(`${at}.description`, tool.description, problems);
    checkToolExtras(at, tool, problems);
  });
}

function checkToolExtras(at: string, tool: ManifestTool, problems: DefinitionProblem[]): void {
  if (tool.title !== undefined) {
    const length = [...tool.title].length;
    if (typeof tool.title !== 'string' || tool.title.trim() === '' || length > MAX_TITLE) {
      problems.push({ field: `${at}.title`, message: `a title is 1 to ${MAX_TITLE} characters and not blank` });
    }
  }
  const timeout = tool.timeout_seconds;
  if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT)) {
    problems.push({
      field: `${at}.timeout_seconds`,
      message: `${timeout} is out of range: 1 to ${MAX_TIMEOUT} seconds, or left out for the SDK default`,
    });
  }
  const examples = tool.examples ?? [];
  if (examples.length > MAX_EXAMPLES) {
    problems.push({ field: `${at}.examples`, message: `${examples.length} examples, at most ${MAX_EXAMPLES}` });
  }
  examples.forEach((example, index) => {
    const ex = `${at}.examples[${index}]`;
    if (!isPlainObject(example.arguments)) {
      problems.push({
        field: `${ex}.arguments`,
        message: 'arguments are an object; write {} for a call without arguments',
      });
    }
    checkDescription(`${ex}.description`, example.description, problems);
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function defaultMatches(setting: ManifestConfig): boolean {
  const value = setting.default;
  switch (typeof value) {
    case 'string':
      return setting.type === 'string' || (setting.type === 'enum' && (setting.enum ?? []).includes(value));
    case 'boolean':
      return setting.type === 'boolean';
    case 'number':
      return setting.type === 'number' && Number.isFinite(value);
    default:
      return false;
  }
}

function checkConfigType(at: string, setting: ManifestConfig, problems: DefinitionProblem[]): void {
  if (!CONFIG_TYPES.includes(setting.type)) {
    problems.push({
      field: `${at}.type`,
      message: `${JSON.stringify(setting.type)} is not one of ${CONFIG_TYPES.join(', ')}`,
    });
    return;
  }
  const values = setting.enum;
  if (setting.type === 'enum' && (values === undefined || values.length === 0)) {
    problems.push({ field: `${at}.enum`, message: 'an enum setting lists its values' });
  } else if (setting.type !== 'enum' && values !== undefined) {
    problems.push({ field: `${at}.enum`, message: `only an enum setting lists values; this one is ${setting.type}` });
  } else if (values !== undefined && values.length > MAX_ENUM) {
    problems.push({ field: `${at}.enum`, message: `${values.length} values, at most ${MAX_ENUM}` });
  }
  const seen = new Map<string, number>();
  (values ?? []).forEach((value, index) => {
    const field = `${at}.enum[${index}]`;
    const first = seen.get(value);
    if (typeof value !== 'string' || value.trim() === '' || [...value].length > MAX_ENUM_VALUE) {
      problems.push({ field, message: `a value is 1 to ${MAX_ENUM_VALUE} characters and not blank` });
    } else if (first !== undefined) {
      problems.push({ field, message: `${JSON.stringify(value)} is already listed at enum[${first}]` });
    } else {
      seen.set(value, index);
    }
  });
  if (setting.default === undefined) {
    return;
  }
  if (setting.required) {
    problems.push({
      field: `${at}.default`,
      message: 'a required setting has no default: drop the default or required',
    });
  }
  if (!defaultMatches(setting)) {
    const hint = setting.type === 'enum' ? `: one of ${(values ?? []).join(', ')}` : '';
    problems.push({
      field: `${at}.default`,
      message: `${JSON.stringify(setting.default)} is not a valid ${setting.type} value${hint}`,
    });
  }
}

function checkConfig(
  config: readonly ManifestConfig[],
  secrets: readonly SecretDeclaration[],
  problems: DefinitionProblem[],
): void {
  if (config.length > MAX_CONFIG) {
    problems.push({ field: 'config', message: `${config.length} settings, at most ${MAX_CONFIG}` });
  }
  const secretAt = new Map<string, number>();
  secrets.forEach((secret, index) => {
    if (!secretAt.has(secret.name)) {
      secretAt.set(secret.name, index);
    }
  });
  const seen = new Map<string, number>();
  config.forEach((setting, index) => {
    const at = `config[${index}]`;
    const name = setting.name;
    const quoted = JSON.stringify(name);
    const first = seen.get(name);
    const secret = secretAt.get(name);
    if (typeof name !== 'string' || !SECRET_NAME.test(name)) {
      problems.push({
        field: `${at}.name`,
        message: `${quoted} is not a setting name: 1 to 64 of A-Z, 0-9 and _, starting with a letter`,
      });
    } else if (name.startsWith(RESERVED_ENV_PREFIX)) {
      problems.push({
        field: `${at}.name`,
        message: `${quoted} starts with ${RESERVED_ENV_PREFIX}, which the runtime reserves`,
      });
    } else if (first !== undefined) {
      problems.push({ field: `${at}.name`, message: `${quoted} is already declared at config[${first}]` });
    } else if (secret !== undefined) {
      problems.push({
        field: `${at}.name`,
        message: `${quoted} is already declared as secrets[${secret}]; a name is a secret or a setting, not both`,
      });
    } else {
      seen.set(name, index);
    }
    checkDescription(`${at}.description`, setting.description, problems);
    checkConfigType(at, setting, problems);
  });
}

const NUMBER = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/;

/**
 * Why `raw`, the text of an environment variable, is not a value of `setting`; undefined when it is.
 * The rules of ConfigValueProblem in pkg/pluginsdk/manifest.
 */
export function configValueProblem(setting: ManifestConfig, raw: string): string | undefined {
  const quoted = JSON.stringify(raw);
  switch (setting.type) {
    case 'number':
      return NUMBER.test(raw) ? undefined : `${setting.name}: ${quoted} is not a number`;
    case 'boolean':
      return raw === 'true' || raw === 'false' ? undefined : `${setting.name}: ${quoted} is not true or false`;
    case 'enum':
      return (setting.enum ?? []).includes(raw)
        ? undefined
        : `${setting.name}: ${quoted} is not one of ${(setting.enum ?? []).join(', ')}`;
    default:
      return undefined;
  }
}

function checkSecrets(secrets: readonly SecretDeclaration[], problems: DefinitionProblem[]): void {
  if (secrets.length > MAX_SECRETS) {
    problems.push({ field: 'secrets', message: `${secrets.length} secrets, at most ${MAX_SECRETS}` });
  }
  const seen = new Map<string, number>();
  secrets.forEach((secret, index) => {
    const accepted = 'a secret name: 1 to 64 of A-Z, 0-9 and _, starting with a letter';
    checkName('secrets', index, secret.name, SECRET_NAME, accepted, seen, problems);
    checkDescription(`secrets[${index}].description`, secret.description, problems);
  });
}

function checkEgress(hosts: readonly string[], problems: DefinitionProblem[]): void {
  if (hosts.length > MAX_EGRESS) {
    problems.push({ field: 'egress', message: `${hosts.length} hosts, at most ${MAX_EGRESS}` });
  }
  const seen = new Map<string, number>();
  hosts.forEach((host, index) => {
    const field = `egress[${index}]`;
    const quoted = JSON.stringify(host);
    if (typeof host !== 'string' || host.length > MAX_HOST_LENGTH || !HOST.test(host)) {
      problems.push({
        field,
        message: `${quoted} is not a host: a lower-case DNS name or IPv4 address without scheme, port or path; a DNS name may start with *.`,
      });
      return;
    }
    const wildcard = host.startsWith('*.');
    const base = wildcard ? host.slice(2) : host;
    const first = seen.get(host);
    if (NUMERIC_LAST_LABEL.test(base) && (wildcard || !IPV4.test(base))) {
      problems.push({
        field,
        message: `${quoted} is not an IPv4 address: four numbers from 0 to 255, no wildcard`,
      });
    } else if (wildcard && !base.includes('.')) {
      problems.push({ field, message: `${quoted} is too broad: a wildcard needs at least two labels after *.` });
    } else if (first !== undefined) {
      problems.push({ field, message: `${quoted} is already listed at egress[${first}]` });
    } else {
      seen.set(host, index);
    }
  });
}

/**
 * Problems of a manifest against the v1 spec, in the order of the manifest fields. The rules are those
 * of the Go validator (pkg/pluginsdk/manifest), which stays the authority.
 */
export function manifestProblems(manifest: Manifest): DefinitionProblem[] {
  const problems: DefinitionProblem[] = [];
  if (typeof manifest.name !== 'string' || !NAME.test(manifest.name)) {
    problems.push({
      field: 'name',
      message: `${JSON.stringify(manifest.name)} is not a plugin name: 2 to 64 of a-z, 0-9 and -, starting with a letter and not ending with -`,
    });
  }
  if (typeof manifest.version !== 'string' || !SEMVER.test(manifest.version)) {
    problems.push({
      field: 'version',
      message: `${JSON.stringify(manifest.version)} is not a semantic version (MAJOR.MINOR.PATCH)`,
    });
  }
  if (typeof manifest.sdk !== 'string' || !SDK.test(manifest.sdk)) {
    problems.push({
      field: 'sdk',
      message: `${JSON.stringify(manifest.sdk)} is not a supported SDK contract: manifest v1 accepts 1 or 1.MINOR`,
    });
  }
  checkTools(manifest.tools, problems);
  checkSecrets(manifest.secrets ?? [], problems);
  checkConfig(manifest.config ?? [], manifest.secrets ?? [], problems);
  checkEgress(manifest.egress ?? [], problems);
  if (!ARGUMENT_AUDITS.includes(manifest.audit?.arguments)) {
    problems.push({ field: 'audit.arguments', message: `must be one of ${ARGUMENT_AUDITS.join(', ')}` });
  }
  return problems;
}

/** The first line of plugin.yaml: it points an editor's YAML language server at the manifest schema. */
const SCHEMA_COMMENT =
  '# yaml-language-server: $schema=https://f200.tech/schemas/plugin-manifest/v1/plugin.schema.json\n';

/** The manifest as the text of plugin.yaml. The same input always gives the same bytes. */
export function manifestYaml(manifest: Manifest): string {
  return SCHEMA_COMMENT + stringify(manifest, { lineWidth: 0, aliasDuplicateObjects: false });
}
