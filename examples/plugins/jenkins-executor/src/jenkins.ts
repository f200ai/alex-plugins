// A small client of the Jenkins remote access API: the calls this plugin needs, over ctx.http.
import { ToolRefusal, type Http, type HttpResponse } from '@f200/alex-plugin';

import type { Artifact, ArtifactRead } from './plan.ts';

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

/** An `input` step of a Pipeline build that waits for an answer. */
export interface PendingInput {
  id: string;
  message: string;
  proceed_text: string;
  /** True when the input asks for parameters: proceedEmpty cannot answer it. */
  has_parameters: boolean;
}

export interface PendingInputs {
  /**
   * False when Jenkins has no Pipeline REST API (wfapi) for the build: a freestyle job, or the plugin is not
   * installed. `inputs` is then empty because it could not be read, not because nothing waits.
   */
  known: boolean;
  /** Sorted by id. */
  inputs: PendingInput[];
}

export interface BuildDetails extends BuildStatus {
  build_number: number;
  /** The parameters the build carries, as strings. */
  parameters: Record<string, string>;
  /** `causes[].shortDescription`, sorted, without duplicates. */
  causes: string[];
  /** Sorted by relative path. */
  artifacts: Artifact[];
}

/** A queue item or build that carries a given parameter value. */
export interface Found {
  queueId?: number;
  buildNumber?: number;
  parameters: Record<string, string>;
}

export const INPUT_ACTIONS = ['proceed', 'abort'] as const;
export type InputAction = (typeof INPUT_ACTIONS)[number];

export interface Jenkins {
  /** Host of the Jenkins this client talks to, with the port when it is not the default. */
  readonly host: string;
  /** Queues a parameterised build and returns the id of the queue item. `cause` is honoured by Jenkins only for remote-token triggers. */
  trigger(job: string, parameters: Record<string, string>, cause?: string): Promise<number>;
  status(job: string, ref: BuildRef): Promise<BuildStatus>;
  logTail(job: string, buildNumber: number, maxLines: number): Promise<LogTail>;
  /** The build with its parameters, causes and artifacts. */
  details(job: string, buildNumber: number): Promise<BuildDetails>;
  /** The oldest queued item, else the oldest of the last 50 builds, of `job` whose parameter `name` is `value`. */
  findByParameter(job: string, name: string, value: string): Promise<Found | undefined>;
  pendingInputs(job: string, buildNumber: number): Promise<PendingInputs>;
  answerInput(job: string, buildNumber: number, inputId: string, action: InputAction): Promise<void>;
  /** Asks a running build to stop. Whether it stopped is read afterwards. */
  stop(job: string, buildNumber: number): Promise<void>;
  /** Asks Jenkins to cancel a queue item. Whether it is cancelled is read afterwards. */
  cancelQueued(queueId: number): Promise<void>;
  artifact(job: string, buildNumber: number, relativePath: string, maxBytes: number): Promise<ArtifactRead>;
}

/** The most log text one call returns. */
export const MAX_LOG_BYTES = 256 * 1024;
/** The largest console log the plugin reads at all; a larger one is refused as response_too_large. */
export const MAX_LOG_READ_BYTES = 64 * 1024 * 1024;
/** How many of the newest builds the idempotency check looks at. */
export const RECENT_BUILDS = 50;

/**
 * A branch of a multibranch project is one job segment, its name encoded the way Jenkins does:
 * `feature/x` becomes `feature%2Fx` (and `feature%252Fx` once it is put into a URL path).
 */
export function branchSegment(branch: string): string {
  return branch.replace(/%/g, '%25').replace(/\//g, '%2F');
}

/** The Jenkins full name of a job, or of the branch job of a multibranch project. */
export function jobFullName(job: string, branch?: string): string {
  if (branch === undefined) {
    return job;
  }
  if (branch === '' || branch === '.' || branch === '..') {
    throw new ToolRefusal('invalid_request', `branch ${JSON.stringify(branch)} is not a branch name`);
  }
  return `${job}/${branchSegment(branch)}`;
}

/** Code-unit order: the same on every machine, unlike localeCompare. */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function list(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry: unknown): Record<string, unknown>[] => {
    const found = record(entry);
    return found === undefined ? [] : [found];
  });
}

/** The `parameters[]` of every action, as name to string value. A parameter without a value is left out. */
export function parametersOf(item: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const action of list(item['actions'])) {
    for (const parameter of list(action['parameters'])) {
      const name = parameter['name'];
      const value = parameter['value'];
      if (typeof name === 'string' && ['string', 'number', 'boolean'].includes(typeof value)) {
        out[name] = String(value);
      }
    }
  }
  return out;
}

export function causesOf(item: Record<string, unknown>): string[] {
  const causes = list(item['actions']).flatMap((action) =>
    list(action['causes']).flatMap((cause) =>
      typeof cause['shortDescription'] === 'string' ? [cause['shortDescription']] : [],
    ),
  );
  return [...new Set(causes)].sort();
}

export function artifactsOf(item: Record<string, unknown>): Artifact[] {
  return list(item['artifacts'])
    .flatMap((artifact) =>
      typeof artifact['fileName'] === 'string' && typeof artifact['relativePath'] === 'string'
        ? [{ file_name: artifact['fileName'], relative_path: artifact['relativePath'] }]
        : [],
    )
    .sort((a, b) => compareText(a.relative_path, b.relative_path));
}

/** The pending inputs of `wfapi/pendingInputActions`, sorted by id. */
export function pendingInputsOf(body: unknown): PendingInput[] {
  return list(body)
    .flatMap((input) =>
      typeof input['id'] === 'string'
        ? [
            {
              id: input['id'],
              message: typeof input['message'] === 'string' ? input['message'] : '',
              proceed_text: typeof input['proceedText'] === 'string' ? input['proceedText'] : '',
              has_parameters: Array.isArray(input['inputs']) && input['inputs'].length > 0,
            },
          ]
        : [],
    )
    .sort((a, b) => compareText(a.id, b.id));
}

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

  /** The CSRF crumb of this client: undefined until asked, null when Jenkins has CSRF protection off. */
  let crumb: { field: string; value: string } | null | undefined;

  async function send(
    method: 'GET' | 'POST',
    path: string,
    extra: { form?: URLSearchParams; maxResponseBytes?: number } = {},
  ): Promise<HttpResponse> {
    return options.http.request(`${root}${path}`, {
      method,
      headers: {
        authorization,
        accept: 'application/json, text/plain',
        ...(extra.form === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded' }),
        ...(method === 'POST' && crumb ? { [crumb.field]: crumb.value } : {}),
      },
      ...(extra.form === undefined ? {} : { body: extra.form.toString() }),
      ...(extra.maxResponseBytes === undefined ? {} : { maxResponseBytes: extra.maxResponseBytes }),
      timeoutMs: 15_000,
    });
  }

  const denied = (method: string, path: string, status: number) =>
    upstream(
      `Jenkins at ${host} refused ${method} ${path} (HTTP ${status}): check JENKINS_USER, JENKINS_API_TOKEN and the user's permission on the job`,
    );
  const redirected = (method: string, path: string, status: number) =>
    upstream(`Jenkins at ${host} redirected ${method} ${path} (HTTP ${status}): check JENKINS_URL and the credentials`);

  async function request(
    method: 'GET' | 'POST',
    path: string,
    extra: { form?: URLSearchParams; maxResponseBytes?: number } = {},
  ): Promise<HttpResponse> {
    // ctx.http does not follow redirects: a redirect is how Jenkins answers an unauthenticated browser.
    const res = await send(method, path, extra);
    if (res.status === 401 || res.status === 403) {
      throw denied(method, path, res.status);
    }
    if (res.status >= 300 && res.status < 400) {
      throw redirected(method, path, res.status);
    }
    return res;
  }

  async function fetchCrumb(): Promise<void> {
    const res = await request('GET', '/crumbIssuer/api/json');
    if (res.status === 404) {
      crumb = null;
      return;
    }
    let body: Record<string, unknown> | undefined;
    try {
      body = record(res.json());
    } catch {
      body = undefined;
    }
    const field = body?.['crumbRequestField'];
    const value = body?.['crumb'];
    if (!res.ok || typeof field !== 'string' || typeof value !== 'string' || field === '') {
      throw upstream(`Jenkins at ${host} answered HTTP ${res.status} without a crumb for GET /crumbIssuer/api/json`);
    }
    crumb = { field, value };
  }

  /**
   * A POST with the CSRF crumb. A 403 can be a crumb gone stale: the crumb is fetched again and the POST sent
   * once more. Jenkins answers several actions (stop, input) with a redirect, which `actions` accepts.
   */
  async function post(path: string, form?: URLSearchParams, kind: 'create' | 'action' = 'create') {
    if (crumb === undefined) {
      await fetchCrumb();
    }
    const extra = form === undefined ? {} : { form };
    let res = await send('POST', path, extra);
    if (res.status === 403) {
      await fetchCrumb();
      res = await send('POST', path, extra);
    }
    if (res.status === 401 || res.status === 403) {
      throw denied('POST', path, res.status);
    }
    const isRedirect = res.status >= 300 && res.status < 400;
    if (isRedirect && (kind === 'create' || toLogin(res.headers.get('location')))) {
      throw redirected('POST', path, res.status);
    }
    return res;
  }

  /**
   * A redirect to a login page (Jenkins' own, or a single sign-on in front of it) means the POST did nothing.
   * A redirect without a location says nothing about where it goes, so it counts as one too.
   */
  function toLogin(location: string | null): boolean {
    if (location === null || location === '') {
      return true;
    }
    let target: URL;
    try {
      target = new URL(location, base);
    } catch {
      return true;
    }
    return (
      target.origin !== base.origin ||
      /(^|\/)(login|securityRealm|j_spring_security|oauth|sso|saml)/i.test(target.pathname)
    );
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

  const noBuild = (job: string, buildNumber: number) =>
    new ToolRefusal('not_found', `Jenkins at ${host} has no build ${buildNumber} of job ${job}`);

  async function buildJson(job: string, buildNumber: number, tree: string): Promise<Record<string, unknown>> {
    return getJson(
      `${jobPath(job)}/${buildNumber}/api/json?tree=${tree}`,
      `build ${buildNumber} of job ${job}`,
      noBuild(job, buildNumber).message,
    );
  }

  async function buildStatus(job: string, buildNumber: number): Promise<BuildStatus> {
    return statusOf(await buildJson(job, buildNumber, 'number,url,building,result,duration,timestamp'), buildNumber);
  }

  /** A POST that acts on something that exists (a build, an input): 404 says it does not. */
  async function act(path: string, missing: string): Promise<void> {
    const res = await post(path, undefined, 'action');
    if (res.status === 404) {
      throw new ToolRefusal('not_found', missing);
    }
    if (res.status >= 400) {
      throw upstream(`Jenkins at ${host} answered HTTP ${res.status} for POST ${path}`);
    }
  }

  return {
    host,

    async trigger(job, parameters, cause) {
      const path = `${jobPath(job)}/buildWithParameters`;
      const form = new URLSearchParams(parameters);
      if (cause !== undefined) {
        form.set('cause', cause);
      }
      const res = await post(path, form);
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
      const buildNumber = positiveInt(record(item['executable'])?.['number']);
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
        throw noBuild(job, buildNumber);
      }
      if (!res.ok) {
        throw upstream(
          `Jenkins at ${host} answered HTTP ${res.status} for the log of build ${buildNumber} of job ${job}`,
        );
      }
      return tailOf(res.text, maxLines);
    },

    async details(job, buildNumber) {
      const build = await buildJson(
        job,
        buildNumber,
        'number,url,building,result,duration,timestamp,queueId,artifacts[fileName,relativePath],' +
          'actions[parameters[name,value],causes[shortDescription]]',
      );
      const queueId = positiveInt(build['queueId']);
      return {
        ...statusOf(build, buildNumber),
        build_number: buildNumber,
        ...(queueId === undefined ? {} : { queue_id: queueId }),
        parameters: parametersOf(build),
        causes: causesOf(build),
        artifacts: artifactsOf(build),
      };
    },

    async findByParameter(job, name, value) {
      // The queue first, then the builds: an item that starts between the two reads is then seen as a build.
      const queue = await getJson(
        '/queue/api/json?tree=items[id,cancelled,task[url],actions[parameters[name,value]]]',
        'the queue',
        `Jenkins at ${host} has no queue API`,
      );
      const queued = list(queue['items'])
        .filter((item) => item['cancelled'] !== true && queueItemJob(item) === job)
        .flatMap((item) => {
          const id = positiveInt(item['id']);
          const parameters = parametersOf(item);
          return id !== undefined && parameters[name] === value ? [{ queueId: id, parameters }] : [];
        })
        .sort((a, b) => a.queueId - b.queueId);
      if (queued[0] !== undefined) {
        return queued[0];
      }
      const project = await getJson(
        `${jobPath(job)}/api/json?tree=builds[number,queueId,actions[parameters[name,value]]]{0,${RECENT_BUILDS}}`,
        `job ${job}`,
        `Jenkins at ${host} has no job ${job}`,
      );
      const builds = list(project['builds'])
        .flatMap((build) => {
          const number = positiveInt(build['number']);
          const queueId = positiveInt(build['queueId']);
          const parameters = parametersOf(build);
          return number !== undefined && parameters[name] === value
            ? [{ buildNumber: number, ...(queueId === undefined ? {} : { queueId }), parameters }]
            : [];
        })
        .sort((a, b) => a.buildNumber - b.buildNumber);
      return builds[0];
    },

    async pendingInputs(job, buildNumber) {
      const path = `${jobPath(job)}/${buildNumber}/wfapi/pendingInputActions`;
      const res = await request('GET', path);
      if (res.status === 404) {
        return { known: false, inputs: [] };
      }
      if (!res.ok) {
        throw upstream(`Jenkins at ${host} answered HTTP ${res.status} for GET ${path}`);
      }
      let body: unknown;
      try {
        body = res.json();
      } catch {
        throw upstream(`Jenkins at ${host} returned pending inputs that are not JSON`);
      }
      if (!Array.isArray(body)) {
        throw upstream(`Jenkins at ${host} returned pending inputs that are not a JSON array`);
      }
      return { known: true, inputs: pendingInputsOf(body) };
    },

    async answerInput(job, buildNumber, inputId, action) {
      const verb = action === 'proceed' ? 'proceedEmpty' : 'abort';
      await act(
        `${jobPath(job)}/${buildNumber}/input/${encodeURIComponent(inputId)}/${verb}`,
        `Jenkins at ${host} has no input ${inputId} waiting in build ${buildNumber} of job ${job}`,
      );
    },

    async stop(job, buildNumber) {
      await act(`${jobPath(job)}/${buildNumber}/stop`, noBuild(job, buildNumber).message);
    },

    async cancelQueued(queueId) {
      // Some Jenkins versions answer 404 to cancelItem although they cancel the item: the caller reads it back.
      const res = await post(`/queue/cancelItem?id=${queueId}`, undefined, 'action');
      if (res.status >= 400 && res.status !== 404) {
        throw upstream(`Jenkins at ${host} answered HTTP ${res.status} for POST /queue/cancelItem`);
      }
    },

    async artifact(job, buildNumber, relativePath, maxBytes) {
      const path = `${jobPath(job)}/${buildNumber}/artifact/${relativePath.split('/').map(encodeURIComponent).join('/')}`;
      let res: HttpResponse;
      try {
        res = await send('GET', path, { maxResponseBytes: maxBytes });
      } catch (error) {
        if (error instanceof ToolRefusal && error.reason === 'response_too_large') {
          return { kind: 'too_large' };
        }
        throw error;
      }
      if (res.status === 401 || res.status === 403) {
        throw denied('GET', path, res.status);
      }
      // An artifact manager that keeps artifacts outside Jenkins answers with a redirect to its store.
      if (res.status >= 300 && res.status < 400) {
        return { kind: 'redirected' };
      }
      if (res.status === 404) {
        return { kind: 'missing' };
      }
      if (!res.ok) {
        throw upstream(
          `Jenkins at ${host} answered HTTP ${res.status} for artifact ${relativePath} of build ${buildNumber}`,
        );
      }
      const declared = Number(res.headers.get('content-length') ?? Number.NaN);
      return { kind: 'ok', text: res.text, ...(Number.isInteger(declared) ? { declaredBytes: declared } : {}) };
    },
  };
}

function statusOf(build: Record<string, unknown>, buildNumber: number): BuildStatus {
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
