import type { Caller } from './caller.ts';

/**
 * The stable reason codes of a refusal. Alex and tests match on the code, never on the message.
 *
 * - `approval_required`: a change ran without an approval in the caller token.
 * - `group_required`: the caller is in none of the groups the tool asks for.
 * - `egress_denied`: ctx.http was asked for a host outside `egress`, or for plain http.
 * - `upstream_status`: the upstream answered with an error status after the retries.
 * - `upstream_unreachable`: the upstream could not be reached after the retries.
 * - `response_too_large`: an upstream response passed the size cap.
 * - `timeout`: the call ran past the tool's timeout.
 * - `not_ready`: a required secret or setting is unset or invalid; the message names it.
 * - `no_fixture`: fixture mode is on and the tool has no fixture.
 * - `invalid_request`: the arguments are well formed but cannot be served.
 * - `not_found`: the thing the arguments name does not exist upstream.
 */
export const REFUSAL_REASONS = [
  'approval_required',
  'group_required',
  'egress_denied',
  'upstream_status',
  'upstream_unreachable',
  'response_too_large',
  'timeout',
  'not_ready',
  'no_fixture',
  'invalid_request',
  'not_found',
] as const;
export type RefusalReason = (typeof REFUSAL_REASONS)[number];

/** `_meta` key of an error result that is a refusal. Its value is `{ reason }`. */
export const REFUSAL_META_KEY = 'ai.f200.alex/refusal';

/**
 * A deliberate "no" from a tool: the caller gets an error result with this message and a stable
 * `reason`. Anything else a handler throws is a crash: logged with the call id, answered with a generic
 * message that carries neither the error text nor the arguments.
 */
export class ToolRefusal extends Error {
  readonly reason: RefusalReason;

  constructor(reason: RefusalReason, message: string) {
    super(message);
    this.name = 'ToolRefusal';
    this.reason = reason;
  }
}

/** Refuses unless the call ran through an approval in Alex. Use it at the top of a change tool. */
export function requireApproval(ctx: { caller: Caller }): string {
  const approvalId = ctx.caller.approvalId;
  if (approvalId === undefined || approvalId === '') {
    throw new ToolRefusal('approval_required', 'this call changes something and needs an approval in Alex');
  }
  return approvalId;
}

/** Refuses unless the caller is in at least one of `groups`. Returns the first matching group. */
export function requireGroup(ctx: { caller: Caller }, ...groups: string[]): string {
  const match = groups.find((group) => ctx.caller.groups.includes(group));
  if (match === undefined) {
    throw new ToolRefusal('group_required', `the caller is in none of the groups ${[...groups].sort().join(', ')}`);
  }
  return match;
}
