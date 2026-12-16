// The demo Jenkins of fixture mode (ALEX_PLUGIN_FIXTURES=1): a plan job and an apply job, in memory.
// A triggered build starts at once and finishes with SUCCESS on the second look at it. Nothing leaves the process.
import { ToolRefusal } from '@f200/alex-plugin';

import {
  isFinished,
  jobPath,
  RECENT_BUILDS,
  tailOf,
  type BuildDetails,
  type BuildState,
  type BuildStatus,
  type Jenkins,
  type PendingInput,
} from './jenkins.ts';

export const DEMO_HOST = 'jenkins.fixture.invalid';
export const DEMO_JOB = 'infra/terraform-apply';
export const DEMO_PLAN_JOB = 'infra/terraform-plan';
/** The approval the demo build waiting for input runs for. */
export const DEMO_INPUT_APPROVAL = 'apr-fixture-3';

interface DemoBuild {
  number: number;
  state: BuildState;
  started_at: string;
  duration_ms: number;
  log: string;
  /** Looks at a running build left before it finishes. */
  looksLeft: number;
  queueId?: number;
  parameters: Record<string, string>;
  causes: string[];
  /** relative path to content. */
  artifacts: Record<string, string>;
  inputs: PendingInput[];
}

const RESULTS: Partial<Record<BuildState, string>> = { succeeded: 'SUCCESS', failed: 'FAILURE', aborted: 'ABORTED' };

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

const RUNNING_LOG = [
  'Started by user alex-bot',
  '+ terraform init -input=false -backend-config=password=demo-backend-pass',
  '+ terraform apply -input=false plan.tfplan',
].join('\n');

const PLAN_LOG = [
  'Started by user alex-bot',
  '+ terraform plan -input=false -out=tfplan',
  'Plan: 1 to add, 1 to change, 0 to destroy.',
  'Finished: SUCCESS',
].join('\n');

/** The demo plan file: a few bytes that are not UTF-8, as a real plan file (a zip) is not. */
export const DEMO_PLAN_BYTES = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe, 0x00, 0x64, 0x65, 0x6d, 0x6f]);

const DEMO_PLAN_JSON = JSON.stringify({
  format_version: '1.2',
  resource_changes: [
    { address: 'aws_security_group_rule.ingress_https', change: { actions: ['update'] } },
    { address: 'aws_s3_bucket.exports', change: { actions: ['create'] } },
    { address: 'aws_iam_role.reader', change: { actions: ['no-op'] } },
  ],
});

const PLAN_ARTIFACTS = { 'tfplan.b64': DEMO_PLAN_BYTES.toString('base64'), 'tfplan.json': DEMO_PLAN_JSON };

function demoBuild(number: number, fields: Partial<DemoBuild>): DemoBuild {
  return {
    number,
    state: 'succeeded',
    started_at: '2026-12-01T09:00:00.000Z',
    duration_ms: 60_000,
    log: SUCCESS_LOG,
    looksLeft: 0,
    parameters: {},
    causes: ['Started by user alex-bot'],
    artifacts: {},
    inputs: [],
    ...fields,
  };
}

export function createDemoJenkins(): Jenkins {
  const jobs = new Map<string, Map<number, DemoBuild>>([
    [
      DEMO_JOB,
      new Map([
        [
          38,
          demoBuild(38, {
            state: 'running',
            started_at: '2026-12-01T08:30:00.000Z',
            log: RUNNING_LOG,
            looksLeft: Number.POSITIVE_INFINITY,
            parameters: { ALEX_APPROVAL_ID: DEMO_INPUT_APPROVAL, ALEX_REQUESTED_BY: 'ana@example.com' },
            inputs: [{ id: 'ApplyGate', message: 'Apply the plan?', proceed_text: 'Apply', has_parameters: false }],
          }),
        ],
        [
          39,
          demoBuild(39, {
            state: 'running',
            started_at: '2026-12-01T08:45:00.000Z',
            log: RUNNING_LOG,
            looksLeft: Number.POSITIVE_INFINITY,
          }),
        ],
        [
          40,
          demoBuild(40, {
            state: 'failed',
            started_at: '2026-12-01T09:12:00.000Z',
            duration_ms: 48_210,
            log: FAILED_LOG,
          }),
        ],
        [
          41,
          demoBuild(41, {
            state: 'succeeded',
            started_at: '2026-12-01T09:40:00.000Z',
            duration_ms: 61_530,
            parameters: {
              ALEX_APPROVAL_ID: 'apr-fixture-1',
              ALEX_CALL_ID: 'call-fixture-1',
              ALEX_REQUESTED_BY: 'ana@example.com',
              ALEX_CHANGE_ID: 'chg-fixture-1',
              ALEX_PULL_REQUEST: 'platform/network#12',
            },
          }),
        ],
      ]),
    ],
    [
      DEMO_PLAN_JOB,
      new Map([
        [11, demoBuild(11, { state: 'failed', started_at: '2026-12-01T08:00:00.000Z', log: 'Finished: FAILURE' })],
        [
          12,
          demoBuild(12, {
            started_at: '2026-12-01T08:10:00.000Z',
            duration_ms: 31_000,
            log: PLAN_LOG,
            artifacts: PLAN_ARTIFACTS,
          }),
        ],
      ]),
    ],
  ]);
  const queue = new Map<number, { job: string; number: number }>();
  let nextQueueId = 501;
  let nextBuild = 42;

  function builds(job: string): Map<number, DemoBuild> {
    jobPath(job);
    const found = jobs.get(job);
    if (found === undefined) {
      throw new ToolRefusal(
        'not_found',
        `Jenkins at ${DEMO_HOST} has no job ${job}; it has ${[...jobs.keys()].sort().join(', ')}`,
      );
    }
    return found;
  }

  function build(job: string, number: number): DemoBuild {
    const found = builds(job).get(number);
    if (found === undefined) {
      throw new ToolRefusal('not_found', `Jenkins at ${DEMO_HOST} has no build ${number} of job ${job}`);
    }
    return found;
  }

  function look(job: string, found: DemoBuild): BuildStatus {
    if (found.state === 'running' && found.inputs.length === 0) {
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
      build_url: `https://${DEMO_HOST}${jobPath(job)}/${found.number}/`,
      ...(result === undefined ? {} : { result }),
      ...(finished ? { duration_ms: found.duration_ms } : {}),
      started_at: found.started_at,
    };
  }

  function finish(found: DemoBuild, state: BuildState): void {
    found.state = state;
    found.inputs = [];
  }

  return {
    host: DEMO_HOST,

    async trigger(job, parameters) {
      const plan = job === DEMO_PLAN_JOB;
      const queueId = nextQueueId++;
      const number = nextBuild++;
      builds(job).set(
        number,
        demoBuild(number, {
          state: 'running',
          started_at: '2026-12-01T10:00:05.000Z',
          duration_ms: 57_000,
          log: plan ? PLAN_LOG : SUCCESS_LOG,
          looksLeft: 1,
          queueId,
          parameters,
          artifacts: plan ? PLAN_ARTIFACTS : {},
        }),
      );
      queue.set(queueId, { job, number });
      return queueId;
    },

    async status(job, ref) {
      if (ref.buildNumber !== undefined) {
        const status = look(job, build(job, ref.buildNumber));
        return ref.queueId === undefined ? status : { ...status, queue_id: ref.queueId };
      }
      if (ref.queueId === undefined) {
        throw new ToolRefusal('invalid_request', 'give build_number or queue_id');
      }
      builds(job);
      const item = queue.get(ref.queueId);
      if (item === undefined) {
        throw new ToolRefusal('not_found', `Jenkins at ${DEMO_HOST} no longer knows queue item ${ref.queueId}`);
      }
      if (item.job !== job) {
        throw new ToolRefusal(
          'invalid_request',
          `queue item ${ref.queueId} at ${DEMO_HOST} belongs to job ${item.job}, not ${job}`,
        );
      }
      return { ...look(job, build(job, item.number)), queue_id: ref.queueId };
    },

    async logTail(job, buildNumber, maxLines) {
      return tailOf(build(job, buildNumber).log, maxLines);
    },

    async details(job, buildNumber): Promise<BuildDetails> {
      const found = build(job, buildNumber);
      return {
        ...look(job, found),
        build_number: buildNumber,
        ...(found.queueId === undefined ? {} : { queue_id: found.queueId }),
        parameters: { ...found.parameters },
        causes: [...found.causes].sort(),
        artifacts: Object.keys(found.artifacts)
          .sort()
          .map((path) => ({ file_name: path.split('/').at(-1) ?? path, relative_path: path })),
      };
    },

    async findByParameter(job, name, value) {
      // Demo builds leave the queue at once, so only builds can match.
      const match = [...builds(job).values()]
        .sort((a, b) => b.number - a.number)
        .slice(0, RECENT_BUILDS)
        .filter((candidate) => candidate.parameters[name] === value)
        .sort((a, b) => a.number - b.number)[0];
      return match === undefined
        ? undefined
        : {
            buildNumber: match.number,
            ...(match.queueId === undefined ? {} : { queueId: match.queueId }),
            parameters: { ...match.parameters },
          };
    },

    async pendingInputs(job, buildNumber) {
      const found = build(job, buildNumber);
      return { known: true, inputs: found.state === 'running' ? [...found.inputs] : [] };
    },

    async answerInput(job, buildNumber, inputId, action) {
      const found = build(job, buildNumber);
      if (!found.inputs.some((input) => input.id === inputId)) {
        throw new ToolRefusal(
          'not_found',
          `Jenkins at ${DEMO_HOST} has no input ${inputId} waiting in build ${buildNumber}`,
        );
      }
      if (action === 'abort') {
        finish(found, 'aborted');
        return;
      }
      found.inputs = found.inputs.filter((input) => input.id !== inputId);
      found.looksLeft = 1;
    },

    async stop(job, buildNumber) {
      const found = build(job, buildNumber);
      if (found.state === 'running') {
        finish(found, 'aborted');
      }
    },

    async cancelQueued() {
      // Every demo build has left the queue: there is nothing to cancel.
    },

    async artifact(job, buildNumber, relativePath) {
      const text = build(job, buildNumber).artifacts[relativePath];
      return text === undefined ? { kind: 'missing' } : { kind: 'ok', text };
    },
  };
}
