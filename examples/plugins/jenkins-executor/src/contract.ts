// The executor contract beyond trigger, status and log: plan start, apply start, result, abort, input answer.
import { requireApproval, ToolRefusal, type ToolContext } from '@f200/alex-plugin';
import { z } from 'zod';

import { INPUT_ACTIONS, jobFullName, type BuildDetails, type BuildStatus, type Jenkins } from './jenkins.ts';
import {
  findArtifact,
  planDigest,
  planSummary,
  PLAN_UNKNOWN_REASONS,
  type ArtifactRead,
  type PlanSummary,
  type PlanUnknownReason,
} from './plan.ts';
import {
  branch,
  changeId,
  inputFields,
  inputsOf,
  job,
  MAX_WAIT_SECONDS,
  observe,
  parameters,
  projectDir,
  pullRequest,
  source,
  startBuild,
  startFields,
  statusFields,
  waitForStart,
  workspace,
} from './start.ts';

export const CONFIG_PLAN_FILE = 'JENKINS_PLAN_FILE';
export const CONFIG_PLAN_JSON = 'JENKINS_PLAN_JSON';
export const DEFAULT_PLAN_FILE = 'tfplan';
export const DEFAULT_PLAN_JSON = 'tfplan.json';
/** The base64 copy of the plan file, read in preference to it: ctx.http returns text, not bytes. */
export const BASE64_SUFFIX = '.b64';

export const MAX_PLAN_BYTES = 16 * 1024 * 1024;
/** Base64 is 4/3 of the bytes, plus a line break every 76 characters. */
export const MAX_PLAN_BASE64_BYTES = Math.ceil((MAX_PLAN_BYTES * 4) / 3 / 76) * 77;
export const MAX_PLAN_JSON_BYTES = 32 * 1024 * 1024;

const buildNumber = z.number().int().min(1);
const digest = z
  .string()
  .regex(/^[0-9a-fA-F]{64}$/)
  .describe('Lowercase hex SHA-256 of the plan file, as jenkins_build_result returned it for the plan build.');

const artifactList = z
  .array(z.object({ file_name: z.string(), relative_path: z.string() }))
  .describe('Artifacts of the build, sorted by relative path.');

const planSummaryShape = z
  .object({
    add: z.number().int(),
    change: z.number().int(),
    destroy: z.number().int(),
    replace: z.number().int(),
    no_op: z.number().int(),
    read: z.number().int(),
    other: z.number().int().describe('Actions the plugin does not recognise; counted as changes.'),
    resources: z.number().int(),
    has_changes: z.boolean(),
  })
  .describe('Counted from resource_changes[].change.actions of the plan JSON; delete+create is replace.');

const planFields = {
  plan_file: z.string().describe('Name of the plan file artifact (JENKINS_PLAN_FILE).'),
  plan_json: z.string().describe('Name of the plan JSON artifact (JENKINS_PLAN_JSON).'),
  plan_digest: z.string().optional().describe('SHA-256 of the plan file bytes; absent when it could not be computed.'),
  plan_summary: planSummaryShape.optional(),
  plan_missing: z.array(z.string()).describe('Plan artifacts the build does not have, sorted.'),
  plan_unknown: z
    .array(z.object({ artifact: z.string(), reason: z.enum(PLAN_UNKNOWN_REASONS) }))
    .describe('Plan artifacts that exist but gave no answer, and why, sorted.'),
  plan_complete: z.boolean().describe('True only when both plan_digest and plan_summary were computed.'),
};

export interface PlanRead {
  plan_file: string;
  plan_json: string;
  plan_digest?: string;
  plan_summary?: PlanSummary;
  plan_missing: string[];
  plan_unknown: { artifact: string; reason: PlanUnknownReason }[];
  plan_complete: boolean;
}

/** Reads the plan artifacts of a build and computes its digest and summary; never guesses either. */
export async function readPlan(ctx: ToolContext, jenkins: Jenkins, fullName: string, build: BuildDetails) {
  const planFile = ctx.config.string(CONFIG_PLAN_FILE);
  const planJson = ctx.config.string(CONFIG_PLAN_JSON);
  const missing: string[] = [];
  const unknown: PlanRead['plan_unknown'] = [];
  const read = async (name: string, maxBytes: number): Promise<ArtifactRead | undefined> => {
    const artifact = findArtifact(build.artifacts, name);
    if (artifact === 'missing') {
      return { kind: 'missing' };
    }
    if (artifact === 'ambiguous') {
      unknown.push({ artifact: name, reason: 'ambiguous' });
      return undefined;
    }
    return jenkins.artifact(fullName, build.build_number, artifact.relative_path, maxBytes);
  };

  let digestValue: string | undefined;
  const base64Name = `${planFile}${BASE64_SUFFIX}`;
  let file = await read(base64Name, MAX_PLAN_BASE64_BYTES);
  let fileName = base64Name;
  if (file?.kind === 'missing') {
    file = await read(planFile, MAX_PLAN_BYTES);
    fileName = planFile;
  }
  if (file?.kind === 'missing') {
    missing.push(planFile);
  } else if (file !== undefined) {
    const answer = planDigest(file, fileName === base64Name);
    if ('digest' in answer) {
      digestValue = answer.digest;
    } else {
      unknown.push({ artifact: fileName, reason: answer.unknown });
    }
  }

  let summary: PlanSummary | undefined;
  const json = await read(planJson, MAX_PLAN_JSON_BYTES);
  if (json?.kind === 'missing') {
    missing.push(planJson);
  } else if (json?.kind === 'ok') {
    const answer = planSummary(json.text);
    if (typeof answer === 'string') {
      unknown.push({ artifact: planJson, reason: answer });
    } else {
      summary = answer;
    }
  } else if (json !== undefined) {
    unknown.push({ artifact: planJson, reason: json.kind });
  }

  const plan: PlanRead = {
    plan_file: planFile,
    plan_json: planJson,
    ...(digestValue === undefined ? {} : { plan_digest: digestValue }),
    ...(summary === undefined ? {} : { plan_summary: summary }),
    plan_missing: missing.sort(),
    plan_unknown: unknown.sort((a, b) => (a.artifact < b.artifact ? -1 : a.artifact > b.artifact ? 1 : 0)),
    plan_complete: digestValue !== undefined && summary !== undefined,
  };
  return plan;
}

/** The mapping of a build back to the change, read from the build's own parameters. */
function mappingOf(build: BuildDetails) {
  const p = build.parameters;
  const pick = (name: string, as: string) => (p[name] === undefined || p[name] === '' ? {} : { [as]: p[name] });
  const planBuild = Number(p['ALEX_PLAN_BUILD']);
  return {
    ...pick('ALEX_REQUESTED_BY', 'requested_by'),
    ...pick('ALEX_APPROVAL_ID', 'approval_id'),
    ...pick('ALEX_CALL_ID', 'call_id'),
    ...pick('ALEX_CHANGE_ID', 'change_id'),
    ...pick('ALEX_PULL_REQUEST', 'pull_request'),
    ...pick('ALEX_PROJECT_DIR', 'project_dir'),
    ...pick('ALEX_WORKSPACE', 'workspace'),
    ...pick('ALEX_STAGE', 'stage'),
    causes: build.causes,
    ...(p['ALEX_PLAN_DIGEST'] === undefined || p['ALEX_PLAN_DIGEST'] === ''
      ? {}
      : {
          applies_plan: {
            digest: p['ALEX_PLAN_DIGEST'],
            ...(p['ALEX_PLAN_JOB'] === undefined ? {} : { job: p['ALEX_PLAN_JOB'] }),
            ...(Number.isInteger(planBuild) && planBuild > 0 ? { build_number: planBuild } : {}),
          },
        }),
  };
}

export const planStartIn = z.object({
  job,
  branch,
  parameters,
  change_id: changeId,
  pull_request: pullRequest,
  project_dir: projectDir,
  workspace,
  wait_for_start_seconds: waitForStart,
});

export const applyStartIn = z.object({
  job,
  branch,
  plan_job: job.describe('The plan job whose build made the plan, folder/job.'),
  plan_branch: branch,
  plan_build_number: buildNumber.describe('The plan build whose plan file is applied.'),
  plan_digest: digest,
  parameters,
  change_id: changeId,
  pull_request: pullRequest,
  project_dir: projectDir,
  workspace,
  wait_for_start_seconds: waitForStart,
});

export const resultIn = z.object({ job, branch, build_number: buildNumber });

export const abortIn = z.object({
  job,
  branch,
  build_number: buildNumber.optional(),
  queue_id: z.number().int().min(1).optional().describe('Used when build_number is not given.'),
  wait_seconds: z
    .number()
    .int()
    .min(0)
    .max(MAX_WAIT_SECONDS)
    .default(5)
    .describe('How long to wait for a running build to stop.'),
});

export const inputAnswerIn = z.object({
  job,
  branch,
  build_number: buildNumber,
  input_id: z.string().min(1).max(256).describe('Id of the pending input, as pending_inputs names it.'),
  action: z.enum(INPUT_ACTIONS).describe('proceed answers the input with its proceed button; abort rejects it.'),
});

export const planStartOut = z.object(startFields);

export const applyStartOut = z.object({
  ...startFields,
  approval_id: z.string().describe('The Alex approval the build runs for.'),
  plan_job: z.string(),
  plan_branch: z.string().optional(),
  plan_build_number: z.number().int(),
  plan_digest: z.string(),
  plan_verified: z
    .boolean()
    .describe('True when this call read the plan file and found its digest equal to plan_digest before queueing.'),
  plan_summary: planSummaryShape.optional(),
});

const mappingFields = {
  requested_by: z.string().optional().describe('ALEX_REQUESTED_BY of the build.'),
  approval_id: z.string().optional().describe('ALEX_APPROVAL_ID of the build.'),
  call_id: z.string().optional().describe('ALEX_CALL_ID of the build: the call that queued it.'),
  change_id: z.string().optional().describe('ALEX_CHANGE_ID of the build.'),
  pull_request: z.string().optional().describe('ALEX_PULL_REQUEST of the build.'),
  project_dir: z.string().optional().describe('ALEX_PROJECT_DIR of the build.'),
  workspace: z.string().optional().describe('ALEX_WORKSPACE of the build.'),
  stage: z
    .string()
    .optional()
    .describe('ALEX_STAGE of the build: plan when jenkins_plan_start queued it, apply when jenkins_apply_start did.'),
  causes: z.array(z.string()).describe('Why Jenkins says the build started, sorted.'),
  applies_plan: z
    .object({ digest: z.string(), job: z.string().optional(), build_number: z.number().int().optional() })
    .optional()
    .describe('The plan an apply build was started for, from ALEX_PLAN_DIGEST, ALEX_PLAN_JOB and ALEX_PLAN_BUILD.'),
};

export const resultOut = z.object({
  ...statusFields,
  build_number: z.number().int(),
  ...mappingFields,
  artifacts: artifactList,
  ...planFields,
  ...inputFields,
});

export const NOT_ABORTED_REASONS = [
  'already_finished',
  'still_running',
  'finished_otherwise',
  'cancel_not_confirmed',
] as const;
type NotAbortedReason = (typeof NOT_ABORTED_REASONS)[number];

export const abortOut = z.object({
  ...statusFields,
  aborted: z.boolean().describe('True when this call stopped the build or cancelled the queue item.'),
  not_aborted_reason: z
    .enum(NOT_ABORTED_REASONS)
    .optional()
    .describe(
      'already_finished: nothing to stop. still_running: stop was sent, the build had not stopped when the wait ran ' +
        'out; ask again. finished_otherwise: it finished with another result first. cancel_not_confirmed: the queue ' +
        'item is still queued after the cancel.',
    ),
  action_sent: z.enum(['stop', 'cancel', 'none']),
});

export const inputAnswerOut = z.object({
  ...statusFields,
  build_number: z.number().int(),
  input_id: z.string(),
  action: z.enum(INPUT_ACTIONS),
  answered: z.boolean().describe('True when the input no longer waits after the answer.'),
  approval_id: z.string().describe('The Alex approval of this answer.'),
  build_approval_id: z
    .string()
    .describe('ALEX_APPROVAL_ID the build was started with; empty for a build Alex did not start.'),
  ...inputFields,
});

function sameDigest(found: string | undefined, expected: string): boolean {
  return found !== undefined && found.toLowerCase() === expected;
}

export async function planStart(
  args: z.infer<typeof planStartIn>,
  ctx: ToolContext,
  jenkins: Jenkins,
  pollIntervalMs: number,
) {
  return startBuild(ctx, jenkins, { ...args, extra: { ALEX_STAGE: 'plan' } }, pollIntervalMs);
}

export async function applyStart(
  args: z.infer<typeof applyStartIn>,
  ctx: ToolContext,
  jenkins: Jenkins,
  pollIntervalMs: number,
) {
  const approvalId = requireApproval(ctx);
  const expected = args.plan_digest.toLowerCase();
  const planName = jobFullName(args.plan_job, args.plan_branch);
  let summary: PlanSummary | undefined;
  let verified = false;
  const started = await startBuild(
    ctx,
    jenkins,
    {
      ...args,
      approvalId,
      extra: {
        ALEX_STAGE: 'apply',
        ALEX_PLAN_DIGEST: expected,
        ALEX_PLAN_JOB: planName,
        ALEX_PLAN_BUILD: String(args.plan_build_number),
      },
      onReuse: (found) => {
        if (!sameDigest(found.parameters['ALEX_PLAN_DIGEST'], expected)) {
          throw new ToolRefusal(
            'invalid_request',
            `approval ${approvalId} already started ${found.buildNumber === undefined ? `queue item ${found.queueId}` : `build ${found.buildNumber}`} ` +
              `of job ${args.job} with plan digest ${found.parameters['ALEX_PLAN_DIGEST'] ?? 'none'}, not ${expected}`,
          );
        }
      },
      beforeQueue: async () => {
        const plan = await jenkins.details(planName, args.plan_build_number);
        const subject = `plan build ${args.plan_build_number} of job ${planName} at ${jenkins.host}`;
        if (plan.state !== 'succeeded') {
          throw new ToolRefusal(
            'invalid_request',
            `${subject} is ${plan.state}, not succeeded: only the plan of a successful build is applied`,
          );
        }
        const read = await readPlan(ctx, jenkins, planName, plan);
        if (read.plan_digest === undefined) {
          const why = [
            ...read.plan_missing.map((name) => `${name} missing`),
            ...read.plan_unknown.map((entry) => `${entry.artifact} ${entry.reason}`),
          ];
          throw new ToolRefusal(
            'invalid_request',
            `${subject} has no plan file whose digest can be computed (${why.join(', ')}): expected digest ${expected}`,
          );
        }
        if (read.plan_digest !== expected) {
          throw new ToolRefusal(
            'invalid_request',
            `${subject}: the plan file digest differs from the approved one: expected ${expected}, found ${read.plan_digest}`,
          );
        }
        summary = read.plan_summary;
        verified = true;
      },
    },
    pollIntervalMs,
  );
  return {
    ...started,
    approval_id: approvalId,
    plan_job: args.plan_job,
    ...(args.plan_branch === undefined ? {} : { plan_branch: args.plan_branch }),
    plan_build_number: args.plan_build_number,
    plan_digest: expected,
    plan_verified: verified,
    ...(summary === undefined ? {} : { plan_summary: summary }),
  };
}

export async function buildResult(args: z.infer<typeof resultIn>, ctx: ToolContext, jenkins: Jenkins) {
  const fullName = jobFullName(args.job, args.branch);
  const build = await jenkins.details(fullName, args.build_number);
  const plan = await readPlan(ctx, jenkins, fullName, build);
  const inputs = await inputsOf(jenkins, fullName, build);
  return {
    source: source(ctx),
    jenkins_host: jenkins.host,
    job: args.job,
    ...(args.branch === undefined ? {} : { branch: args.branch }),
    state: build.state,
    finished: build.finished,
    ok: build.ok,
    build_number: build.build_number,
    ...(build.queue_id === undefined ? {} : { queue_id: build.queue_id }),
    ...(build.build_url === undefined ? {} : { build_url: build.build_url }),
    ...(build.result === undefined ? {} : { result: build.result }),
    ...(build.duration_ms === undefined ? {} : { duration_ms: build.duration_ms }),
    ...(build.started_at === undefined ? {} : { started_at: build.started_at }),
    ...mappingOf(build),
    artifacts: build.artifacts,
    ...plan,
    ...inputs,
    checked_at: new Date().toISOString(),
    waited_seconds: 0,
  };
}

export async function buildAbort(
  args: z.infer<typeof abortIn>,
  ctx: ToolContext,
  jenkins: Jenkins,
  pollIntervalMs: number,
) {
  const fullName = jobFullName(args.job, args.branch);
  if (args.build_number === undefined && args.queue_id === undefined) {
    throw new ToolRefusal('invalid_request', 'give build_number or queue_id');
  }
  const answer = (
    seen: { status: BuildStatus },
    rest: { checked_at: string; waited_seconds: number },
    aborted: boolean,
    action: 'stop' | 'cancel' | 'none',
    reason?: NotAbortedReason,
  ) => ({
    source: source(ctx),
    jenkins_host: jenkins.host,
    job: args.job,
    ...(args.branch === undefined ? {} : { branch: args.branch }),
    ...seen.status,
    ...(args.queue_id === undefined || seen.status.queue_id !== undefined ? {} : { queue_id: args.queue_id }),
    ...rest,
    aborted,
    ...(reason === undefined ? {} : { not_aborted_reason: reason }),
    action_sent: action,
  });
  const now = () => ({ checked_at: new Date().toISOString(), waited_seconds: 0 });

  let buildNo = args.build_number;
  if (buildNo === undefined && args.queue_id !== undefined) {
    const before = await jenkins.status(fullName, { queueId: args.queue_id });
    if (before.state === 'cancelled') {
      return answer({ status: before }, now(), false, 'none', 'already_finished');
    }
    if (before.state === 'queued') {
      await jenkins.cancelQueued(args.queue_id);
      const after = await jenkins.status(fullName, { queueId: args.queue_id });
      if (after.state === 'cancelled') {
        ctx.log.info('jenkins queue item cancelled', { jenkins_host: jenkins.host, queue_id: args.queue_id });
        return answer({ status: after }, now(), true, 'cancel');
      }
      if (after.build_number === undefined) {
        return answer({ status: after }, now(), false, 'cancel', 'cancel_not_confirmed');
      }
      buildNo = after.build_number;
    } else {
      buildNo = before.build_number;
    }
  }
  if (buildNo === undefined) {
    throw new ToolRefusal('invalid_request', 'give build_number or queue_id');
  }
  const ref = { buildNumber: buildNo, ...(args.queue_id === undefined ? {} : { queueId: args.queue_id }) };
  const before = await jenkins.status(fullName, ref);
  if (before.finished) {
    return answer({ status: before }, now(), false, 'none', 'already_finished');
  }
  await jenkins.stop(fullName, buildNo);
  ctx.log.info('jenkins build stop sent', { jenkins_host: jenkins.host, job: fullName, build_number: buildNo });
  const seen = await observe(ctx, jenkins, fullName, ref, args.wait_seconds, pollIntervalMs, (s) => s.finished);
  const rest = { checked_at: seen.checked_at, waited_seconds: seen.waited_seconds };
  if (seen.status.state === 'aborted') {
    return answer(seen, rest, true, 'stop');
  }
  return answer(seen, rest, false, 'stop', seen.status.finished ? 'finished_otherwise' : 'still_running');
}

export async function inputAnswer(args: z.infer<typeof inputAnswerIn>, ctx: ToolContext, jenkins: Jenkins) {
  const approvalId = requireApproval(ctx);
  const fullName = jobFullName(args.job, args.branch);
  const subject = `build ${args.build_number} of job ${fullName} at ${jenkins.host}`;
  const build = await jenkins.details(fullName, args.build_number);
  // The answer is a change of its own: Alex approved this call (approvalId), separately from the
  // approval the build was started with. Both are reported, so the record links them.
  const buildApproval = build.parameters['ALEX_APPROVAL_ID'] ?? '';
  if (build.finished) {
    throw new ToolRefusal('invalid_request', `${subject} is ${build.state}: no input waits in a finished build`);
  }
  const before = await jenkins.pendingInputs(fullName, args.build_number);
  if (!before.known) {
    throw new ToolRefusal(
      'invalid_request',
      `${subject} has no Pipeline REST API (wfapi): the plugin cannot see its inputs, so it does not answer them`,
    );
  }
  const target = before.inputs.find((input) => input.id === args.input_id);
  if (target === undefined) {
    const waiting = before.inputs.map((input) => input.id);
    throw new ToolRefusal(
      'not_found',
      `no input ${args.input_id} waits in ${subject}; waiting: ${waiting.length === 0 ? 'none' : waiting.join(', ')}`,
    );
  }
  if (args.action === 'proceed' && target.has_parameters) {
    throw new ToolRefusal(
      'invalid_request',
      `input ${target.id} of ${subject} asks for values; the plugin answers only inputs without parameters`,
    );
  }
  await jenkins.answerInput(fullName, args.build_number, target.id, args.action);
  ctx.log.info('jenkins input answered', { jenkins_host: jenkins.host, job: fullName, input_id: target.id });
  const status = await jenkins.status(fullName, { buildNumber: args.build_number });
  const inputs = await inputsOf(jenkins, fullName, status);
  return {
    source: source(ctx),
    jenkins_host: jenkins.host,
    job: args.job,
    ...(args.branch === undefined ? {} : { branch: args.branch }),
    ...status,
    build_number: args.build_number,
    input_id: target.id,
    action: args.action,
    answered: !inputs.pending_inputs.some((input) => input.id === target.id),
    approval_id: approvalId,
    build_approval_id: buildApproval,
    ...inputs,
    checked_at: new Date().toISOString(),
    waited_seconds: 0,
  };
}
