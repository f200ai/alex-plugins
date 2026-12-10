// A small client of the Jenkins remote access API: the four calls this plugin needs, over ctx.http.
import { ToolRefusal, type Http, type HttpResponse } from '@f200/alex-plugin';

export const BUILD_STATES = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'unstable',
  'aborted',
  'not_built',
  'cancelled',
  'unknown',
] as const;

/**
 * Where a build is. `queued` and `running` are not finished; `unknown` is a state Jenkins reported that
 * this plugin does not recognise, and it never counts as a success.
 */
export type BuildState = (typeof BUILD_STATES)[number];

const RESULT_STATES: Record<string, BuildState> = {
  SUCCESS: 'succeeded',
  FAILURE: 'failed',
  UNSTABLE: 'unstable',
  ABORTED: 'aborted',
  NOT_BUILT: 'not_built',
};

const FINISHED = new Set<BuildState>(['succeeded', 'failed', 'unstable', 'aborted', 'not_built', 'cancelled']);

export interface BuildStatus {
  state: BuildState;
  /** True when Jenkins will not change the state any more. */
  finished: boolean;
  /** True only when the build finished with SUCCESS. */
  ok: boolean;
  queue_id?: number;
  build_number?: number;
  build_url?: string;
  /** The raw Jenkins result, for example FAILURE. */
  result?: string;
  duration_ms?: number;
  started_at?: string;
  /** Why Jenkins holds the item in the queue. */
  queue_reason?: string;
}

/** A build is named by its number, or by the queue item that will become it. */
export interface BuildRef {
  buildNumber?: number;
  queueId?: number;
}

export interface LogTail {
  text: string;
  lines: number;
  /** True when the log is longer than what is returned. */
  truncated: boolean;
  total_bytes: number;
}

export interface JenkinsOptions {
  /** ctx.http: https only, and only the hosts under egress. */
  http: Http;
  /** Base URL of Jenkins, with its context path if it has one. */
  url: string;
  user: string;
  /** A Jenkins API token of `user`. Sent as HTTP basic auth; never logged, never put into an error. */
  token: string;
}

export interface Jenkins {
  /** Host of the Jenkins this client talks to, with the port when it is not the default. */
  readonly host: string;
  /** Queues a parameterised build and returns the id of the queue item. */
  trigger(job: string, parameters: Record<string, string>): Promise<number>;
  status(job: string, ref: BuildRef): Promise<BuildStatus>;
  logTail(job: string, buildNumber: number, maxLines: number): Promise<LogTail>;
}

/** The most log text one call returns. */
export const MAX_LOG_BYTES = 256 * 1024;
/** The largest console log the plugin reads at all; a larger one is refused as response_too_large. */
export const MAX_LOG_READ_BYTES = 64 * 1024 * 1024;

/** `infra/terraform-apply` becomes `/job/infra/job/terraform-apply`: folders are path segments in Jenkins. */
export function jobPath(job: string): string {
  const segments = job.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new ToolRefusal(
      'invalid_request',
      `job ${JSON.stringify(job)} is not a job name: use folder/job, without empty parts`,
    );
  }
  return segments.map((segment) => `/job/${encodeURIComponent(segment)}`).join('');
}

/**
 * The job a queue item belongs to, as folder/job, read from the `/job/<name>` segments of its task URL.
 * A Jenkins context path before the first segment is ignored. Undefined when the item names no job.
 */
export function queueItemJob(item: Record<string, unknown>): string | undefined {
  const task = item['task'];
  const url = typeof task === 'object' && task !== null ? (task as Record<string, unknown>)['url'] : undefined;
  if (typeof url !== 'string' || !URL.canParse(url)) {
    return undefined;
  }
  const parts = new URL(url).pathname.split('/').filter((part) => part !== '');
  const start = parts.indexOf('job');
  if (start === -1 || (parts.length - start) % 2 !== 0) {
    return undefined;
  }
  const names: string[] = [];
  for (let i = start; i < parts.length; i += 2) {
    const name = parts[i + 1];
    if (parts[i] !== 'job' || name === undefined) {
      return undefined;
    }
    names.push(name);
  }
  try {
    return names.map((name) => decodeURIComponent(name)).join('/');
  } catch {
    return undefined;
  }
}

export function stateOf(build: { building?: unknown; result?: unknown }): BuildState {
  if (build.building === true) {
    return 'running';
  }
  if (typeof build.result === 'string') {
    return RESULT_STATES[build.result] ?? 'unknown';
  }
  return 'unknown';
}

export function isFinished(state: BuildState): boolean {
  return FINISHED.has(state);
}

/** The last `maxLines` lines of a log text. A trailing line break does not count as a line. */
export function lastLines(text: string, maxLines: number): { text: string; lines: number; dropped: boolean } {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') {
    lines.pop();
  }
  const kept = lines.slice(-maxLines);
  return { text: kept.join('\n'), lines: kept.length, dropped: kept.length < lines.length };
}

/** The end of a whole log: at most MAX_LOG_BYTES, then at most `maxLines` lines. */
export function tailOf(log: string, maxLines: number): LogTail {
  const bytes = Buffer.from(log, 'utf8');
  const cut = bytes.byteLength > MAX_LOG_BYTES;
  let text = bytes.subarray(cut ? bytes.byteLength - MAX_LOG_BYTES : 0).toString('utf8');
  if (cut) {
    // The cut falls inside a line (and perhaps inside a character): drop that partial first line.
    text = text.slice(text.indexOf('\n') + 1);
  }
  const tail = lastLines(text, maxLines);
  return { text: tail.text, lines: tail.lines, truncated: tail.dropped || cut, total_bytes: bytes.byteLength };
}

/** The Jenkins base URL, checked: a URL without credentials. Https and egress are ctx.http's to enforce. */
export function jenkinsUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolRefusal('not_ready', 'JENKINS_URL is not a URL');
  }
  if (url.username !== '' || url.password !== '') {
    throw new ToolRefusal(
      'not_ready',
      'JENKINS_URL must not hold credentials: they come from JENKINS_USER and JENKINS_API_TOKEN',
    );
  }
  return url;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

export function createJenkins(options: JenkinsOptions): Jenkins {
  const base = jenkinsUrl(options.url);
  const host = base.host;
  // URL.pathname is never empty, so the context path is cut by hand: no trailing slash, '' for the root.
  const root = `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
  const authorization = `Basic ${Buffer.from(`${options.user}:${options.token}`, 'utf8').toString('base64')}`;
  const upstream = (message: string) => new ToolRefusal('upstream_status', message);

  async function request(
    method: 'GET' | 'POST',
    path: string,
    extra: { form?: URLSearchParams; maxResponseBytes?: number } = {},
  ): Promise<HttpResponse> {
    // ctx.http does not follow redirects: a redirect is how Jenkins answers an unauthenticated browser.
    const res = await options.http.request(`${root}${path}`, {
      method,
      headers: {
        authorization,
        accept: 'application/json, text/plain',
        ...(extra.form === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded' }),
      },
      ...(extra.form === undefined ? {} : { body: extra.form.toString() }),
      ...(extra.maxResponseBytes === undefined ? {} : { maxResponseBytes: extra.maxResponseBytes }),
      timeoutMs: 15_000,
    });
    if (res.status === 401 || res.status === 403) {
      throw upstream(
        `Jenkins at ${host} refused ${method} ${path} (HTTP ${res.status}): check JENKINS_USER, JENKINS_API_TOKEN and the user's permission on the job`,
      );
    }
    if (res.status >= 300 && res.status < 400) {
      throw upstream(
        `Jenkins at ${host} redirected ${method} ${path} (HTTP ${res.status}): check JENKINS_URL and the credentials`,
      );
    }
    return res;
  }

  async function getJson(path: string, what: string, missing: string): Promise<Record<string, unknown>> {
    const res = await request('GET', path);
    if (res.status === 404) {
      throw new ToolRefusal('not_found', missing);
    }
    if (!res.ok) {
      throw upstream(`Jenkins at ${host} answered HTTP ${res.status} for ${what}`);
    }
    let raw: unknown;
    try {
      raw = res.json();
    } catch {
      throw upstream(`Jenkins at ${host} returned ${what} that is not JSON`);
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw upstream(`Jenkins at ${host} returned ${what} that is not a JSON object`);
    }
    return raw as Record<string, unknown>;
  }

  async function buildStatus(job: string, buildNumber: number): Promise<BuildStatus> {
    const build = await getJson(
      `${jobPath(job)}/${buildNumber}/api/json?tree=number,url,building,result,duration,timestamp`,
      `build ${buildNumber} of job ${job}`,
      `Jenkins at ${host} has no build ${buildNumber} of job ${job}`,
    );
    const state = stateOf(build);
    const finished = isFinished(state);
    return {
      state,
      finished,
      ok: state === 'succeeded',
      build_number: buildNumber,
      ...(typeof build['url'] === 'string' ? { build_url: build['url'] } : {}),
      ...(typeof build['result'] === 'string' ? { result: build['result'] } : {}),
      ...(finished && typeof build['duration'] === 'number' ? { duration_ms: build['duration'] } : {}),
      ...(typeof build['timestamp'] === 'number' ? { started_at: new Date(build['timestamp']).toISOString() } : {}),
    };
  }

  return {
    host,

    async trigger(job, parameters) {
      const path = `${jobPath(job)}/buildWithParameters`;
      const res = await request('POST', path, { form: new URLSearchParams(parameters) });
      if (res.status === 404) {
        throw new ToolRefusal('not_found', `Jenkins at ${host} has no job ${job}`);
      }
      if (res.status !== 201) {
        throw upstream(
          `Jenkins at ${host} did not queue job ${job} (HTTP ${res.status}): the job must be parameterised and enabled`,
        );
      }
      const queueId = /\/queue\/item\/(\d+)\/?$/.exec(res.headers.get('location') ?? '')?.[1];
      if (queueId === undefined) {
        throw upstream(`Jenkins at ${host} queued job ${job} but named no queue item`);
      }
      return Number(queueId);
    },

    async status(job, ref) {
      if (ref.buildNumber !== undefined) {
        const status = await buildStatus(job, ref.buildNumber);
        return ref.queueId === undefined ? status : { ...status, queue_id: ref.queueId };
      }
      if (ref.queueId === undefined) {
        throw new ToolRefusal('invalid_request', 'give build_number or queue_id');
      }
      const item = await getJson(
        `/queue/item/${ref.queueId}/api/json`,
        `queue item ${ref.queueId}`,
        `Jenkins at ${host} no longer knows queue item ${ref.queueId} (it forgets an item about five minutes after the build starts): ask by build_number`,
      );
      // Queue ids are global to Jenkins: a wrong id would otherwise report another job's build as this one.
      const owner = queueItemJob(item);
      if (owner !== job) {
        throw new ToolRefusal(
          'invalid_request',
          owner === undefined
            ? `Jenkins at ${host} did not say which job queue item ${ref.queueId} belongs to: ask by build_number`
            : `queue item ${ref.queueId} at ${host} belongs to job ${owner}, not ${job}`,
        );
      }
      if (item['cancelled'] === true) {
        return { state: 'cancelled', finished: true, ok: false, queue_id: ref.queueId };
      }
      const executable = item['executable'];
      const buildNumber =
        typeof executable === 'object' && executable !== null
          ? positiveInt((executable as Record<string, unknown>)['number'])
          : undefined;
      if (buildNumber === undefined) {
        return {
          state: 'queued',
          finished: false,
          ok: false,
          queue_id: ref.queueId,
          ...(typeof item['why'] === 'string' ? { queue_reason: item['why'] } : {}),
        };
      }
      return { ...(await buildStatus(job, buildNumber)), queue_id: ref.queueId };
    },

    async logTail(job, buildNumber, maxLines) {
      const res = await request('GET', `${jobPath(job)}/${buildNumber}/consoleText`, {
        maxResponseBytes: MAX_LOG_READ_BYTES,
      });
      if (res.status === 404) {
        throw new ToolRefusal('not_found', `Jenkins at ${host} has no build ${buildNumber} of job ${job}`);
      }
      if (!res.ok) {
        throw upstream(
          `Jenkins at ${host} answered HTTP ${res.status} for the log of build ${buildNumber} of job ${job}`,
        );
      }
      return tailOf(res.text, maxLines);
    },
  };
}
