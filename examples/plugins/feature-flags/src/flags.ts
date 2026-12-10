// The flag service the plugin talks to: a generic flag REST API over ctx.http, and the shapes the tools use.
// ctx.http allows https only and only the hosts under egress. Refusals name the host, the operation and the
// HTTP status, never the token or a response body.
import { ToolRefusal, type Http } from '@f200/alex-plugin';

export const FLAG_STATES = ['on', 'off', 'unknown'] as const;

/** `unknown` is a state the upstream reported that is not a boolean; it never counts as on or off. */
export type FlagState = (typeof FLAG_STATES)[number];

export interface Flag {
  key: string;
  name: string;
  state: FlagState;
  /** What the upstream said when the state is unknown, cut to 64 characters. */
  raw_state?: string;
  updated_at?: string;
  updated_by?: string;
}

export interface FlagChange {
  id: string;
  flag: string;
  at: string;
  actor: string;
  /** `flip` turned the flag on or off; `edit` changed something else (targeting, rollout, name). */
  kind: 'flip' | 'edit';
  from_state: FlagState;
  to_state: FlagState;
  approval_id?: string;
  call_id?: string;
  comment?: string;
}

/** What the plugin records with a switch, so the flag service names the Alex approval it ran for. */
export interface SwitchMeta {
  approval_id: string;
  call_id: string;
  requested_by: string;
  reason?: string;
}

export interface FlagService {
  /** Host of the flag service, or `fixture` in fixture mode. */
  readonly host: string;
  list(project: string, environment: string): Promise<Flag[]>;
  /** Changes with `from <= at <= to`, of one flag or of all, in any order. */
  history(project: string, environment: string, flag: string | undefined, from: Date, to: Date): Promise<FlagChange[]>;
  /** Sets the flag and returns it as the service reports it afterwards. */
  setState(project: string, environment: string, flag: string, enabled: boolean, meta: SwitchMeta): Promise<Flag>;
}

const MAX_TEXT = 500;

export function stateOf(enabled: unknown): FlagState {
  if (enabled === true) {
    return 'on';
  }
  return enabled === false ? 'off' : 'unknown';
}

function text(value: unknown, max = MAX_TEXT): string | undefined {
  return typeof value === 'string' && value !== '' ? value.slice(0, max) : undefined;
}

function rfc3339(value: unknown): string | undefined {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    return undefined;
  }
  return new Date(value).toISOString();
}

export function toFlag(raw: Record<string, unknown>): Flag | undefined {
  const key = text(raw['key'], 256);
  if (key === undefined) {
    return undefined;
  }
  const state = stateOf(raw['enabled']);
  const updatedAt = rfc3339(raw['updated_at']);
  const updatedBy = text(raw['updated_by'], 256);
  return {
    key,
    name: text(raw['name'], 256) ?? key,
    state,
    ...(state === 'unknown' ? { raw_state: JSON.stringify(raw['enabled'] ?? null).slice(0, 64) } : {}),
    ...(updatedAt === undefined ? {} : { updated_at: updatedAt }),
    ...(updatedBy === undefined ? {} : { updated_by: updatedBy }),
  };
}

export function toChange(raw: Record<string, unknown>): FlagChange | undefined {
  const id = typeof raw['id'] === 'number' ? String(raw['id']) : text(raw['id'], 128);
  const flag = text(raw['flag'], 256);
  const at = rfc3339(raw['at']);
  if (id === undefined || flag === undefined || at === undefined) {
    return undefined;
  }
  const from = stateOf(raw['enabled_before']);
  const to = stateOf(raw['enabled_after']);
  const approvalId = text(raw['approval_id'], 128);
  const callId = text(raw['call_id'], 128);
  const comment = text(raw['comment']);
  return {
    id,
    flag,
    at,
    actor: text(raw['actor'], 256) ?? 'unknown',
    kind: from !== 'unknown' && to !== 'unknown' && from !== to ? 'flip' : 'edit',
    from_state: from,
    to_state: to,
    ...(approvalId === undefined ? {} : { approval_id: approvalId }),
    ...(callId === undefined ? {} : { call_id: callId }),
    ...(comment === undefined ? {} : { comment }),
  };
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export interface HttpFlagServiceOptions {
  http: Http;
  /** Name of the config entry that held `url`, so that a refusal can name it. */
  urlConfig: string;
  /** Base URL of the flag API, https. */
  url: string;
  /** Name of the secret that held `token`, so that a refusal can name it without its value. */
  tokenSecret: string;
  /** Bearer token. Never logged, never put into a refusal. */
  token: string;
  requestTimeoutMs?: number;
}

/**
 * The generic flag REST API this plugin speaks:
 *   GET /api/v1/projects/{p}/environments/{e}/flags                 -> { flags: [{ key, name, enabled, updated_at, updated_by }] }
 *   GET /api/v1/projects/{p}/environments/{e}/changes?from&to[&flag] -> { changes: [{ id, flag, at, actor, enabled_before, enabled_after, comment, approval_id, call_id }] }
 *   PUT /api/v1/projects/{p}/environments/{e}/flags/{key}/state      <- { enabled, approval_id, call_id, requested_by, reason } -> the flag
 */
export function createHttpFlagService(options: HttpFlagServiceOptions): FlagService {
  let base: URL;
  try {
    base = new URL(options.url);
  } catch {
    throw new ToolRefusal('not_ready', `${options.urlConfig} is not a URL`);
  }
  if (base.username !== '' || base.password !== '' || base.search !== '') {
    throw new ToolRefusal(
      'not_ready',
      `${options.urlConfig} must hold no credentials and no query string: the token comes from ${options.tokenSecret}`,
    );
  }
  const host = base.host;
  const root = `${base.origin}${base.pathname.replace(/\/+$/, '')}/api/v1`;
  const envPath = (project: string, environment: string) =>
    `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(environment)}`;

  async function request(
    method: 'GET' | 'PUT',
    path: string,
    what: string,
    extra: { query?: Record<string, string>; body?: unknown } = {},
  ): Promise<Record<string, unknown>> {
    const res = await options.http.request(`${root}${path}`, {
      method,
      headers: { authorization: `Bearer ${options.token}`, accept: 'application/json' },
      timeoutMs: options.requestTimeoutMs ?? 15_000,
      ...(extra.query === undefined ? {} : { query: extra.query }),
      ...(extra.body === undefined ? {} : { json: extra.body }),
    });
    if (res.status === 401 || res.status === 403) {
      throw new ToolRefusal(
        'upstream_status',
        `flag service at ${host} refused ${what} (HTTP ${res.status}): check ${options.tokenSecret} and its permissions`,
      );
    }
    if (res.status === 404) {
      throw new ToolRefusal(
        'not_found',
        `flag service at ${host} does not know ${what.replace(/^(list|read|set) /, '')}`,
      );
    }
    if (!res.ok) {
      throw new ToolRefusal('upstream_status', `flag service at ${host} answered HTTP ${res.status} to ${what}`);
    }
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = asObject(res.json());
    } catch {
      parsed = undefined;
    }
    if (parsed === undefined) {
      throw new ToolRefusal(
        'upstream_status',
        `flag service at ${host} returned something other than a JSON object to ${what}`,
      );
    }
    return parsed;
  }

  function records(body: Record<string, unknown>, field: string): Record<string, unknown>[] {
    const list = body[field];
    if (!Array.isArray(list)) {
      throw new ToolRefusal('upstream_status', `flag service at ${host} returned no ${field} list`);
    }
    return list.map(asObject).filter((item) => item !== undefined);
  }

  return {
    host,

    async list(project, environment) {
      const body = await request(
        'GET',
        `${envPath(project, environment)}/flags`,
        `list project ${project} environment ${environment}`,
      );
      return records(body, 'flags')
        .map(toFlag)
        .filter((flag) => flag !== undefined);
    },

    async history(project, environment, flag, from, to) {
      const query: Record<string, string> = { from: from.toISOString(), to: to.toISOString() };
      if (flag !== undefined) {
        query['flag'] = flag;
      }
      const body = await request(
        'GET',
        `${envPath(project, environment)}/changes`,
        `read project ${project} environment ${environment}`,
        { query },
      );
      return records(body, 'changes')
        .map(toChange)
        .filter((change) => change !== undefined);
    },

    async setState(project, environment, flag, enabled, meta) {
      const body = await request(
        'PUT',
        `${envPath(project, environment)}/flags/${encodeURIComponent(flag)}/state`,
        `set flag ${flag} in project ${project} environment ${environment}`,
        { body: { enabled, ...meta } },
      );
      const updated = toFlag(body);
      if (updated === undefined) {
        throw new ToolRefusal(
          'upstream_status',
          `flag service at ${host} answered the switch of ${flag} without the flag`,
        );
      }
      return updated;
    },
  };
}
