import { z } from 'zod';

import type { Caller } from './caller.ts';
import type { Config } from './config.ts';
import { PluginDefinitionError, type DefinitionProblem } from './errors.ts';
import type { Http } from './http.ts';
import type { Logger } from './log.ts';
import {
  ACCESSES,
  defaultAccessForTier,
  MAX_TIMEOUT_SECONDS,
  TOOL_NAME,
  type Access,
  type ManifestExample,
  type ManifestTool,
} from './manifest.ts';
import type { Envelope, EnvelopeInput } from './result.ts';
import type { Secrets } from './secrets.ts';
import { annotationsForTier, isTier, TIERS, type Tier, type TierAnnotations } from './tier.ts';

/** How long a call may run when the tool declares no `timeoutSeconds`. */
export const DEFAULT_TIMEOUT_SECONDS = 60;

/** What a tool handler gets besides its arguments. */
export interface ToolContext {
  /** The person the call is made for, from the verified caller token. */
  caller: Caller;
  /** Id of this call in Alex's call log. Also on every line of `log`. */
  callId: string;
  /** Declared secrets, read from the environment. */
  secrets: Secrets;
  /** Declared settings, typed, with their defaults. */
  config: Config;
  /** HTTP bound to the plugin's egress, this call's timeout and its cancellation. */
  http: Http;
  /** JSON logger bound to the plugin, the tool and the call id. */
  log: Logger;
  /** Aborted when Alex cancels the call or the tool's timeout passes. */
  signal: AbortSignal;
  /** Reports progress, 0 to 1, as an MCP progress notification when the client asked for one. */
  progress(fraction: number, message?: string): Promise<void>;
  /** An envelope (subject, source, observed_at, age_seconds, complete); source is `fixture` in fixture mode. */
  envelope(input: EnvelopeInput): Envelope;
  /** True when ALEX_PLUGIN_FIXTURES=1 serves fixtures instead of handlers. */
  fixtures: boolean;
}

export interface ToolExample<I extends z.ZodObject> {
  arguments: z.input<I>;
  description: string;
}

export interface ToolDefinition<I extends z.ZodObject, O extends z.ZodObject> {
  /** 1 to 128 of A-Z, a-z, 0-9, `_`, `.` and `-`; unique in the plugin. */
  name: string;
  /** A short human name, 1 to 128 characters. */
  title?: string;
  /** One line for the model that calls the tool and for the admin who reviews the plugin. Required by the manifest. */
  description: string;
  tier: Tier;
  /**
   * What happens to a call before an admin sets a policy. Defaults by tier: read is `allow`, change is
   * `ask`, destructive is `deny`.
   */
  defaultAccess?: Access;
  /** Up to 5 sample calls. Each one's arguments must match `input`; definePlugin refuses one that does not. */
  examples?: readonly ToolExample<I>[];
  /** How long one call may run, 1 to 900 seconds. Default 60. */
  timeoutSeconds?: number;
  /** True when calling twice with the same arguments has the effect of calling once. */
  idempotent?: boolean;
  /** Arguments. A z.object, so the JSON Schema root is an object. */
  input: I;
  /** Structured result. A z.object. The handler's return value is checked against it. */
  output: O;
  handler: (args: z.output<I>, ctx: ToolContext) => z.input<O> | Promise<z.input<O>>;
}

/** A checked tool, ready for definePlugin. */
export interface Tool<I extends z.ZodObject = z.ZodObject, O extends z.ZodObject = z.ZodObject> {
  readonly name: string;
  readonly title: string | undefined;
  readonly description: string;
  readonly tier: Tier;
  readonly defaultAccess: Access;
  readonly annotations: TierAnnotations & { idempotentHint?: boolean };
  readonly timeoutSeconds: number;
  readonly input: I;
  readonly output: O;
  readonly manifest: ManifestTool;
  readonly handler: ToolDefinition<I, O>['handler'];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a list of tools holds tools of different schemas
export type AnyTool = Tool<any, any>;

/** The MCP server lists each schema as JSON Schema, so one that cannot be written as such is refused here. */
function checkSchema(field: string, schema: unknown, io: 'input' | 'output', problems: DefinitionProblem[]): boolean {
  if (!(schema instanceof z.ZodObject)) {
    problems.push({ field, message: 'must be a z.object({...})' });
    return false;
  }
  try {
    z.toJSONSchema(schema, { io });
    return true;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    problems.push({ field, message: `cannot be written as JSON Schema: ${reason}` });
    return false;
  }
}

function checkExamples(
  at: string,
  examples: readonly { arguments: unknown }[],
  input: z.ZodObject,
  problems: DefinitionProblem[],
): void {
  examples.forEach((example, index) => {
    const parsed = input.safeParse(example.arguments);
    if (!parsed.success) {
      const paths = parsed.error.issues.map((issue) => issue.path.join('.') || '(root)').sort();
      problems.push({
        field: `${at}.examples[${index}].arguments`,
        message: `do not match the input schema at ${paths.join(', ')}`,
      });
    }
  });
}

function manifestEntry<I extends z.ZodObject, O extends z.ZodObject>(
  def: ToolDefinition<I, O>,
  defaultAccess: Access,
): ManifestTool {
  const examples: ManifestExample[] | undefined = def.examples?.map((example) => ({
    arguments: structuredClone(example.arguments) as Record<string, unknown>,
    description: example.description,
  }));
  return {
    name: def.name,
    ...(def.title === undefined ? {} : { title: def.title }),
    tier: def.tier,
    default_access: defaultAccess,
    description: def.description,
    ...(examples === undefined || examples.length === 0 ? {} : { examples }),
    ...(def.timeoutSeconds === undefined ? {} : { timeout_seconds: def.timeoutSeconds }),
    ...(def.idempotent === true ? { idempotent: true } : {}),
  };
}

/**
 * Checks a tool definition and derives what Alex needs from it: the MCP annotations from the tier and
 * the tool's entry in the manifest. Throws PluginDefinitionError naming every problem.
 */
export function defineTool<I extends z.ZodObject, O extends z.ZodObject>(def: ToolDefinition<I, O>): Tool<I, O> {
  const problems: DefinitionProblem[] = [];
  const at = `tool ${JSON.stringify(def.name)}`;
  if (typeof def.name !== 'string' || !TOOL_NAME.test(def.name)) {
    problems.push({ field: `${at}.name`, message: 'must be 1 to 128 of A-Z, a-z, 0-9, _, . and -' });
  }
  if (typeof def.description !== 'string' || def.description.trim() === '') {
    problems.push({ field: `${at}.description`, message: 'a description is required' });
  }
  if (!isTier(def.tier)) {
    problems.push({ field: `${at}.tier`, message: `must be one of ${TIERS.join(', ')}` });
  }
  if (def.defaultAccess !== undefined && !ACCESSES.includes(def.defaultAccess)) {
    problems.push({ field: `${at}.defaultAccess`, message: `must be one of ${ACCESSES.join(', ')}` });
  }
  if (typeof def.handler !== 'function') {
    problems.push({ field: `${at}.handler`, message: 'must be a function' });
  }
  const timeout = def.timeoutSeconds;
  if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_SECONDS)) {
    problems.push({ field: `${at}.timeoutSeconds`, message: `must be an integer from 1 to ${MAX_TIMEOUT_SECONDS}` });
  }
  if (checkSchema(`${at}.input`, def.input, 'input', problems)) {
    checkExamples(at, def.examples ?? [], def.input, problems);
  }
  checkSchema(`${at}.output`, def.output, 'output', problems);
  if (problems.length > 0) {
    throw new PluginDefinitionError(problems);
  }
  const defaultAccess = def.defaultAccess ?? defaultAccessForTier(def.tier);
  return Object.freeze({
    name: def.name,
    title: def.title,
    description: def.description,
    tier: def.tier,
    defaultAccess,
    annotations: { ...annotationsForTier(def.tier), ...(def.idempotent === true ? { idempotentHint: true } : {}) },
    timeoutSeconds: def.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
    input: def.input,
    output: def.output,
    manifest: manifestEntry(def, defaultAccess),
    handler: def.handler,
  });
}
