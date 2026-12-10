// The tagging policy a change is held to: required tag keys, each with the values it may take.
import { ToolRefusal } from '@f200/alex-plugin';

export interface TagRule {
  key: string;
  /** The value must be one of these. */
  allowed?: string[];
  /** The value must match this regular expression, anchored by the policy author. */
  pattern?: string;
}

export interface TagPolicy {
  name: string;
  required: TagRule[];
}

export interface TagProblem {
  key: string;
  problem: 'missing' | 'invalid';
  /** The value the resource carries; tag values are data written by whoever tagged it. */
  value: string | null;
  expected: string;
}

/** What most teams ask of a cloud resource: an owner, a cost center to bill, its environment and data class. */
export const DEFAULT_POLICY: TagPolicy = {
  name: 'default-v1',
  required: [
    { key: 'owner', pattern: '^[a-z0-9][a-z0-9._-]*(@[a-z0-9.-]+)?$' },
    { key: 'cost-center', pattern: '^CC-[0-9]{4}$' },
    { key: 'environment', allowed: ['prod', 'staging', 'dev', 'sandbox'] },
    { key: 'data-classification', allowed: ['public', 'internal', 'confidential', 'restricted'] },
  ],
};

function expectation(rule: TagRule): string {
  if (rule.allowed !== undefined) {
    return `one of ${rule.allowed.join(', ')}`;
  }
  return rule.pattern === undefined ? 'any non-empty value' : `matches ${rule.pattern}`;
}

/** Compiles the policy once, so a pattern that is not a regular expression fails before any change is judged. */
export function compilePolicy(policy: TagPolicy): (tags: Record<string, string>) => TagProblem[] {
  const rules = policy.required.map((rule) => {
    let regex: RegExp | undefined;
    if (rule.pattern !== undefined) {
      try {
        regex = new RegExp(rule.pattern, 'u');
      } catch {
        throw new ToolRefusal(
          'invalid_request',
          `policy ${policy.name}: the pattern of tag ${rule.key} is not a regular expression`,
        );
      }
    }
    return { rule, regex, expected: expectation(rule) };
  });
  return (tags) => {
    const problems: TagProblem[] = [];
    for (const { rule, regex, expected } of rules) {
      const value = Object.hasOwn(tags, rule.key) ? tags[rule.key] : undefined;
      if (value === undefined || value.trim() === '') {
        problems.push({ key: rule.key, problem: 'missing', value: value ?? null, expected });
        continue;
      }
      const allowed = rule.allowed === undefined || rule.allowed.includes(value);
      const matches = regex === undefined || regex.test(value);
      if (!allowed || !matches) {
        problems.push({ key: rule.key, problem: 'invalid', value, expected });
      }
    }
    return problems.sort((a, b) => a.key.localeCompare(b.key, 'en'));
  };
}

export function describeProblems(problems: TagProblem[]): string {
  return problems
    .map((p) =>
      p.problem === 'missing' ? `${p.key} missing` : `${p.key}=${JSON.stringify(p.value)} not ${p.expected}`,
    )
    .join('; ');
}
