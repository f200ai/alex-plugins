// The plan a build archived, computed in code: the SHA-256 of the plan file and the counts of its changes.
import { createHash } from 'node:crypto';

/** What the plugin could read of an artifact. ctx.http returns a body as text (UTF-8), never as bytes. */
export type ArtifactRead =
  | { kind: 'ok'; text: string; declaredBytes?: number }
  | { kind: 'missing' }
  | { kind: 'too_large' }
  | { kind: 'redirected' };

export interface Artifact {
  file_name: string;
  relative_path: string;
}

/** Why a plan artifact that exists gave no answer. */
export const PLAN_UNKNOWN_REASONS = [
  'too_large',
  'redirected',
  'ambiguous',
  'not_exact_bytes',
  'not_base64',
  'not_json',
  'not_a_plan',
] as const;
export type PlanUnknownReason = (typeof PLAN_UNKNOWN_REASONS)[number];

export interface PlanSummary {
  add: number;
  change: number;
  destroy: number;
  /** delete then create, or create then delete. */
  replace: number;
  no_op: number;
  read: number;
  /** Actions this plugin does not recognise (forget, for one). Counted as changes: unknown is never "nothing". */
  other: number;
  resources: number;
  has_changes: boolean;
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * The exact bytes behind a body ctx.http decoded as UTF-8, or undefined when they cannot be recovered: the
 * decoder replaced a byte sequence that is not UTF-8 (U+FFFD), or Content-Length disagrees. A UTF-8 BOM the
 * decoder dropped is put back when Content-Length shows it; without Content-Length a dropped BOM is not seen.
 */
export function exactBytes(text: string, declaredBytes?: number): Buffer | undefined {
  if (text.includes('�')) {
    return undefined;
  }
  const bytes = Buffer.from(text, 'utf8');
  if (declaredBytes === undefined || declaredBytes === bytes.byteLength) {
    return bytes;
  }
  return declaredBytes === bytes.byteLength + UTF8_BOM.byteLength ? Buffer.concat([UTF8_BOM, bytes]) : undefined;
}

/** Strict base64 (line breaks allowed, as `base64` writes them). Undefined when the text is not base64. */
export function base64Bytes(text: string): Buffer | undefined {
  const compact = text.replace(/\r?\n/g, '');
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    return undefined;
  }
  return Buffer.from(compact, 'base64');
}

/** The artifact `name` names: the one with that relative path, else the only one with that file name. */
export function findArtifact(artifacts: readonly Artifact[], name: string): Artifact | 'missing' | 'ambiguous' {
  const exact = artifacts.find((artifact) => artifact.relative_path === name);
  if (exact !== undefined) {
    return exact;
  }
  const byName = artifacts.filter((artifact) => artifact.file_name === name);
  if (byName.length === 0) {
    return 'missing';
  }
  return byName.length === 1 && byName[0] !== undefined ? byName[0] : 'ambiguous';
}

/** The plan file's digest from what was read: the base64 copy decoded, or the file itself when exact. */
export function planDigest(read: ArtifactRead, base64: boolean): { digest: string } | { unknown: PlanUnknownReason } {
  if (read.kind === 'too_large' || read.kind === 'redirected') {
    return { unknown: read.kind };
  }
  if (read.kind === 'missing') {
    throw new Error('planDigest of a missing artifact');
  }
  const bytes = base64 ? base64Bytes(read.text) : exactBytes(read.text, read.declaredBytes);
  if (bytes === undefined) {
    return { unknown: base64 ? 'not_base64' : 'not_exact_bytes' };
  }
  return { digest: sha256Hex(bytes) };
}

/** Counts `resource_changes[].change.actions` of `terraform show -json`, or names why it could not. */
export function planSummary(text: string): PlanSummary | 'not_json' | 'not_a_plan' {
  let plan: unknown;
  try {
    plan = JSON.parse(text);
  } catch {
    return 'not_json';
  }
  if (typeof plan !== 'object' || plan === null || Array.isArray(plan)) {
    return 'not_a_plan';
  }
  const record = plan as Record<string, unknown>;
  // Terraform leaves resource_changes out when nothing changes; format_version says it is a plan at all.
  if (typeof record['format_version'] !== 'string') {
    return 'not_a_plan';
  }
  const changes = record['resource_changes'] ?? [];
  if (!Array.isArray(changes)) {
    return 'not_a_plan';
  }
  const summary: PlanSummary = {
    add: 0,
    change: 0,
    destroy: 0,
    replace: 0,
    no_op: 0,
    read: 0,
    other: 0,
    resources: changes.length,
    has_changes: false,
  };
  for (const entry of changes) {
    const change =
      typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>)['change'] : undefined;
    const raw =
      typeof change === 'object' && change !== null ? (change as Record<string, unknown>)['actions'] : undefined;
    const actions = Array.isArray(raw)
      ? raw
          .filter((action) => typeof action === 'string')
          .sort()
          .join(',')
      : '';
    switch (actions) {
      case 'create':
        summary.add += 1;
        break;
      case 'update':
        summary.change += 1;
        break;
      case 'delete':
        summary.destroy += 1;
        break;
      case 'create,delete':
        summary.replace += 1;
        break;
      case 'no-op':
        summary.no_op += 1;
        break;
      case 'read':
        summary.read += 1;
        break;
      default:
        summary.other += 1;
    }
  }
  summary.has_changes = summary.add + summary.change + summary.destroy + summary.replace + summary.other > 0;
  return summary;
}
