// The verdict on each change made outside code, from the tagging policy and the exception register.

import { describeProblems, type TagProblem } from './policy.ts';
import { globMatcher, type Register, type RegisterEntry } from './register.ts';

export interface Change {
  resource: string;
  resource_type: string;
  account: string;
  region: string;
  who: string;
  when: string;
  tags: Record<string, string>;
}

/** In the order a reader acts on them: real drift first, sanctioned last. */
export const VERDICTS = [
  'real_drift',
  'expired_exception',
  'unknown',
  'policy_violation',
  'sanctioned_exception',
] as const;
export type Verdict = (typeof VERDICTS)[number];

/** Verdicts that make `ok` false. A policy violation on a sanctioned resource is reported, not blocking. */
export const NOT_OK: readonly Verdict[] = ['real_drift', 'expired_exception', 'unknown'];

export interface ExceptionRef {
  id: string;
  owner: string;
  reason: string;
  expires: string;
  resource_pattern: string;
}

export interface Judged extends Change {
  verdict: Verdict;
  reason: string;
  exception: ExceptionRef | null;
  tag_problems: TagProblem[];
}

function ref(entry: RegisterEntry): ExceptionRef {
  return {
    id: entry.id,
    owner: entry.owner,
    reason: entry.reason,
    expires: entry.expires,
    resource_pattern: entry.resource_pattern,
  };
}

function judgeOne(
  change: Change,
  tagProblems: TagProblem[],
  register: Register | { error: string },
  matchers: Map<RegisterEntry, (resource: string) => boolean>,
  asOf: number,
): Omit<Judged, keyof Change> {
  const tags = tagProblems.length === 0 ? '' : `; tags: ${describeProblems(tagProblems)}`;
  if ('error' in register) {
    return {
      verdict: 'unknown',
      reason: `could not check the exception register: ${register.error}${tags}`,
      exception: null,
      tag_problems: tagProblems,
    };
  }
  const matching = register.entries.filter(
    (entry) =>
      (entry.account === null || entry.account === change.account) && matchers.get(entry)?.(change.resource) === true,
  );
  // Of several live entries the one that lasts longest decides; ties go to the lower id (entries are sorted by id).
  const live = matching
    .filter((entry) => entry.expiresAt > asOf)
    .sort((a, b) => b.expiresAt - a.expiresAt)
    .at(0);
  if (live !== undefined) {
    if (tagProblems.length > 0) {
      return {
        verdict: 'policy_violation',
        reason: `exception ${live.id} until ${live.expires} covers the change, but the tags break the policy: ${describeProblems(tagProblems)}`,
        exception: ref(live),
        tag_problems: tagProblems,
      };
    }
    return {
      verdict: 'sanctioned_exception',
      reason: `exception ${live.id} (owner ${live.owner}) covers it until ${live.expires}`,
      exception: ref(live),
      tag_problems: tagProblems,
    };
  }
  const undated = matching.find((entry) => Number.isNaN(entry.expiresAt));
  if (undated !== undefined) {
    return {
      verdict: 'unknown',
      reason: `exception ${undated.id} matches, but its expiry ${JSON.stringify(undated.expires)} is not a date${tags}`,
      exception: ref(undated),
      tag_problems: tagProblems,
    };
  }
  const expired = [...matching].sort((a, b) => b.expiresAt - a.expiresAt).at(0);
  if (expired !== undefined) {
    return {
      verdict: 'expired_exception',
      reason: `exception ${expired.id} (owner ${expired.owner}) expired at ${expired.expires}${tags}`,
      exception: ref(expired),
      tag_problems: tagProblems,
    };
  }
  return {
    verdict: 'real_drift',
    reason: `no exception in the register covers it${tags}`,
    exception: null,
    tag_problems: tagProblems,
  };
}

const rank = (verdict: Verdict) => VERDICTS.indexOf(verdict);

/** Sorted by verdict (real drift first), then account, region, resource, time and who. */
export function sortJudged(judged: Judged[]): Judged[] {
  const by = (a: string, b: string) => a.localeCompare(b, 'en');
  return [...judged].sort(
    (a, b) =>
      rank(a.verdict) - rank(b.verdict) ||
      by(a.account, b.account) ||
      by(a.region, b.region) ||
      by(a.resource, b.resource) ||
      by(a.when, b.when) ||
      by(a.who, b.who),
  );
}

export function triage(
  changes: Change[],
  checkTags: (tags: Record<string, string>) => TagProblem[],
  register: Register | { error: string },
  asOf: number,
): Judged[] {
  const matchers = new Map<RegisterEntry, (resource: string) => boolean>();
  if (!('error' in register)) {
    for (const entry of register.entries) {
      matchers.set(entry, globMatcher(entry.resource_pattern));
    }
  }
  return sortJudged(
    changes.map((change) => ({ ...change, ...judgeOne(change, checkTags(change.tags), register, matchers, asOf) })),
  );
}

export function countVerdicts(judged: Judged[]): Record<Verdict, number> {
  const counts = Object.fromEntries(VERDICTS.map((verdict) => [verdict, 0])) as Record<Verdict, number>;
  for (const item of judged) {
    counts[item.verdict] += 1;
  }
  return counts;
}
