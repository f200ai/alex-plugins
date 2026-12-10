// End to end with the SDK's test kit: it plays Alex (a signed caller token per call) and answers ctx.http
// with a small in-memory Jenkins at the default JENKINS_URL, written from the Jenkins remote access API docs.
import { startTestPlugin, type HttpMock, type TestPlugin } from '@f200/alex-plugin/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { jenkinsExecutor } from '../src/plugin.ts';

const HOST = 'jenkins.example.com';
const USER = 'alex-bot';
const TOKEN = 'jenkins-test-token-91fe';
const JOB = 'infra/terraform-apply';

interface Script {
  /** Looks at the queue item that still find it queued. */
  queuedPolls: number;
  /** Looks at the build that still find it running. */
  runningPolls: number;
  result: string | null;
  log: string;
  why?: string;
}

interface MockJenkins {
  scripts: Map<string, Script>;
  queue: Map<number, { job: string; polls: number; build?: number }>;
  builds: Map<string, { script: Script; polls: number }>;
  triggered: { job: string; form: URLSearchParams }[];
  failWith?: number;
}

/** `/job/infra/job/terraform-apply/...` becomes `infra/terraform-apply` and the rest of the path. */
function splitJob(pathname: string): { job: string; rest: string[] } {
  const parts = pathname.split('/').filter((part) => part !== '');
  const names: string[] = [];
  while (parts[0] === 'job' && parts[1] !== undefined) {
    names.push(decodeURIComponent(parts[1]));
    parts.splice(0, 2);
  }
  return { job: names.join('/'), rest: parts };
}

function jenkinsMocks(jenkins: MockJenkins): HttpMock[] {
  const basic = `Basic ${Buffer.from(`${USER}:${TOKEN}`).toString('base64')}`;
  const guard = (request: Request) =>
    request.headers.get('authorization') !== basic
      ? { status: 401, body: 'Unauthorized' }
      : jenkins.failWith !== undefined
        ? { status: jenkins.failWith, body: `oops, token ${TOKEN}` }
        : undefined;
  let nextQueue = 300;
  let nextBuild = 7;
  const buildJson = (job: string, number: number) => {
    const build = jenkins.builds.get(`${job}#${number}`);
    if (build === undefined) {
      return { status: 404, body: 'Not Found' };
    }
    const running = build.polls < build.script.runningPolls;
    build.polls += 1;
    return {
      body: {
        number,
        url: `https://${HOST}/job/infra/job/terraform-apply/${number}/`,
        building: running,
        result: running ? null : build.script.result,
        duration: running ? 0 : 61_000,
        timestamp: Date.parse('2026-12-01T10:00:00.000Z'),
      },
    };
  };
  return [
    {
      method: 'POST',
      host: HOST,
      path: /\/buildWithParameters$/,
      respond: async (request) => {
        const refused = guard(request);
        if (refused !== undefined) {
          return refused;
        }
        const { job } = splitJob(new URL(request.url).pathname);
        if (!jenkins.scripts.has(job)) {
          return { status: 404, body: 'Not Found' };
        }
        jenkins.triggered.push({ job, form: new URLSearchParams(await request.text()) });
        const id = nextQueue++;
        jenkins.queue.set(id, { job, polls: 0 });
        return { status: 201, headers: { location: `https://${HOST}/queue/item/${id}/` } };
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
          return { status: 404, body: 'Not Found' };
        }
        const script = jenkins.scripts.get(item.job) as Script;
        const task = {
          url: `https://${HOST}/${item.job
            .split('/')
            .map((name) => `job/${name}/`)
            .join('')}`,
        };
        if (item.polls < script.queuedPolls) {
          item.polls += 1;
          return { body: { id, task, why: script.why ?? 'Waiting for next available executor' } };
        }
        if (item.build === undefined) {
          item.build = nextBuild++;
          jenkins.builds.set(`${item.job}#${item.build}`, { script, polls: 0 });
        }
        return { body: { id, task, executable: { number: item.build } } };
      },
    },
    {
      method: 'GET',
      host: HOST,
      path: /^\/job\/.+\/\d+\/api\/json$/,
      respond: (request) => {
        const { job, rest } = splitJob(new URL(request.url).pathname);
        return guard(request) ?? buildJson(job, Number(rest[0]));
      },
    },
    {
      method: 'GET',
      host: HOST,
      path: /^\/job\/.+\/\d+\/consoleText$/,
      respond: (request) => {
        const { job, rest } = splitJob(new URL(request.url).pathname);
        const build = jenkins.builds.get(`${job}#${rest[0]}`);
        return (
          guard(request) ??
          (build === undefined
            ? { status: 404, body: 'Not Found' }
            : { headers: { 'content-type': 'text/plain' }, body: build.script.log })
        );
      },
    },
  ];
}

const FAILED_LOG = [
  'Started by user alex-bot',
  '+ terraform apply -input=false plan.tfplan',
  'module.reports.aws_s3_bucket.exports: Modifying...',
  'Error: putting S3 Bucket Policy: AccessDenied',
  '  with module.reports.aws_s3_bucket_policy.exports,',
  '  on reports.tf line 12:',
  'Build step terraform apply marked build as failure',
  'Finished: FAILURE',
  '',
].join('\n');

describe('jenkins-executor against Jenkins', () => {
  let kit: TestPlugin;
  let jenkins: MockJenkins;
  let logLines: string[];

  async function serve(scripts: Record<string, Script>, env: Record<string, string> = {}): Promise<TestPlugin> {
    logLines = [];
    jenkins = { scripts: new Map(Object.entries(scripts)), queue: new Map(), builds: new Map(), triggered: [] };
    kit = await startTestPlugin(jenkinsExecutor({ pollIntervalMs: 5 }), {
      env: { JENKINS_USER: USER, JENKINS_API_TOKEN: TOKEN, ...env },
      http: jenkinsMocks(jenkins),
      logSink: (line) => logLines.push(line),
    });
    return kit;
  }

  afterEach(async () => {
    await kit.close();
  });

  const success: Script = { queuedPolls: 1, runningPolls: 2, result: 'SUCCESS', log: 'Finished: SUCCESS\n' };
  const failure: Script = { queuedPolls: 0, runningPolls: 0, result: 'FAILURE', log: FAILED_LOG };

  it('triggers an approved build with the audit parameters, then follows it to success', async () => {
    await serve({ [JOB]: success });
    const trigger = await kit.call(
      'jenkins_job_trigger',
      { job: JOB, parameters: { TF_WORKSPACE: 'prod-eu', PLAN_COMMIT: '9f3c2a1' }, wait_for_start_seconds: 5 },
      { approval: 'appr-12' },
    );

    expect(trigger.isError, trigger.text).toBe(false);
    expect(trigger.structured).toMatchObject({
      source: 'live',
      jenkins_host: HOST,
      job: JOB,
      queue_id: 300,
      build_number: 7,
      state: 'running',
      finished: false,
      ok: false,
      approval_id: 'appr-12',
      requested_by: 'test-user@example.com',
    });
    expect(jenkins.triggered).toHaveLength(1);
    expect(Object.fromEntries(jenkins.triggered[0]?.form ?? [])).toEqual({
      TF_WORKSPACE: 'prod-eu',
      PLAN_COMMIT: '9f3c2a1',
      ALEX_APPROVAL_ID: 'appr-12',
      ALEX_CALL_ID: trigger.structured?.['call_id'],
      ALEX_REQUESTED_BY: 'test-user@example.com',
    });

    const status = await kit.call('jenkins_build_status', { job: JOB, queue_id: 300, wait_seconds: 5 });

    expect(status.structured).toMatchObject({
      source: 'live',
      state: 'succeeded',
      finished: true,
      ok: true,
      build_number: 7,
      queue_id: 300,
      result: 'SUCCESS',
      duration_ms: 61_000,
      started_at: '2026-12-01T10:00:00.000Z',
    });
  });

  it('reports a failed build as not ok and returns the end of its log', async () => {
    await serve({ [JOB]: failure });
    const trigger = await kit.call('jenkins_job_trigger', { job: JOB }, { approval: true });
    expect(trigger.structured).toMatchObject({ state: 'failed', finished: true, ok: false, result: 'FAILURE' });

    const log = await kit.call('jenkins_build_log', { job: JOB, build_number: 7, tail_lines: 6 });

    expect(log.structured).toMatchObject({
      source: 'live',
      jenkins_host: HOST,
      build_number: 7,
      state: 'failed',
      ok: false,
      lines: 6,
      truncated: true,
      total_bytes: Buffer.byteLength(FAILED_LOG),
      log: FAILED_LOG.trimEnd().split('\n').slice(-6).join('\n'),
    });
  });

  it('says why a build is still queued when the wait runs out', async () => {
    await serve({ [JOB]: { ...success, queuedPolls: 1000, why: 'Waiting for next available executor on linux' } });
    const trigger = await kit.call('jenkins_job_trigger', { job: JOB, wait_for_start_seconds: 0 }, { approval: true });

    expect(trigger.structured).toMatchObject({
      state: 'queued',
      finished: false,
      ok: false,
      queue_id: 300,
      queue_reason: 'Waiting for next available executor on linux',
    });
    expect(trigger.structured?.['build_number']).toBeUndefined();
  });

  it('refuses a trigger without an approval and sends nothing to Jenkins', async () => {
    await serve({ [JOB]: success });
    const result = await kit.call('jenkins_job_trigger', { job: JOB });

    expect(result.refusal).toBe('approval_required');
    expect(kit.requests).toEqual([]);
  });

  it('refuses audit parameters set by the caller', async () => {
    await serve({ [JOB]: success });
    const result = await kit.call(
      'jenkins_job_trigger',
      { job: JOB, parameters: { ALEX_REQUESTED_BY: 'someone-else', ALEX_APPROVAL_ID: 'forged' } },
      { approval: true },
    );

    expect(result.refusal).toBe('invalid_request');
    expect(result.text).toContain('ALEX_APPROVAL_ID, ALEX_REQUESTED_BY are set by the plugin');
    expect(kit.requests).toEqual([]);
  });

  it('refuses a job Jenkins does not have, and a build it does not have', async () => {
    await serve({ [JOB]: success });
    const trigger = await kit.call('jenkins_job_trigger', { job: 'infra/missing' }, { approval: true });
    const status = await kit.call('jenkins_build_status', { job: JOB, build_number: 99 });

    expect(trigger.refusal).toBe('not_found');
    expect(trigger.text).toContain(`Jenkins at ${HOST} has no job infra/missing`);
    expect(status.refusal).toBe('not_found');
  });

  it('refuses a status call that names no build, and a malformed job name', async () => {
    await serve({ [JOB]: success });

    expect((await kit.call('jenkins_build_status', { job: JOB })).refusal).toBe('invalid_request');
    expect((await kit.call('jenkins_build_status', { job: 'infra/../x', build_number: 1 })).refusal).toBe(
      'invalid_request',
    );
    expect(kit.requests).toEqual([]);
  });

  it('refuses a queue item that belongs to another job, and says when an item is gone', async () => {
    await serve({ [JOB]: success, 'infra/plan': success });
    await kit.call('jenkins_job_trigger', { job: 'infra/plan', wait_for_start_seconds: 0 }, { approval: true });

    const other = await kit.call('jenkins_build_status', { job: JOB, queue_id: 300 });
    const gone = await kit.call('jenkins_build_status', { job: JOB, queue_id: 7 });

    expect(other.refusal).toBe('invalid_request');
    expect(other.text).toContain(`queue item 300 at ${HOST} belongs to job infra/plan, not ${JOB}`);
    expect(gone.refusal).toBe('not_found');
    expect(gone.text).toContain('no longer knows queue item 7');
  });

  it('refuses with upstream_status on wrong credentials, naming the settings and not the token', async () => {
    await serve({ [JOB]: success }, { JENKINS_API_TOKEN: 'wrong-token-0000' });
    const result = await kit.call('jenkins_build_status', { job: JOB, build_number: 1 });

    expect(result.refusal).toBe('upstream_status');
    expect(result.text).toContain('JENKINS_USER, JENKINS_API_TOKEN');
    expect(result.text).not.toContain('wrong-token-0000');
  });

  it('refuses with upstream_status when Jenkins fails, and keeps the token out of results and logs', async () => {
    await serve({ [JOB]: success });
    jenkins.failWith = 500;
    const result = await kit.call('jenkins_build_log', { job: JOB, build_number: 1 });

    expect(result.refusal).toBe('upstream_status');
    expect(result.text).toContain('answered HTTP 500');
    expect(result.text).not.toContain(TOKEN);
    expect(logLines.join('\n')).not.toContain(TOKEN);
    expect(logLines.join('\n')).not.toContain(Buffer.from(`${USER}:${TOKEN}`).toString('base64'));
  });

  it('refuses a JENKINS_URL outside egress, over http, or with credentials in it', async () => {
    await serve({ [JOB]: success }, { JENKINS_URL: 'https://ci.other.example.net' });
    expect((await kit.call('jenkins_build_status', { job: JOB, build_number: 1 })).refusal).toBe('egress_denied');
    await kit.close();

    await serve({ [JOB]: success }, { JENKINS_URL: `http://${HOST}` });
    expect((await kit.call('jenkins_build_status', { job: JOB, build_number: 1 })).refusal).toBe('egress_denied');
    await kit.close();

    await serve({ [JOB]: success }, { JENKINS_URL: `https://u:p@${HOST}` });
    expect((await kit.call('jenkins_build_status', { job: JOB, build_number: 1 })).refusal).toBe('not_ready');
    expect(kit.requests).toEqual([]);
  });

  it('is not ready without the Jenkins user and the token', async () => {
    kit = await startTestPlugin(jenkinsExecutor(), { env: {} });

    expect(await kit.readiness()).toMatchObject({
      ready: false,
      reasons: ['config_unset:JENKINS_USER', 'secret_unset:JENKINS_API_TOKEN'],
    });
  });
});
