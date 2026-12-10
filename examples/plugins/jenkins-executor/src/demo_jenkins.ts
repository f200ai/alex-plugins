// The demo Jenkins of fixture mode (ALEX_PLUGIN_FIXTURES=1): one job with two finished builds, in memory.
// A triggered build starts at once and finishes with SUCCESS on the second look at it. Nothing leaves the process.
import { ToolRefusal } from '@f200/alex-plugin';

import { isFinished, jobPath, tailOf, type BuildState, type BuildStatus, type Jenkins } from './jenkins.ts';

export const DEMO_HOST = 'jenkins.fixture.invalid';
export const DEMO_JOB = 'infra/terraform-apply';

interface DemoBuild {
  number: number;
  state: BuildState;
  started_at: string;
  duration_ms: number;
  log: string;
  /** Looks at a running build left before it finishes. */
  looksLeft: number;
}

const RESULTS: Partial<Record<BuildState, string>> = { succeeded: 'SUCCESS', failed: 'FAILURE' };

const FAILED_LOG = [
  'Started by user alex-bot',
  '+ terraform init -input=false',
  'Terraform has been successfully initialized!',
  '+ terraform apply -input=false plan.tfplan',
  'aws_security_group_rule.ingress_https: Modifying... [id=sgrule-2210]',
  'Error: updating Security Group Rule (sgrule-2210): InvalidPermission.Duplicate',
  '  with aws_security_group_rule.ingress_https,',
  '  on network.tf line 41, in resource "aws_security_group_rule" "ingress_https":',
  'Finished: FAILURE',
].join('\n');

const SUCCESS_LOG = [
  'Started by user alex-bot',
  '+ terraform apply -input=false plan.tfplan',
  'Apply complete! Resources: 1 added, 2 changed, 0 destroyed.',
  'Finished: SUCCESS',
].join('\n');

export function createDemoJenkins(): Jenkins {
  const builds = new Map<number, DemoBuild>([
    [
      40,
      {
        number: 40,
        state: 'failed',
        started_at: '2026-12-01T09:12:00.000Z',
        duration_ms: 48_210,
        log: FAILED_LOG,
        looksLeft: 0,
      },
    ],
    [
      41,
      {
        number: 41,
        state: 'succeeded',
        started_at: '2026-12-01T09:40:00.000Z',
        duration_ms: 61_530,
        log: SUCCESS_LOG,
        looksLeft: 0,
      },
    ],
  ]);
  const queue = new Map<number, number>();
  let nextQueueId = 501;
  let nextBuild = 42;

  function known(job: string): void {
    jobPath(job);
    if (job !== DEMO_JOB) {
      throw new ToolRefusal('not_found', `Jenkins at ${DEMO_HOST} has no job ${job}; it has ${DEMO_JOB}`);
    }
  }

  function build(job: string, number: number): DemoBuild {
    known(job);
    const found = builds.get(number);
    if (found === undefined) {
      throw new ToolRefusal('not_found', `Jenkins at ${DEMO_HOST} has no build ${number} of job ${job}`);
    }
    return found;
  }

  function look(found: DemoBuild): BuildStatus {
    if (found.state === 'running') {
      if (found.looksLeft > 0) {
        found.looksLeft -= 1;
      } else {
        found.state = 'succeeded';
      }
    }
    const finished = isFinished(found.state);
    const result = RESULTS[found.state];
    return {
      state: found.state,
      finished,
      ok: found.state === 'succeeded',
      build_number: found.number,
      build_url: `https://${DEMO_HOST}${jobPath(DEMO_JOB)}/${found.number}/`,
      ...(result === undefined ? {} : { result }),
      ...(finished ? { duration_ms: found.duration_ms } : {}),
      started_at: found.started_at,
    };
  }

  return {
    host: DEMO_HOST,

    async trigger(job) {
      known(job);
      const queueId = nextQueueId++;
      const number = nextBuild++;
      builds.set(number, {
        number,
        state: 'running',
        started_at: '2026-12-01T10:00:05.000Z',
        duration_ms: 57_000,
        log: SUCCESS_LOG,
        looksLeft: 1,
      });
      queue.set(queueId, number);
      return queueId;
    },

    async status(job, ref) {
      if (ref.buildNumber !== undefined) {
        const status = look(build(job, ref.buildNumber));
        return ref.queueId === undefined ? status : { ...status, queue_id: ref.queueId };
      }
      if (ref.queueId === undefined) {
        throw new ToolRefusal('invalid_request', 'give build_number or queue_id');
      }
      known(job);
      const number = queue.get(ref.queueId);
      if (number === undefined) {
        throw new ToolRefusal('not_found', `Jenkins at ${DEMO_HOST} no longer knows queue item ${ref.queueId}`);
      }
      return { ...look(build(job, number)), queue_id: ref.queueId };
    },

    async logTail(job, buildNumber, maxLines) {
      return tailOf(build(job, buildNumber).log, maxLines);
    },
  };
}
