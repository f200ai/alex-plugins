// Starting builds against the fake Jenkins: auth and crumb, folder and multibranch paths, the parameters that map a
// build back to its change, a build that never leaves the queue, and the idempotent retry on the approval id.
import type { TestPlugin } from '@f200/alex-plugin/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { HOST, JOB, requestLines, seedBuild, serve, TOKEN, type FakeJenkins, type Script } from './fake_jenkins.ts';

const running: Script = { queuedPolls: 0, runningPolls: 1_000_000, result: 'SUCCESS', log: 'Finished: SUCCESS\n' };
const stuck: Script = { ...running, queuedPolls: 1_000_000, why: 'Waiting for next available executor on linux' };
const quick: Script = { queuedPolls: 2, runningPolls: 0, result: 'SUCCESS', log: 'Finished: SUCCESS\n' };

describe('starting a build', () => {
  let kit: TestPlugin;
  let jenkins: FakeJenkins;

  async function start(scripts: Record<string, Script>) {
    ({ kit, jenkins } = await serve(scripts));
  }

  afterEach(async () => {
    await kit.close();
  });

  describe('auth and CSRF crumb', () => {
    it('sends the API token as basic auth and the crumb on the POST, fetching the crumb once', async () => {
      await start({ [JOB]: quick });
      const trigger = await kit.call(
        'jenkins_job_trigger',
        { job: JOB, wait_for_start_seconds: 0 },
        { approval: 'appr-1' },
      );

      expect(trigger.isError, trigger.text).toBe(false);
      // The fake answers 401 to any request without `Basic base64(alex-bot:<token>)`, and 403 to a POST without the crumb.
      expect(requestLines(kit)).toEqual([
        'GET /queue/api/json',
        'GET /job/infra/job/terraform-apply/api/json',
        'GET /crumbIssuer/api/json',
        'POST /job/infra/job/terraform-apply/buildWithParameters',
        'GET /queue/item/300/api/json',
      ]);
      expect(jenkins.posts).toEqual([
        { path: '/job/infra/job/terraform-apply/buildWithParameters', crumb: 'crumb-1', status: 201 },
      ]);
      expect(jenkins.csrf.fetches).toBe(1);
    });

    it('sends no crumb when the crumb issuer answers 404 (CSRF protection off)', async () => {
      await start({ [JOB]: quick });
      jenkins.csrf.enabled = false;
      const trigger = await kit.call('jenkins_plan_start', { job: JOB, wait_for_start_seconds: 0 });

      expect(trigger.isError, trigger.text).toBe(false);
      expect(trigger.structured).toMatchObject({ queue_id: 300, state: 'queued', reused: false });
      expect(jenkins.posts).toEqual([
        { path: '/job/infra/job/terraform-apply/buildWithParameters', crumb: null, status: 201 },
      ]);
    });

    it('fetches a stale crumb again after a 403 and retries the POST once', async () => {
      await start({ [JOB]: quick });
      jenkins.csrf.issue = ['crumb-stale'];
      const trigger = await kit.call('jenkins_plan_start', { job: JOB, wait_for_start_seconds: 0 });

      expect(trigger.isError, trigger.text).toBe(false);
      expect(jenkins.posts.map((post) => [post.crumb, post.status])).toEqual([
        ['crumb-stale', 403],
        ['crumb-1', 201],
      ]);
      expect(jenkins.csrf.fetches).toBe(2);
      expect(jenkins.triggered).toHaveLength(1);
    });

    it('refuses after the retry also gets 403, naming neither the crumb nor the token', async () => {
      await start({ [JOB]: quick });
      jenkins.csrf.issue = ['crumb-stale-a', 'crumb-stale-b'];
      const trigger = await kit.call('jenkins_plan_start', { job: JOB, wait_for_start_seconds: 0 });

      expect(trigger.refusal).toBe('upstream_status');
      expect(trigger.text).toContain(
        `Jenkins at ${HOST} refused POST /job/infra/job/terraform-apply/buildWithParameters`,
      );
      expect(trigger.text).not.toContain('crumb-stale');
      expect(trigger.text).not.toContain(TOKEN);
      expect(jenkins.posts).toHaveLength(2);
      expect(jenkins.triggered).toEqual([]);
    });
  });

  describe('folders and multibranch jobs', () => {
    it('triggers a job in a folder at /job/<folder>/job/<job>', async () => {
      await start({ 'platform/network-plan': quick });
      const plan = await kit.call('jenkins_plan_start', { job: 'platform/network-plan', wait_for_start_seconds: 0 });

      expect(plan.structured).toMatchObject({ job: 'platform/network-plan', queue_id: 300 });
      expect(plan.structured?.['branch']).toBeUndefined();
      expect(requestLines(kit)).toContain('POST /job/platform/job/network-plan/buildWithParameters');
    });

    it('triggers the branch job of a multibranch project, a branch with a slash being one encoded segment', async () => {
      await start({ 'platform/network/feature%2Fx': quick });
      const plan = await kit.call('jenkins_plan_start', {
        job: 'platform/network',
        branch: 'feature/x',
        wait_for_start_seconds: 5,
      });

      expect(plan.isError, plan.text).toBe(false);
      expect(plan.structured).toMatchObject({
        job: 'platform/network',
        branch: 'feature/x',
        queue_id: 300,
        build_number: 7,
        build_url: `https://${HOST}/job/platform/job/network/job/feature%252Fx/7/`,
      });
      expect(requestLines(kit)).toContain('POST /job/platform/job/network/job/feature%252Fx/buildWithParameters');
      expect(jenkins.triggered[0]?.job).toBe('platform/network/feature%2Fx');
    });

    it('keeps the queue item ownership check for a branch job', async () => {
      await start({ 'platform/network/feature%2Fx': stuck });
      await kit.call('jenkins_plan_start', { job: 'platform/network', branch: 'feature/x', wait_for_start_seconds: 0 });

      const mine = await kit.call('jenkins_build_status', {
        job: 'platform/network',
        branch: 'feature/x',
        queue_id: 300,
      });
      const project = await kit.call('jenkins_build_status', { job: 'platform/network', queue_id: 300 });
      const other = await kit.call('jenkins_build_status', { job: 'platform/network', branch: 'main', queue_id: 300 });

      expect(mine.structured).toMatchObject({ job: 'platform/network', branch: 'feature/x', state: 'queued' });
      expect(project.refusal).toBe('invalid_request');
      expect(project.text).toContain('belongs to job platform/network/feature%2Fx, not platform/network');
      expect(other.refusal).toBe('invalid_request');
      expect(other.text).toContain('belongs to job platform/network/feature%2Fx, not platform/network/main');
    });
  });

  describe('parameters', () => {
    it('refuses every ALEX_ name and cause, and sends nothing', async () => {
      await start({ [JOB]: quick });
      const result = await kit.call(
        'jenkins_plan_start',
        { job: JOB, parameters: { TF_WORKSPACE: 'prod', ALEX_PLAN_DIGEST: 'x', cause: 'y', ALEX_CHANGE_ID: 'z' } },
        { approval: true },
      );

      expect(result.refusal).toBe('invalid_request');
      expect(result.text).toContain(
        'ALEX_CHANGE_ID, ALEX_PLAN_DIGEST, cause are set by the plugin and cannot be given',
      );
      expect(kit.requests).toEqual([]);
    });

    it('sends requester, change and pull request as parameters and the cause, and reads them back from the build', async () => {
      await start({ [JOB]: { ...quick, queuedPolls: 0 } });
      const trigger = await kit.call(
        'jenkins_job_trigger',
        {
          job: JOB,
          parameters: { TF_WORKSPACE: 'prod-eu' },
          change_id: 'chg-31',
          pull_request: 'platform/network#12',
          wait_for_start_seconds: 5,
        },
        { approval: 'appr-31', email: 'ana@example.com' },
      );
      expect(trigger.structured).toMatchObject({
        build_number: 7,
        change_id: 'chg-31',
        pull_request: 'platform/network#12',
      });
      expect(Object.fromEntries(jenkins.triggered[0]?.form ?? [])).toEqual({
        TF_WORKSPACE: 'prod-eu',
        ALEX_APPROVAL_ID: 'appr-31',
        ALEX_CALL_ID: trigger.structured?.['call_id'],
        ALEX_REQUESTED_BY: 'ana@example.com',
        ALEX_CHANGE_ID: 'chg-31',
        ALEX_PULL_REQUEST: 'platform/network#12',
        cause: 'Requested in Alex by ana@example.com, approval appr-31',
      });

      // Asked by somebody else: every value comes from the build, none from this call.
      const result = await kit.call('jenkins_build_result', { job: JOB, build_number: 7 }, { email: 'bo@example.com' });

      expect(result.structured).toMatchObject({
        requested_by: 'ana@example.com',
        approval_id: 'appr-31',
        call_id: trigger.structured?.['call_id'],
        change_id: 'chg-31',
        pull_request: 'platform/network#12',
        // An API-token trigger is not a remote-token trigger: Jenkins records the user, not the cause sent.
        causes: ['Started by user alex-bot'],
      });
    });

    it('leaves the mapping out for a build that does not carry it, and reads a remote cause', async () => {
      await start({ [JOB]: quick });
      seedBuild(
        jenkins,
        JOB,
        3,
        { ...quick, runningPolls: 0 },
        {
          causes: [
            'Started by timer',
            'Started by remote host 10.0.0.9 with note: Requested in Alex by ana@example.com',
          ],
        },
      );
      const result = await kit.call('jenkins_build_result', { job: JOB, build_number: 3 });

      expect(result.structured?.['causes']).toEqual([
        'Started by remote host 10.0.0.9 with note: Requested in Alex by ana@example.com',
        'Started by timer',
      ]);
      for (const key of ['requested_by', 'approval_id', 'call_id', 'change_id', 'pull_request', 'applies_plan']) {
        expect(result.structured?.[key], key).toBeUndefined();
      }
    });
  });

  describe('queue', () => {
    it('answers a build that never leaves the queue with start_timed_out and what to do next, not an error', async () => {
      await start({ [JOB]: stuck });
      const trigger = await kit.call(
        'jenkins_job_trigger',
        { job: JOB, wait_for_start_seconds: 1 },
        { approval: true },
      );

      expect(trigger.isError, trigger.text).toBe(false);
      expect(trigger.structured).toMatchObject({
        state: 'queued',
        finished: false,
        ok: false,
        queue_id: 300,
        start_timed_out: true,
        queue_reason: 'Waiting for next available executor on linux',
        reused: false,
      });
      expect(trigger.structured?.['build_number']).toBeUndefined();
      expect(trigger.structured?.['next_step']).toContain(
        'Ask again with jenkins_build_status and queue_id 300, or cancel it with jenkins_build_abort and queue_id 300.',
      );
      expect(trigger.structured?.['waited_seconds']).toBeGreaterThanOrEqual(0.9);
    });

    it('resolves the queue item to its build number', async () => {
      await start({ [JOB]: quick });
      const trigger = await kit.call(
        'jenkins_job_trigger',
        { job: JOB, wait_for_start_seconds: 5 },
        { approval: true },
      );

      expect(trigger.structured).toMatchObject({
        queue_id: 300,
        build_number: 7,
        start_timed_out: false,
        state: 'succeeded',
        ok: true,
      });
      expect(trigger.structured?.['next_step']).toBeUndefined();
    });
  });

  describe('idempotent on the approval id', () => {
    it('returns the queue item a first trigger left in the queue, and queues nothing', async () => {
      await start({ [JOB]: stuck });
      const first = await kit.call(
        'jenkins_job_trigger',
        { job: JOB, wait_for_start_seconds: 0 },
        { approval: 'appr-77' },
      );
      const retry = await kit.call(
        'jenkins_job_trigger',
        { job: JOB, wait_for_start_seconds: 0 },
        { approval: 'appr-77' },
      );

      expect(first.structured).toMatchObject({ queue_id: 300, reused: false, state: 'queued' });
      expect(retry.structured).toMatchObject({ queue_id: 300, reused: true, state: 'queued', approval_id: 'appr-77' });
      expect(jenkins.triggered).toHaveLength(1);
      expect(jenkins.posts).toHaveLength(1);
    });

    it('queues once when two calls with one approval arrive together', async () => {
      await start({ [JOB]: stuck });
      const [first, second] = await Promise.all([
        kit.call('jenkins_job_trigger', { job: JOB, wait_for_start_seconds: 0 }, { approval: 'appr-76' }),
        kit.call('jenkins_job_trigger', { job: JOB, wait_for_start_seconds: 0 }, { approval: 'appr-76' }),
      ]);

      expect([first.structured?.['reused'], second.structured?.['reused']].sort()).toEqual([false, true]);
      expect(first.structured?.['queue_id']).toBe(300);
      expect(second.structured?.['queue_id']).toBe(300);
      expect(jenkins.triggered).toHaveLength(1);
    });

    it('returns the build a first trigger started, and queues nothing; another approval queues its own', async () => {
      await start({ [JOB]: running });
      const first = await kit.call(
        'jenkins_job_trigger',
        { job: JOB, wait_for_start_seconds: 5 },
        { approval: 'appr-78' },
      );
      const retry = await kit.call(
        'jenkins_job_trigger',
        { job: JOB, wait_for_start_seconds: 5 },
        { approval: 'appr-78' },
      );
      const other = await kit.call(
        'jenkins_job_trigger',
        { job: JOB, wait_for_start_seconds: 0 },
        { approval: 'appr-79' },
      );

      expect(first.structured).toMatchObject({ queue_id: 300, build_number: 7, state: 'running', reused: false });
      expect(retry.structured).toMatchObject({ queue_id: 300, build_number: 7, state: 'running', reused: true });
      expect(other.structured).toMatchObject({ queue_id: 301, reused: false });
      expect(jenkins.triggered.map((entry) => entry.form.get('ALEX_APPROVAL_ID'))).toEqual(['appr-78', 'appr-79']);
    });

    it('returns a finished build of the approval rather than run it again', async () => {
      await start({ [JOB]: quick });
      seedBuild(
        jenkins,
        JOB,
        5,
        { ...quick, result: 'FAILURE' },
        {
          parameters: { ALEX_APPROVAL_ID: 'appr-80' },
          queueId: 250,
        },
      );
      const retry = await kit.call('jenkins_job_trigger', { job: JOB }, { approval: 'appr-80' });

      expect(retry.structured).toMatchObject({
        reused: true,
        build_number: 5,
        queue_id: 250,
        state: 'failed',
        ok: false,
      });
      expect(jenkins.triggered).toEqual([]);
      expect(requestLines(kit)).not.toContain('GET /crumbIssuer/api/json');
    });
  });
});
