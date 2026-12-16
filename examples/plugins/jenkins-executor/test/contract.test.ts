// The executor contract against the fake Jenkins: the plan read from a build's artifacts, apply verified against the
// approved plan digest, a failed apply, abort of a running build and of a queue item, and inputs answered by approval.
import { createHash } from 'node:crypto';

import type { TestPlugin } from '@f200/alex-plugin/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { MAX_PLAN_BYTES } from '../src/contract.ts';
import { HOST, JOB, requestLines, seedBuild, serve, TOKEN, type FakeJenkins, type Script } from './fake_jenkins.ts';

const PLAN_JOB = 'infra/terraform-plan';
const PLAN_BYTES = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe, 0x00, 0x80, 0x0a, 0x0d, 0x74, 0x66]);
const PLAN_DIGEST = createHash('sha256').update(PLAN_BYTES).digest('hex');
const PLAN_JSON = JSON.stringify({
  format_version: '1.2',
  resource_changes: [
    { address: 'aws_vpc.main', change: { actions: ['update'] } },
    { address: 'aws_subnet.a', change: { actions: ['create'] } },
    { address: 'aws_subnet.b', change: { actions: ['delete', 'create'] } },
    { address: 'aws_route.old', change: { actions: ['delete'] } },
    { address: 'aws_vpc.peer', change: { actions: ['no-op'] } },
  ],
});
const SUMMARY = {
  add: 1,
  change: 1,
  destroy: 1,
  replace: 1,
  no_op: 1,
  read: 0,
  other: 0,
  resources: 5,
  has_changes: true,
};

const done = (result: string, extra: Partial<Script> = {}): Script => ({
  queuedPolls: 0,
  runningPolls: 0,
  result,
  log: `Finished: ${result}\n`,
  ...extra,
});
const running: Script = { queuedPolls: 0, runningPolls: 1_000_000, result: 'SUCCESS', log: 'Running\n' };
const planned = done('SUCCESS', {
  artifacts: { 'tfplan.b64': PLAN_BYTES.toString('base64'), 'tfplan.json': PLAN_JSON },
});

describe('executor contract', () => {
  let kit: TestPlugin;
  let jenkins: FakeJenkins;

  async function start(scripts: Record<string, Script>, env: Record<string, string> = {}) {
    ({ kit, jenkins } = await serve(scripts, env));
  }

  afterEach(async () => {
    await kit.close();
  });

  describe('plan artifacts', () => {
    it('computes the digest from the base64 copy and the summary from the plan JSON', async () => {
      await start({ [PLAN_JOB]: planned });
      seedBuild(jenkins, PLAN_JOB, 12, planned);
      const result = await kit.call('jenkins_build_result', { job: PLAN_JOB, build_number: 12 });

      expect(result.isError, result.text).toBe(false);
      expect(result.structured).toMatchObject({
        state: 'succeeded',
        ok: true,
        plan_file: 'tfplan',
        plan_json: 'tfplan.json',
        plan_digest: PLAN_DIGEST,
        plan_summary: SUMMARY,
        plan_missing: [],
        plan_unknown: [],
        plan_complete: true,
        artifacts: [
          { file_name: 'tfplan.b64', relative_path: 'tfplan.b64' },
          { file_name: 'tfplan.json', relative_path: 'tfplan.json' },
        ],
      });
      expect(requestLines(kit)).toEqual([
        'GET /job/infra/job/terraform-plan/12/api/json',
        'GET /job/infra/job/terraform-plan/12/artifact/tfplan.b64',
        'GET /job/infra/job/terraform-plan/12/artifact/tfplan.json',
      ]);
    });

    it('hashes a plain text plan file, finds artifacts in a folder by file name and reads the configured names', async () => {
      const text = 'plan v1: two changes\n';
      const script = done('SUCCESS', {
        artifacts: { 'out/plan.bin': text, 'out/plan.json': '{"format_version":"1.2"}' },
      });
      await start({ [PLAN_JOB]: script }, { JENKINS_PLAN_FILE: 'plan.bin', JENKINS_PLAN_JSON: 'plan.json' });
      seedBuild(jenkins, PLAN_JOB, 12, script);
      const result = await kit.call('jenkins_build_result', { job: PLAN_JOB, build_number: 12 });

      expect(result.structured).toMatchObject({
        plan_file: 'plan.bin',
        plan_json: 'plan.json',
        plan_digest: createHash('sha256').update(text).digest('hex'),
        // No resource_changes: Terraform leaves them out when nothing changes.
        plan_summary: { add: 0, change: 0, destroy: 0, replace: 0, no_op: 0, resources: 0, has_changes: false },
        plan_complete: true,
      });
    });

    it('names a plan file that did not survive the text decoding instead of hashing it', async () => {
      const script = done('SUCCESS', { artifacts: { tfplan: 'PK\u0003\u0004��', 'tfplan.json': PLAN_JSON } });
      await start({ [PLAN_JOB]: script });
      seedBuild(jenkins, PLAN_JOB, 12, script);
      const result = await kit.call('jenkins_build_result', { job: PLAN_JOB, build_number: 12 });

      expect(result.structured?.['plan_digest']).toBeUndefined();
      expect(result.structured).toMatchObject({
        plan_unknown: [{ artifact: 'tfplan', reason: 'not_exact_bytes' }],
        plan_summary: SUMMARY,
        plan_complete: false,
      });
    });

    it('lists missing plan artifacts and leaves the digest out', async () => {
      await start({ [PLAN_JOB]: done('SUCCESS') });
      seedBuild(jenkins, PLAN_JOB, 12, done('SUCCESS'));
      const result = await kit.call('jenkins_build_result', { job: PLAN_JOB, build_number: 12 });

      expect(result.structured).toMatchObject({ plan_missing: ['tfplan', 'tfplan.json'], plan_complete: false });
      expect(result.structured?.['plan_digest']).toBeUndefined();
      expect(result.structured?.['plan_summary']).toBeUndefined();
    });

    it('answers too_large for a plan file over the cap rather than hash part of it', async () => {
      const script = done('SUCCESS', {
        artifacts: { tfplan: 'a'.repeat(MAX_PLAN_BYTES + 1), 'tfplan.json': 'not json' },
      });
      await start({ [PLAN_JOB]: script });
      seedBuild(jenkins, PLAN_JOB, 12, script);
      const result = await kit.call('jenkins_build_result', { job: PLAN_JOB, build_number: 12 });

      expect(result.isError, result.text).toBe(false);
      expect(result.structured?.['plan_digest']).toBeUndefined();
      expect(result.structured?.['plan_unknown']).toEqual([
        { artifact: 'tfplan', reason: 'too_large' },
        { artifact: 'tfplan.json', reason: 'not_json' },
      ]);
    });
  });

  describe('apply start', () => {
    const apply = (extra: Record<string, unknown> = {}) => ({
      job: JOB,
      plan_job: PLAN_JOB,
      plan_build_number: 12,
      plan_digest: PLAN_DIGEST.toUpperCase(),
      parameters: { TF_WORKSPACE: 'prod' },
      change_id: 'chg-9',
      wait_for_start_seconds: 5,
      ...extra,
    });

    it('verifies the plan build and its digest before queueing, and passes the plan to the build', async () => {
      await start({ [JOB]: running, [PLAN_JOB]: planned });
      seedBuild(jenkins, PLAN_JOB, 12, planned);
      const started = await kit.call('jenkins_apply_start', apply(), { approval: 'appr-9', email: 'ana@example.com' });

      expect(started.isError, started.text).toBe(false);
      expect(started.structured).toMatchObject({
        state: 'running',
        build_number: 7,
        reused: false,
        approval_id: 'appr-9',
        plan_job: PLAN_JOB,
        plan_build_number: 12,
        plan_digest: PLAN_DIGEST,
        plan_verified: true,
        plan_summary: SUMMARY,
        change_id: 'chg-9',
      });
      expect(Object.fromEntries(jenkins.triggered[0]?.form ?? [])).toMatchObject({
        TF_WORKSPACE: 'prod',
        ALEX_APPROVAL_ID: 'appr-9',
        ALEX_REQUESTED_BY: 'ana@example.com',
        ALEX_CHANGE_ID: 'chg-9',
        ALEX_PLAN_DIGEST: PLAN_DIGEST,
        ALEX_PLAN_JOB: PLAN_JOB,
        ALEX_PLAN_BUILD: '12',
      });
      const lines = requestLines(kit);
      expect(lines.indexOf('GET /job/infra/job/terraform-plan/12/artifact/tfplan.b64')).toBeLessThan(
        lines.indexOf('POST /job/infra/job/terraform-apply/buildWithParameters'),
      );

      const result = await kit.call('jenkins_build_result', { job: JOB, build_number: 7 });
      expect(result.structured?.['applies_plan']).toEqual({ digest: PLAN_DIGEST, job: PLAN_JOB, build_number: 12 });
    });

    it('passes the pull request, project directory and workspace to the build and reads them back as its run', async () => {
      await start({ [JOB]: running, [PLAN_JOB]: planned });
      seedBuild(jenkins, PLAN_JOB, 12, planned);
      const run = { pull_request: 'github.com/platform/network#12', project_dir: 'stacks/vpc', workspace: 'prod' };
      const started = await kit.call('jenkins_apply_start', apply(run), { approval: 'appr-9' });

      expect(started.isError, started.text).toBe(false);
      expect(started.structured).toMatchObject(run);
      expect(Object.fromEntries(jenkins.triggered[0]?.form ?? [])).toMatchObject({
        ALEX_PULL_REQUEST: run.pull_request,
        ALEX_PROJECT_DIR: run.project_dir,
        ALEX_WORKSPACE: run.workspace,
        ALEX_STAGE: 'apply',
      });

      const result = await kit.call('jenkins_build_result', { job: JOB, build_number: 7 });
      expect(result.structured).toMatchObject({ ...run, approval_id: 'appr-9', stage: 'apply' });
    });

    it('refuses a project directory that leaves the repository', async () => {
      await start({ [JOB]: running, [PLAN_JOB]: planned });
      const result = await kit.call('jenkins_apply_start', apply({ project_dir: 'stacks/../..' }), {
        approval: 'appr-9',
      });

      expect(result.isError).toBe(true);
      expect(jenkins.triggered).toEqual([]);
    });

    it('returns the build of a retry with the same approval and digest, and refuses one with another digest', async () => {
      await start({ [JOB]: running, [PLAN_JOB]: planned });
      seedBuild(jenkins, PLAN_JOB, 12, planned);
      await kit.call('jenkins_apply_start', apply(), { approval: 'appr-9' });
      const retry = await kit.call('jenkins_apply_start', apply(), { approval: 'appr-9' });
      const other = await kit.call('jenkins_apply_start', apply({ plan_digest: 'b'.repeat(64) }), {
        approval: 'appr-9',
      });

      expect(retry.structured).toMatchObject({ reused: true, build_number: 7, plan_verified: false });
      expect(other.refusal).toBe('invalid_request');
      expect(other.text).toContain(
        `approval appr-9 already started build 7 of job ${JOB} with plan digest ${PLAN_DIGEST}`,
      );
      expect(jenkins.triggered).toHaveLength(1);
    });

    it('refuses a plan file whose digest differs from the approved one, saying expected and found', async () => {
      await start({ [JOB]: running, [PLAN_JOB]: planned });
      seedBuild(jenkins, PLAN_JOB, 12, planned);
      const wrong = 'a'.repeat(64);
      const started = await kit.call('jenkins_apply_start', apply({ plan_digest: wrong }), { approval: 'appr-9' });

      expect(started.refusal).toBe('invalid_request');
      expect(started.text).toContain(
        `plan build 12 of job ${PLAN_JOB} at ${HOST}: the plan file digest differs from the approved one: ` +
          `expected ${wrong}, found ${PLAN_DIGEST}`,
      );
      expect(jenkins.triggered).toEqual([]);
      expect(jenkins.posts).toEqual([]);
    });

    it('refuses the plan of a failed plan build', async () => {
      const failed = done('FAILURE', { artifacts: planned.artifacts ?? {} });
      await start({ [JOB]: running, [PLAN_JOB]: failed });
      seedBuild(jenkins, PLAN_JOB, 12, failed);
      const started = await kit.call('jenkins_apply_start', apply(), { approval: 'appr-9' });

      expect(started.refusal).toBe('invalid_request');
      expect(started.text).toContain(
        `plan build 12 of job ${PLAN_JOB} at ${HOST} is failed, not succeeded: only the plan of a successful build is applied`,
      );
      expect(jenkins.triggered).toEqual([]);
    });

    it('refuses a plan build without a plan file', async () => {
      await start({ [JOB]: running, [PLAN_JOB]: done('SUCCESS') });
      seedBuild(jenkins, PLAN_JOB, 12, done('SUCCESS'));
      const started = await kit.call('jenkins_apply_start', apply(), { approval: 'appr-9' });

      expect(started.refusal).toBe('invalid_request');
      expect(started.text).toContain(
        'has no plan file whose digest can be computed (tfplan missing, tfplan.json missing)',
      );
      expect(jenkins.triggered).toEqual([]);
    });

    it('refuses without an approval and sends nothing', async () => {
      await start({ [JOB]: running, [PLAN_JOB]: planned });
      const started = await kit.call('jenkins_apply_start', apply());

      expect(started.refusal).toBe('approval_required');
      expect(kit.requests).toEqual([]);
    });

    it('reports a failed apply as failed, not ok, with its log tail masked', async () => {
      const failing = done('FAILURE', {
        log: [
          'terraform apply tfplan',
          `curl -u alex-bot:${TOKEN} https://${HOST}/whoAmI`,
          'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY',
          'Error: creating subnet: InvalidSubnet.Conflict',
          'Finished: FAILURE',
          '',
        ].join('\n'),
      });
      await start({ [JOB]: failing, [PLAN_JOB]: planned });
      seedBuild(jenkins, PLAN_JOB, 12, planned);
      const started = await kit.call('jenkins_apply_start', apply(), { approval: 'appr-9' });
      const result = await kit.call('jenkins_build_result', { job: JOB, build_number: 7 });
      const log = await kit.call('jenkins_build_log', { job: JOB, build_number: 7, tail_lines: 3 });

      expect(started.structured).toMatchObject({ state: 'failed', finished: true, ok: false, plan_verified: true });
      expect(result.structured).toMatchObject({ state: 'failed', ok: false, result: 'FAILURE', approval_id: 'appr-9' });
      expect(log.structured).toMatchObject({ state: 'failed', ok: false, masked: 1, lines: 3, truncated: true });
      expect(log.structured?.['log']).toBe(
        'AWS_SECRET_ACCESS_KEY=****\nError: creating subnet: InvalidSubnet.Conflict\nFinished: FAILURE',
      );
      const full = await kit.call('jenkins_build_log', { job: JOB, build_number: 7 });
      expect(full.text).not.toContain(TOKEN);
      expect(full.structured).toMatchObject({ masked: 2 });
      expect(full.structured?.['log']).toContain('curl -u alex-bot:**** ');
    });
  });

  describe('abort', () => {
    it('stops a running build and reports it aborted', async () => {
      await start({ [JOB]: running });
      seedBuild(jenkins, JOB, 7, running);
      const result = await kit.call('jenkins_build_abort', { job: JOB, build_number: 7 });

      expect(result.isError, result.text).toBe(false);
      expect(result.structured).toMatchObject({
        state: 'aborted',
        finished: true,
        ok: false,
        aborted: true,
        action_sent: 'stop',
      });
      expect(jenkins.posts).toEqual([{ path: '/job/infra/job/terraform-apply/7/stop', crumb: 'crumb-1', status: 302 }]);
      expect(result.structured?.['not_aborted_reason']).toBeUndefined();
    });

    it('refuses a stop that Jenkins redirected to its login page instead of reporting it sent', async () => {
      await start({ [JOB]: running });
      seedBuild(jenkins, JOB, 7, running);
      jenkins.loginRedirect = true;
      const result = await kit.call('jenkins_build_abort', { job: JOB, build_number: 7 });

      expect(result.refusal).toBe('upstream_status');
      expect(result.text).toContain('redirected POST /job/infra/job/terraform-apply/7/stop (HTTP 302)');
      expect(jenkins.builds.get(`${JOB}#7`)?.stopping).toBeUndefined();
    });

    it('says still_running when the build has not stopped within the wait', async () => {
      const slow = { ...running, stopPolls: 1_000_000 };
      await start({ [JOB]: slow });
      seedBuild(jenkins, JOB, 7, slow);
      const result = await kit.call('jenkins_build_abort', { job: JOB, build_number: 7, wait_seconds: 0 });

      expect(result.structured).toMatchObject({
        state: 'running',
        aborted: false,
        not_aborted_reason: 'still_running',
        action_sent: 'stop',
      });
    });

    it('sends nothing for a finished build', async () => {
      await start({ [JOB]: done('SUCCESS') });
      seedBuild(jenkins, JOB, 7, done('SUCCESS'));
      const result = await kit.call('jenkins_build_abort', { job: JOB, build_number: 7 });

      expect(result.structured).toMatchObject({
        state: 'succeeded',
        aborted: false,
        not_aborted_reason: 'already_finished',
        action_sent: 'none',
      });
      expect(jenkins.posts).toEqual([]);
    });

    it('cancels a queued item', async () => {
      const stuck = { ...running, queuedPolls: 1_000_000 };
      await start({ [JOB]: stuck });
      await kit.call('jenkins_plan_start', { job: JOB, wait_for_start_seconds: 0 });
      const result = await kit.call('jenkins_build_abort', { job: JOB, queue_id: 300 });

      expect(result.isError, result.text).toBe(false);
      expect(result.structured).toMatchObject({
        state: 'cancelled',
        queue_id: 300,
        aborted: true,
        action_sent: 'cancel',
      });
      expect(jenkins.posts.map((post) => [post.path, post.status])).toEqual([
        ['/job/infra/job/terraform-apply/buildWithParameters', 201],
        ['/queue/cancelItem', 302],
      ]);
      expect(kit.requests.some((request) => request.url.endsWith('/queue/cancelItem?id=300'))).toBe(true);
    });

    it('refuses a call naming neither build nor queue item', async () => {
      await start({ [JOB]: running });
      const result = await kit.call('jenkins_build_abort', { job: JOB });

      expect(result.refusal).toBe('invalid_request');
      expect(kit.requests).toEqual([]);
    });
  });

  describe('pending inputs', () => {
    const gated: Script = {
      ...running,
      runningPolls: 0,
      inputs: [
        { id: 'Zeta', message: 'Second gate', proceedText: 'Go' },
        { id: 'ApplyGate', message: 'Apply the plan?', proceedText: 'Apply' },
      ],
    };

    async function waiting(script: Script = gated) {
      await start({ [JOB]: script });
      seedBuild(jenkins, JOB, 7, script, { parameters: { ALEX_APPROVAL_ID: 'appr-5' } });
    }

    it('lists inputs sorted by id and says the build waits for one', async () => {
      await waiting();
      const status = await kit.call('jenkins_build_status', { job: JOB, build_number: 7 });

      expect(status.structured).toMatchObject({
        state: 'running',
        waiting_for_input: true,
        inputs_known: true,
        pending_inputs: [
          { id: 'ApplyGate', message: 'Apply the plan?', proceed_text: 'Apply', has_parameters: false },
          { id: 'Zeta', message: 'Second gate', proceed_text: 'Go', has_parameters: false },
        ],
      });
    });

    it('refuses to answer without an approval', async () => {
      await waiting();
      const answer = await kit.call('jenkins_input_answer', {
        job: JOB,
        build_number: 7,
        input_id: 'ApplyGate',
        action: 'proceed',
      });

      expect(answer.refusal).toBe('approval_required');
      expect(kit.requests).toEqual([]);
    });

    it('answers with an approval of its own, given after the build started, and names both approvals', async () => {
      await waiting();
      const answer = await kit.call(
        'jenkins_input_answer',
        { job: JOB, build_number: 7, input_id: 'ApplyGate', action: 'proceed' },
        { approval: 'appr-6' },
      );

      expect(answer.isError, answer.text).toBe(false);
      expect(answer.structured).toMatchObject({ answered: true, approval_id: 'appr-6', build_approval_id: 'appr-5' });
      expect(jenkins.answered).toEqual([{ job: JOB, build: 7, input: 'ApplyGate', action: 'proceedEmpty' }]);
    });

    it('proceeds with the approval of the build', async () => {
      await waiting();
      const answer = await kit.call(
        'jenkins_input_answer',
        { job: JOB, build_number: 7, input_id: 'ApplyGate', action: 'proceed' },
        { approval: 'appr-5' },
      );

      expect(answer.isError, answer.text).toBe(false);
      expect(answer.structured).toMatchObject({
        input_id: 'ApplyGate',
        action: 'proceed',
        answered: true,
        approval_id: 'appr-5',
        state: 'running',
        waiting_for_input: true,
        pending_inputs: [{ id: 'Zeta' }],
      });
      expect(jenkins.answered).toEqual([{ job: JOB, build: 7, input: 'ApplyGate', action: 'proceedEmpty' }]);
      expect(jenkins.posts[0]?.path).toBe('/job/infra/job/terraform-apply/7/input/ApplyGate/proceedEmpty');
    });

    it('aborts the input, which aborts the build', async () => {
      await waiting();
      const answer = await kit.call(
        'jenkins_input_answer',
        { job: JOB, build_number: 7, input_id: 'Zeta', action: 'abort' },
        { approval: 'appr-5' },
      );

      expect(answer.structured).toMatchObject({
        answered: true,
        state: 'aborted',
        finished: true,
        waiting_for_input: false,
      });
      expect(jenkins.answered).toEqual([{ job: JOB, build: 7, input: 'Zeta', action: 'abort' }]);
    });

    it('names the waiting inputs when the given one does not wait', async () => {
      await waiting();
      const answer = await kit.call(
        'jenkins_input_answer',
        { job: JOB, build_number: 7, input_id: 'Gone', action: 'proceed' },
        { approval: 'appr-5' },
      );

      expect(answer.refusal).toBe('not_found');
      expect(answer.text).toContain('waiting: ApplyGate, Zeta');
    });

    it('refuses to proceed an input that asks for values', async () => {
      await waiting({
        ...gated,
        inputs: [{ id: 'Pick', message: 'Which?', proceedText: 'OK', inputs: [{ name: 'REGION' }] }],
      });
      const answer = await kit.call(
        'jenkins_input_answer',
        { job: JOB, build_number: 7, input_id: 'Pick', action: 'proceed' },
        { approval: 'appr-5' },
      );

      expect(answer.refusal).toBe('invalid_request');
      expect(answer.text).toContain('asks for values');
      expect(jenkins.answered).toEqual([]);
    });

    it('says inputs are unknown for a job without the Pipeline REST API, and does not answer', async () => {
      await waiting({ ...running, freestyle: true });
      const status = await kit.call('jenkins_build_status', { job: JOB, build_number: 7 });
      const answer = await kit.call(
        'jenkins_input_answer',
        { job: JOB, build_number: 7, input_id: 'ApplyGate', action: 'proceed' },
        { approval: 'appr-5' },
      );

      expect(status.structured).toMatchObject({ inputs_known: false, waiting_for_input: false, pending_inputs: [] });
      expect(answer.refusal).toBe('invalid_request');
      expect(answer.text).toContain('has no Pipeline REST API (wfapi)');
    });
  });
});
