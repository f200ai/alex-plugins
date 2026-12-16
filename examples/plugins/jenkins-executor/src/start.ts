// What every tool shares: the input fields, the status fields, waiting on Jenkins and starting a build.
import { setTimeout as sleep } from 'node:timers/promises';

import { ToolRefusal, type ToolContext } from '@f200/alex-plugin';
import { z } from 'zod';

import {
  BUILD_STATES,
  jobFullName,
  jobPath,
  type BuildRef,
  type BuildStatus,
  type Found,
  type Jenkins,
  type PendingInputs,
} from './jenkins.ts';

/** Longest wait inside one call. An MCP request times out after 60 s by default, so stay under it. */
export const MAX_WAIT_SECONDS = 50;

/** Every job parameter whose name starts with this is set by the plugin; a caller cannot give one. */
export const RESERVED_PREFIX = 'ALEX_';
/** buildWithParameters reads `cause` as the build cause, so a caller cannot give it either. */
export const CAUSE_FIELD = 'cause';

export const job = z
  .string()
  .min(1)
  .max(512)
  .describe('Jenkins job name. A job in a folder is folder/job, for example infra/terraform-apply.');

export const branch = z
  .string()
  .min(1)
  .max(255)
  .optional()
  .describe(
    'Branch of the multibranch project named by job, for example main or feature/x. Leave out for a plain job.',
  );

export const parameters = z
  .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/), z.string().max(4096))
  .default({})
  .describe(
    `Job parameters, for example the Terraform workspace and the commit of the approved plan. ` +
      `Names starting with ${RESERVED_PREFIX} and "${CAUSE_FIELD}" are set by the plugin and cannot be given.`,
  );

export const changeId = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe('Id of the change in Alex. Passed to the job as ALEX_CHANGE_ID.');

export const pullRequest = z
  .string()
  .regex(/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*#[0-9]{1,9}$/)
  .optional()
  .describe(
    'The pull request of the change, host/owner/name#number, for example github.com/platform/network#12. ' +
      'Passed as ALEX_PULL_REQUEST. In this form Alex records the build as a run of that pull request on its Changes runs page.',
  );

export const projectDir = z
  .string()
  .regex(/^[A-Za-z0-9_.\/-]{1,256}$/)
  .refine((dir) => !dir.split('/').includes('..'), 'project_dir must not contain ..')
  .optional()
  .describe('The Terraform project directory in the repository, "." when omitted. Passed as ALEX_PROJECT_DIR.');

export const workspace = z
  .string()
  .regex(/^[A-Za-z0-9_.-]{1,128}$/)
  .optional()
  .describe('The Terraform workspace, "default" when omitted. Passed as ALEX_WORKSPACE.');

export const waitForStart = z
  .number()
  .int()
  .min(0)
  .max(MAX_WAIT_SECONDS)
  .default(10)
  .describe('How long to wait for the build to leave the queue and get its number.');

export const source = (ctx: ToolContext) => (ctx.fixtures ? ('fixture' as const) : ('live' as const));

export const statusFields = {
  source: z.enum(['live', 'fixture']).describe('fixture: the built-in demo Jenkins; no build runs.'),
  jenkins_host: z.string().describe('Host of the Jenkins that was asked.'),
  job: z.string(),
  branch: z.string().optional().describe('The branch of the multibranch project, when one was named.'),
  state: z.enum(BUILD_STATES).describe('queued and running are not finished. unknown is never a success.'),
  finished: z.boolean().describe('True when Jenkins will not change the state any more.'),
  ok: z.boolean().describe('True only when the build finished with SUCCESS.'),
  queue_id: z.number().int().optional(),
  build_number: z.number().int().optional(),
  build_url: z.string().optional(),
  result: z.string().optional().describe('The raw Jenkins result, for example FAILURE.'),
  duration_ms: z.number().optional(),
  started_at: z.string().optional(),
  queue_reason: z.string().optional().describe('Why Jenkins holds the build in the queue.'),
  checked_at: z.string().describe('When Jenkins was last asked, RFC 3339.'),
  waited_seconds: z.number().describe('How long this call waited for Jenkins.'),
};

export const inputFields = {
  pending_inputs: z
    .array(
      z.object({
        id: z.string(),
        message: z.string(),
        proceed_text: z.string(),
        has_parameters: z.boolean().describe('True when the input asks for values; the plugin cannot answer it.'),
      }),
    )
    .describe('Input steps waiting for an answer, sorted by id.'),
  waiting_for_input: z.boolean().describe('True when at least one input step waits.'),
  inputs_known: z
    .boolean()
    .describe('False when Jenkins could not say (no Pipeline REST API for this build): then nothing is known to wait.'),
};

export const startFields = {
  ...statusFields,
  reused: z
    .boolean()
    .describe('True when a build or queue item of this approval already existed: nothing new was queued.'),
  start_timed_out: z
    .boolean()
    .describe('True when the build had not left the queue when the wait ran out. Not an error: see next_step.'),
  next_step: z.string().optional().describe('What to do while the build is still queued.'),
  call_id: z.string().describe("Id of this call in Alex's call log."),
  requested_by: z.string(),
  approval_id: z.string().optional().describe('The Alex approval the build runs for.'),
  change_id: z.string().optional(),
  pull_request: z.string().optional(),
  project_dir: z.string().optional(),
  workspace: z.string().optional(),
};

export interface Observed {
  status: BuildStatus;
  checked_at: string;
  waited_seconds: number;
}

/**
 * Asks Jenkins until `done` holds or `waitSeconds` have passed; the last answer is returned either way.
 * A poll interval longer than the wait does not end it early: the last question is asked at the deadline.
 */
export async function observe(
  ctx: ToolContext,
  jenkins: Jenkins,
  fullName: string,
  ref: BuildRef,
  waitSeconds: number,
  pollIntervalMs: number,
  done: (status: BuildStatus) => boolean,
): Promise<Observed> {
  const pause = ctx.fixtures ? 0 : pollIntervalMs;
  const started = performance.now();
  const deadline = started + waitSeconds * 1000;
  let current = ref;
  for (;;) {
    const answer = await jenkins.status(fullName, current);
    const now = performance.now();
    if (done(answer) || now >= deadline) {
      return {
        status: answer,
        checked_at: new Date().toISOString(),
        waited_seconds: Math.round((now - started) / 100) / 10,
      };
    }
    // Once the build has a number, ask for the build: Jenkins forgets the queue item after a few minutes.
    current = answer.build_number === undefined ? current : { ...current, buildNumber: answer.build_number };
    await sleep(Math.min(pause, deadline - now), undefined, { signal: ctx.signal });
  }
}

/** Pending inputs of a running build. A build that is queued or finished has none to answer. */
export async function inputsOf(jenkins: Jenkins, fullName: string, status: BuildStatus) {
  const inputs: PendingInputs =
    status.state === 'running' && status.build_number !== undefined
      ? await jenkins.pendingInputs(fullName, status.build_number)
      : { known: true, inputs: [] };
  return { pending_inputs: inputs.inputs, waiting_for_input: inputs.inputs.length > 0, inputs_known: inputs.known };
}

export function refuseReserved(given: Record<string, string>): void {
  const reserved = Object.keys(given)
    .filter((name) => name.startsWith(RESERVED_PREFIX) || name === CAUSE_FIELD)
    .sort();
  if (reserved.length > 0) {
    throw new ToolRefusal('invalid_request', `${reserved.join(', ')} are set by the plugin and cannot be given`);
  }
}

export interface StartRequest {
  job: string;
  branch?: string | undefined;
  parameters: Record<string, string>;
  change_id?: string | undefined;
  pull_request?: string | undefined;
  project_dir?: string | undefined;
  workspace?: string | undefined;
  wait_for_start_seconds: number;
  /** With an approval the start is idempotent on it: a build or queue item that carries it is returned. */
  approvalId?: string;
  /** More plugin parameters, all named ALEX_*. */
  extra?: Record<string, string>;
  /** Checks a build or queue item about to be reused; throws to refuse. */
  onReuse?: (found: Found) => void;
  /** Runs right before the build is queued; throws to refuse. */
  beforeQueue?: () => Promise<void>;
}

/**
 * The queue item each approval queued, per Jenkins host and job, and the start in flight for it. Two calls
 * with one approval never both queue: the second waits for the first and reuses its item. Jenkins is the
 * store that outlives the process (ALEX_APPROVAL_ID on the item and the build, found by findByParameter).
 */
const queuedByApproval = new Map<string, Found>();
const startsInFlight = new Map<string, Promise<unknown>>();

/** Forgets every remembered start: a new plugin starts with none, also when tests make several in one process. */
export function forgetStarts(): void {
  queuedByApproval.clear();
  startsInFlight.clear();
}

/** Queues a build (or finds the one this approval already queued) and waits for it to leave the queue. */
export async function startBuild(ctx: ToolContext, jenkins: Jenkins, req: StartRequest, pollIntervalMs: number) {
  refuseReserved(req.parameters);
  const fullName = jobFullName(req.job, req.branch);
  jobPath(fullName);
  if (req.approvalId === undefined) {
    return startOnce(ctx, jenkins, req, fullName, pollIntervalMs, undefined);
  }

  const key = `${jenkins.host}\n${fullName}\n${req.approvalId}`;
  for (let running = startsInFlight.get(key); running !== undefined; running = startsInFlight.get(key)) {
    await running.catch(() => undefined);
  }
  const started = startOnce(ctx, jenkins, req, fullName, pollIntervalMs, key);
  startsInFlight.set(key, started);
  try {
    return await started;
  } finally {
    startsInFlight.delete(key);
  }
}

async function startOnce(
  ctx: ToolContext,
  jenkins: Jenkins,
  req: StartRequest,
  fullName: string,
  pollIntervalMs: number,
  key: string | undefined,
) {
  const requestedBy = ctx.caller.email ?? ctx.caller.sub;
  const remembered = key === undefined ? undefined : queuedByApproval.get(key);
  const found =
    req.approvalId === undefined
      ? undefined
      : ((await jenkins.findByParameter(fullName, 'ALEX_APPROVAL_ID', req.approvalId)) ?? remembered);
  let ref: BuildRef;
  if (found !== undefined) {
    req.onReuse?.(found);
    ref = {
      ...(found.buildNumber === undefined ? {} : { buildNumber: found.buildNumber }),
      ...(found.queueId === undefined ? {} : { queueId: found.queueId }),
    };
    ctx.log.info('jenkins build reused', { jenkins_host: jenkins.host, job: fullName, ...ref });
  } else {
    await req.beforeQueue?.();
    const parameters = {
      ...req.parameters,
      ...req.extra,
      ...(req.approvalId === undefined ? {} : { ALEX_APPROVAL_ID: req.approvalId }),
      ALEX_CALL_ID: ctx.callId,
      ALEX_REQUESTED_BY: requestedBy,
      ...(req.change_id === undefined ? {} : { ALEX_CHANGE_ID: req.change_id }),
      ...(req.pull_request === undefined ? {} : { ALEX_PULL_REQUEST: req.pull_request }),
      ...(req.project_dir === undefined ? {} : { ALEX_PROJECT_DIR: req.project_dir }),
      ...(req.workspace === undefined ? {} : { ALEX_WORKSPACE: req.workspace }),
    };
    const queueId = await jenkins.trigger(
      fullName,
      parameters,
      `Requested in Alex by ${requestedBy}` + (req.approvalId === undefined ? '' : `, approval ${req.approvalId}`),
    );
    if (key !== undefined) {
      queuedByApproval.set(key, { queueId, parameters });
    }
    ref = { queueId };
    ctx.log.info('jenkins build queued', { jenkins_host: jenkins.host, job: fullName, queue_id: queueId });
  }

  const seen = await observe(
    ctx,
    jenkins,
    fullName,
    ref,
    req.wait_for_start_seconds,
    pollIntervalMs,
    (answer) => answer.state !== 'queued',
  );
  const queueId = ref.queueId ?? seen.status.queue_id;
  const timedOut = seen.status.state === 'queued';
  return {
    source: source(ctx),
    jenkins_host: jenkins.host,
    job: req.job,
    ...(req.branch === undefined ? {} : { branch: req.branch }),
    ...seen.status,
    ...(queueId === undefined ? {} : { queue_id: queueId }),
    checked_at: seen.checked_at,
    waited_seconds: seen.waited_seconds,
    reused: found !== undefined,
    start_timed_out: timedOut,
    ...(timedOut
      ? {
          next_step:
            `The build has not left the Jenkins queue after ${seen.waited_seconds} s. Ask again with ` +
            `jenkins_build_status and queue_id ${queueId}, or cancel it with jenkins_build_abort and queue_id ${queueId}.`,
        }
      : {}),
    call_id: ctx.callId,
    requested_by: requestedBy,
    ...(req.approvalId === undefined ? {} : { approval_id: req.approvalId }),
    ...(req.change_id === undefined ? {} : { change_id: req.change_id }),
    ...(req.pull_request === undefined ? {} : { pull_request: req.pull_request }),
    ...(req.project_dir === undefined ? {} : { project_dir: req.project_dir }),
    ...(req.workspace === undefined ? {} : { workspace: req.workspace }),
  };
}
