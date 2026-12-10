// The job runner the plugin talks to: a generic runbook REST API over ctx.http, and the shapes the tools use.
import { ToolRefusal, type Http } from '@f200/alex-plugin';

export const JOB_STATES = ['queued', 'running', 'succeeded', 'failed', 'aborted', 'timed_out', 'unknown'] as const;

/** `unknown` is a state the runner reported that this plugin does not recognise: never ok, never finished. */
export type JobState = (typeof JOB_STATES)[number];

export interface Job {
  id: string;
  name: string;
  description: string;
  tags: string[];
  dangerous: boolean;
}

export interface Execution {
  id: string;
  job_id: string;
  state: JobState;
  /** What the runner said when the state is unknown, cut to 64 characters. */
  raw_state?: string;
  started_at?: string;
  finished_at?: string;
  approval_id?: string;
  call_id?: string;
  requested_by?: string;
}

/** What the plugin sends with a run, so the runner records the Alex approval it ran for. */
export interface RunMeta {
  approval_id: string;
  call_id: string;
  requested_by: string;
  reason?: string;
}

export interface JobService {
  /** Host of the runner, or `fixture` in fixture mode. */
  readonly host: string;
  readonly source: 'live' | 'fixture';
  listJobs(): Promise<Job[]>;
  run(jobId: string, parameters: Record<string, string>, meta: RunMeta): Promise<Execution>;
  execution(id: string): Promise<Execution>;
}

const STATE_WORDS: Record<string, JobState> = {
  queued: 'queued',
  pending: 'queued',
  scheduled: 'queued',
  running: 'running',
  succeeded: 'succeeded',
  success: 'succeeded',
  successful: 'succeeded',
  failed: 'failed',
  failure: 'failed',
  error: 'failed',
  aborted: 'aborted',
  canceled: 'aborted',
  cancelled: 'aborted',
  timed_out: 'timed_out',
  timedout: 'timed_out',
  timeout: 'timed_out',
};

export function stateOf(raw: unknown): JobState {
  return typeof raw === 'string'
    ? (STATE_WORDS[raw.trim().toLowerCase().replace(/[- ]/g, '_')] ?? 'unknown')
    : 'unknown';
}

/** null: the state is unknown, so whether it finished cannot be said. */
export function finishedOf(state: JobState): boolean | null {
  if (state === 'unknown') {
    return null;
  }
  return state !== 'queued' && state !== 'running';
}

const MAX_TEXT = 500;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 15_000;

const text = (value: unknown, max = MAX_TEXT): string | undefined =>
  typeof value === 'string' && value !== ''
    ? value.slice(0, max)
    : typeof value === 'number'
      ? String(value)
      : undefined;

const time = (value: unknown): string | undefined =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : undefined;

const asObject = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

export function toJob(raw: unknown): Job | undefined {
  const o = asObject(raw);
  const id = text(o?.['id'], 128);
  if (o === undefined || id === undefined) {
    return undefined;
  }
  const tags = Array.isArray(o['tags']) ? o['tags'].map((t) => text(t, 64)).filter((t) => t !== undefined) : [];
  return {
    id,
    name: text(o['name'], 256) ?? id,
    description: text(o['description']) ?? '',
    tags: [...new Set(tags)].sort(),
    // Any value but false or absent counts as dangerous: an unreadable flag must not unhide a job.
    dangerous: o['dangerous'] !== false && o['dangerous'] !== undefined,
  };
}

export function toExecution(raw: unknown): Execution | undefined {
  const o = asObject(raw);
  const id = text(o?.['id'], 128);
  const jobId = text(o?.['job_id'], 128);
  if (o === undefined || id === undefined || jobId === undefined) {
    return undefined;
  }
  const state = stateOf(o['state']);
  const optional = {
    started_at: time(o['started_at']),
    finished_at: time(o['finished_at']),
    approval_id: text(o['approval_id'], 128),
    call_id: text(o['call_id'], 128),
    requested_by: text(o['requested_by'], 256),
  };
  return {
    id,
    job_id: jobId,
    state,
    ...(state === 'unknown' ? { raw_state: JSON.stringify(o['state'] ?? null).slice(0, 64) } : {}),
    ...Object.fromEntries(Object.entries(optional).filter(([, v]) => v !== undefined)),
  };
}

/**
 * The base URL of the runner, checked before any request: a URL, without credentials in it. https and
 * the egress host are enforced by ctx.http.
 */
export function runnerBase(raw: string): URL {
  let base: URL;
  try {
    base = new URL(raw);
  } catch {
    throw new ToolRefusal('not_ready', 'RUNBOOK_API_URL is not a URL');
  }
  if (base.username !== '' || base.password !== '') {
    throw new ToolRefusal('not_ready', 'RUNBOOK_API_URL must not hold credentials: the token is RUNBOOK_API_TOKEN');
  }
  return base;
}

export interface HttpJobServiceOptions {
  http: Http;
  /** Base URL of the runbook API, from runnerBase. */
  base: URL;
  /** Bearer token. Never logged, never put into a refusal. */
  token: string;
}

/**
 * The generic runbook REST API this plugin speaks:
 *   GET  /api/jobs                       -> { jobs: [{ id, name, description, tags, dangerous }] }
 *   POST /api/jobs/{id}/executions       <- { parameters, meta: { approval_id, call_id, requested_by, reason } } -> execution
 *   GET  /api/executions/{id}            -> { id, job_id, state, started_at, finished_at, approval_id, call_id, requested_by }
 */
export function createHttpJobService(options: HttpJobServiceOptions): JobService {
  const { http, base, token } = options;
  const host = base.host;
  const root = `${base.origin}${base.pathname.replace(/\/+$/, '')}/api`;

  async function request(method: 'GET' | 'POST', path: string, what: string, body?: unknown) {
    const res = await http.request(`${root}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      ...(body === undefined ? {} : { json: body }),
      timeoutMs: TIMEOUT_MS,
      maxResponseBytes: MAX_RESPONSE_BYTES,
    });
    if (res.status === 401 || res.status === 403) {
      throw new ToolRefusal(
        'upstream_status',
        `runner at ${host} refused ${what} (HTTP ${res.status}): check RUNBOOK_API_TOKEN and its permissions`,
      );
    }
    if (res.status === 404) {
      throw new ToolRefusal('not_found', `runner at ${host} does not know ${what}`);
    }
    if (!res.ok) {
      throw new ToolRefusal('upstream_status', `runner at ${host} answered HTTP ${res.status} to ${what}`);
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
        `runner at ${host} returned something other than a JSON object to ${what}`,
      );
    }
    return parsed;
  }

  function execution(body: Record<string, unknown>, what: string): Execution {
    const parsed = toExecution(body);
    if (parsed === undefined) {
      throw new ToolRefusal('upstream_status', `runner at ${host} answered ${what} without an execution id and job id`);
    }
    return parsed;
  }

  return {
    host,
    source: 'live',

    async listJobs() {
      const body = await request('GET', '/jobs', 'the job list');
      if (!Array.isArray(body['jobs'])) {
        throw new ToolRefusal('upstream_status', `runner at ${host} returned no jobs list`);
      }
      return (body['jobs'] as unknown[]).map(toJob).filter((job) => job !== undefined);
    },

    async run(jobId, parameters, meta) {
      const what = `a run of job ${jobId}`;
      const body = await request('POST', `/jobs/${encodeURIComponent(jobId)}/executions`, what, {
        parameters,
        meta,
      });
      return execution(body, what);
    },

    async execution(id) {
      const what = `execution ${id}`;
      return execution(await request('GET', `/executions/${encodeURIComponent(id)}`, what), what);
    },
  };
}
