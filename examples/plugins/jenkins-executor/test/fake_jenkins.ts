// A small in-memory Jenkins at the default JENKINS_URL, answering ctx.http through the SDK test kit's HTTP mocks.
// Written from the Jenkins remote access API docs: queue, builds, crumb issuer, artifacts, stop, cancelItem and the
// Pipeline REST API (wfapi) of input steps. Every route checks the basic auth header; every POST checks the crumb.
import { startTestPlugin, type HttpMock, type MockResponse, type TestPlugin } from '@f200/alex-plugin/testing';

import { jenkinsExecutor } from '../src/plugin.ts';

export const HOST = 'jenkins.example.com';
export const USER = 'alex-bot';
export const TOKEN = 'jenkins-test-token-91fe';
export const JOB = 'infra/terraform-apply';
export const CRUMB_FIELD = 'Jenkins-Crumb';
export const BASIC = `Basic ${Buffer.from(`${USER}:${TOKEN}`).toString('base64')}`;

export interface FakeInput {
  id: string;
  message: string;
  proceedText: string;
  /** Parameter definitions of the input; non-empty means proceedEmpty cannot answer it. */
  inputs?: unknown[];
}

export interface Script {
  /** Looks at the queue item that still find it queued. */
  queuedPolls: number;
  /** Looks at the build that still find it running. */
  runningPolls: number;
  result: string | null;
  log: string;
  why?: string;
  /** Relative path to content. */
  artifacts?: Record<string, string>;
  /** Input steps the build waits on; while one waits the build keeps running. */
  inputs?: FakeInput[];
  /** A freestyle job: no Pipeline REST API. */
  freestyle?: boolean;
  /** Looks at a stopped build that still find it running. */
  stopPolls?: number;
}

export interface FakeBuild {
  script: Script;
  polls: number;
  parameters: Record<string, string>;
  causes: string[];
  queueId?: number;
  inputs: FakeInput[];
  /** Looks left before a stop takes effect; undefined when nobody stopped the build. */
  stopping?: number;
  /** Set when the build ended through stop or an input abort. */
  aborted: boolean;
}

export interface QueueItem {
  job: string;
  polls: number;
  build?: number;
  parameters: Record<string, string>;
  cancelled: boolean;
}

export interface FakeJenkins {
  scripts: Map<string, Script>;
  queue: Map<number, QueueItem>;
  /** Keyed `<full name>#<number>`. */
  builds: Map<string, FakeBuild>;
  triggered: { job: string; form: URLSearchParams }[];
  /** Every POST with the crumb header it carried, and the status it got. */
  posts: { path: string; crumb: string | null; status: number }[];
  answered: { job: string; build: number; input: string; action: string }[];
  csrf: {
    enabled: boolean;
    /** The crumb Jenkins accepts. */
    valid: string;
    /** Crumbs handed out first, in order, before `valid`: a stale one makes the next POST fail with 403. */
    issue: string[];
    fetches: number;
  };
  failWith?: number;
  /** Every POST is answered with a redirect to the login page, as a single sign-on in front of Jenkins does. */
  loginRedirect?: boolean;
  nextQueue: number;
  nextBuild: number;
}

export function fakeJenkins(scripts: Record<string, Script>): FakeJenkins {
  return {
    scripts: new Map(Object.entries(scripts)),
    queue: new Map(),
    builds: new Map(),
    triggered: [],
    posts: [],
    answered: [],
    csrf: { enabled: true, valid: 'crumb-1', issue: [], fetches: 0 },
    nextQueue: 300,
    nextBuild: 7,
  };
}

export interface Served {
  kit: TestPlugin;
  jenkins: FakeJenkins;
  logLines: string[];
}

/** The plugin on the SDK test kit, its ctx.http answered by a fake Jenkins with these jobs. */
export async function serve(scripts: Record<string, Script>, env: Record<string, string> = {}): Promise<Served> {
  const logLines: string[] = [];
  const jenkins = fakeJenkins(scripts);
  const kit = await startTestPlugin(jenkinsExecutor({ pollIntervalMs: 5 }), {
    env: { JENKINS_USER: USER, JENKINS_API_TOKEN: TOKEN, ...env },
    http: jenkinsMocks(jenkins),
    logSink: (line) => logLines.push(line),
  });
  return { kit, jenkins, logLines };
}

/** `METHOD /path` of every request the plugin made, in order. */
export function requestLines(kit: TestPlugin): string[] {
  return kit.requests.map((request) => `${request.method} ${new URL(request.url).pathname}`);
}

/** `infra/net/feature%2Fx` becomes `https://jenkins.example.com/job/infra/job/net/job/feature%252Fx/`. */
export function jobUrl(job: string): string {
  return `https://${HOST}/${job
    .split('/')
    .map((name) => `job/${encodeURIComponent(name)}/`)
    .join('')}`;
}

/** `/job/infra/job/terraform-apply/...` becomes `infra/terraform-apply` and the rest of the path. */
export function splitJob(pathname: string): { job: string; rest: string[] } {
  const parts = pathname.split('/').filter((part) => part !== '');
  const names: string[] = [];
  while (parts[0] === 'job' && parts[1] !== undefined) {
    names.push(decodeURIComponent(parts[1]));
    parts.splice(0, 2);
  }
  return { job: names.join('/'), rest: parts };
}

/** Puts a build of `job` straight into Jenkins, as if it had run earlier. */
export function seedBuild(
  jenkins: FakeJenkins,
  job: string,
  number: number,
  script: Script,
  extra: { parameters?: Record<string, string>; causes?: string[]; queueId?: number } = {},
): FakeBuild {
  if (!jenkins.scripts.has(job)) {
    jenkins.scripts.set(job, script);
  }
  const build: FakeBuild = {
    script,
    polls: 0,
    parameters: extra.parameters ?? {},
    causes: extra.causes ?? ['Started by user ana'],
    ...(extra.queueId === undefined ? {} : { queueId: extra.queueId }),
    inputs: [...(script.inputs ?? [])],
    aborted: false,
  };
  jenkins.builds.set(`${job}#${number}`, build);
  return build;
}

const toParameters = (parameters: Record<string, string>) => [
  {
    _class: 'hudson.model.ParametersAction',
    parameters: Object.entries(parameters).map(([name, value]) => ({ name, value })),
  },
];

/** Where a build is, without counting a look. */
function view(build: FakeBuild): { building: boolean; result: string | null } {
  if (build.aborted || (build.stopping !== undefined && build.stopping <= 0)) {
    return { building: false, result: 'ABORTED' };
  }
  if (build.stopping !== undefined || build.inputs.length > 0) {
    return { building: true, result: null };
  }
  const running = build.polls < build.script.runningPolls;
  return { building: running, result: running ? null : build.script.result };
}

/** A look at a build: it moves on by one poll. */
function look(build: FakeBuild): { building: boolean; result: string | null } {
  const seen = view(build);
  if (build.stopping !== undefined && build.stopping > 0) {
    build.stopping -= 1;
  } else if (seen.building && build.inputs.length === 0) {
    build.polls += 1;
  }
  return seen;
}

function buildBody(job: string, number: number, build: FakeBuild, seen: { building: boolean; result: string | null }) {
  return {
    _class: 'org.jenkinsci.plugins.workflow.job.WorkflowRun',
    number,
    url: `${jobUrl(job)}${number}/`,
    building: seen.building,
    result: seen.result,
    duration: seen.building ? 0 : 61_000,
    timestamp: Date.parse('2026-12-01T10:00:00.000Z'),
    ...(build.queueId === undefined ? {} : { queueId: build.queueId }),
    artifacts: Object.keys(build.script.artifacts ?? {}).map((path) => ({
      fileName: path.split('/').at(-1),
      relativePath: path,
    })),
    actions: [
      ...toParameters(build.parameters),
      { _class: 'hudson.model.CauseAction', causes: build.causes.map((shortDescription) => ({ shortDescription })) },
      {},
    ],
  };
}

export function jenkinsMocks(jenkins: FakeJenkins): HttpMock[] {
  const guard = (request: Request): MockResponse | undefined =>
    request.headers.get('authorization') !== BASIC
      ? { status: 401, body: 'Unauthorized' }
      : jenkins.failWith !== undefined
        ? { status: jenkins.failWith, body: `oops, token ${TOKEN}` }
        : undefined;
  const notFound = { status: 404, body: 'Not Found' };
  /** A POST: auth, then the crumb, recorded with the status it got. */
  const posted = async (request: Request, handle: () => MockResponse | Promise<MockResponse>) => {
    const crumb = request.headers.get(CRUMB_FIELD);
    const answer =
      guard(request) ??
      (jenkins.loginRedirect === true
        ? { status: 302, headers: { location: `https://${HOST}/login?from=%2F` }, body: '' }
        : jenkins.csrf.enabled && crumb !== jenkins.csrf.valid
          ? { status: 403, body: 'No valid crumb was included in the request' }
          : await handle());
    jenkins.posts.push({ path: new URL(request.url).pathname, crumb, status: answer.status ?? 200 });
    return answer;
  };
  const buildOf = (pathname: string) => {
    const { job, rest } = splitJob(pathname);
    const number = Number(rest[0]);
    return { job, number, rest, build: jenkins.builds.get(`${job}#${number}`) };
  };

  return [
    {
      method: 'GET',
      host: HOST,
      path: '/crumbIssuer/api/json',
      respond: (request) => {
        jenkins.csrf.fetches += 1;
        return (
          guard(request) ??
          (jenkins.csrf.enabled
            ? {
                body: {
                  _class: 'hudson.security.csrf.DefaultCrumbIssuer',
                  crumbRequestField: CRUMB_FIELD,
                  crumb: jenkins.csrf.issue.shift() ?? jenkins.csrf.valid,
                },
              }
            : notFound)
        );
      },
    },
    {
      method: 'POST',
      host: HOST,
      path: /\/buildWithParameters$/,
      respond: (request) =>
        posted(request, async () => {
          const { job } = splitJob(new URL(request.url).pathname);
          if (!jenkins.scripts.has(job)) {
            return notFound;
          }
          const form = new URLSearchParams(await request.text());
          jenkins.triggered.push({ job, form });
          const id = jenkins.nextQueue++;
          const parameters = Object.fromEntries([...form].filter(([name]) => name !== 'cause'));
          jenkins.queue.set(id, { job, polls: 0, parameters, cancelled: false });
          return { status: 201, headers: { location: `https://${HOST}/queue/item/${id}/` } };
        }),
    },
    {
      method: 'GET',
      host: HOST,
      path: '/queue/api/json',
      respond: (request) =>
        guard(request) ?? {
          body: {
            items: [...jenkins.queue.entries()]
              .filter(([, item]) => item.build === undefined && !item.cancelled)
              .map(([id, item]) => ({
                id,
                task: { url: jobUrl(item.job) },
                why: jenkins.scripts.get(item.job)?.why ?? 'Waiting for next available executor',
                actions: toParameters(item.parameters),
              })),
          },
        },
    },
    {
      method: 'GET',
      host: HOST,
      path: /^\/queue\/item\/\d+\/api\/json$/,
      respond: (request) => {
        const refused = guard(request);
        if (refused !== undefined) {
          return refused;
        }
        const id = Number(new URL(request.url).pathname.split('/')[3]);
        const item = jenkins.queue.get(id);
        if (item === undefined) {
          return notFound;
        }
        const script = jenkins.scripts.get(item.job) as Script;
        const task = { url: jobUrl(item.job) };
        if (item.cancelled) {
          return { body: { id, task, cancelled: true } };
        }
        if (item.polls < script.queuedPolls) {
          item.polls += 1;
          return { body: { id, task, why: script.why ?? 'Waiting for next available executor' } };
        }
        if (item.build === undefined) {
          item.build = jenkins.nextBuild++;
          seedBuild(jenkins, item.job, item.build, script, {
            parameters: item.parameters,
            causes: [`Started by user ${USER}`],
            queueId: id,
          });
        }
        return { body: { id, task, executable: { number: item.build } } };
      },
    },
    {
      method: 'POST',
      host: HOST,
      path: '/queue/cancelItem',
      respond: (request) =>
        posted(request, () => {
          const item = jenkins.queue.get(Number(new URL(request.url).searchParams.get('id')));
          if (item === undefined || item.build !== undefined) {
            return notFound;
          }
          item.cancelled = true;
          // Newer Jenkins answers 204; the test kit cannot send a body-less response, so answer as older ones do.
          return { status: 302, headers: { location: `https://${HOST}/queue/` }, body: '' };
        }),
    },
    {
      method: 'GET',
      host: HOST,
      path: /^\/job\/.+\/\d+\/api\/json$/,
      respond: (request) => {
        const { job, number, build } = buildOf(new URL(request.url).pathname);
        return (
          guard(request) ?? (build === undefined ? notFound : { body: buildBody(job, number, build, look(build)) })
        );
      },
    },
    {
      method: 'GET',
      host: HOST,
      path: /^\/job\/.+\/api\/json$/,
      respond: (request) => {
        const { job } = splitJob(new URL(request.url).pathname);
        if (!jenkins.scripts.has(job)) {
          return guard(request) ?? notFound;
        }
        const builds = [...jenkins.builds.entries()]
          .filter(([key]) => key.startsWith(`${job}#`))
          .map(([key, build]) => {
            const number = Number(key.slice(job.length + 1));
            return buildBody(job, number, build, view(build));
          })
          .sort((a, b) => b.number - a.number);
        return guard(request) ?? { body: { _class: 'WorkflowJob', builds } };
      },
    },
    {
      method: 'GET',
      host: HOST,
      path: /^\/job\/.+\/\d+\/consoleText$/,
      respond: (request) => {
        const { build } = buildOf(new URL(request.url).pathname);
        return (
          guard(request) ??
          (build === undefined ? notFound : { headers: { 'content-type': 'text/plain' }, body: build.script.log })
        );
      },
    },
    {
      method: 'GET',
      host: HOST,
      path: /^\/job\/.+\/\d+\/artifact\/.+$/,
      respond: (request) => {
        const { build, rest } = buildOf(new URL(request.url).pathname);
        const path = rest.slice(2).map(decodeURIComponent).join('/');
        const content = build?.script.artifacts?.[path];
        return (
          guard(request) ??
          (content === undefined
            ? notFound
            : { headers: { 'content-type': 'application/octet-stream' }, body: content })
        );
      },
    },
    {
      method: 'GET',
      host: HOST,
      path: /^\/job\/.+\/\d+\/wfapi\/pendingInputActions$/,
      respond: (request) => {
        const { build } = buildOf(new URL(request.url).pathname);
        if (build === undefined || build.script.freestyle === true) {
          return guard(request) ?? notFound;
        }
        const waiting = view(build).building ? build.inputs : [];
        return (
          guard(request) ?? {
            body: waiting.map((input) => ({
              id: input.id,
              proceedText: input.proceedText,
              message: input.message,
              inputs: input.inputs ?? [],
              proceedUrl: `/job/x/${input.id}/proceedEmpty`,
              abortUrl: `/job/x/${input.id}/abort`,
            })),
          }
        );
      },
    },
    {
      method: 'POST',
      host: HOST,
      path: /^\/job\/.+\/\d+\/input\/[^/]+\/(proceedEmpty|abort)$/,
      respond: (request) =>
        posted(request, () => {
          const { job, number, build, rest } = buildOf(new URL(request.url).pathname);
          const id = decodeURIComponent(rest[2] ?? '');
          const action = rest[3] ?? '';
          if (build === undefined || !build.inputs.some((input) => input.id === id)) {
            return notFound;
          }
          jenkins.answered.push({ job, build: number, input: id, action });
          build.inputs = build.inputs.filter((input) => input.id !== id);
          if (action === 'abort') {
            build.aborted = true;
            build.inputs = [];
          }
          return { status: 302, headers: { location: `${jobUrl(job)}${number}/` }, body: '' };
        }),
    },
    {
      method: 'POST',
      host: HOST,
      path: /^\/job\/.+\/\d+\/stop$/,
      respond: (request) =>
        posted(request, () => {
          const { job, number, build } = buildOf(new URL(request.url).pathname);
          if (build === undefined) {
            return notFound;
          }
          if (view(build).building && build.stopping === undefined) {
            build.stopping = build.script.stopPolls ?? 0;
          }
          return { status: 302, headers: { location: `${jobUrl(job)}${number}/` }, body: '' };
        }),
    },
  ];
}
