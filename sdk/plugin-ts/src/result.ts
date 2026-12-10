import { z } from 'zod';

/** One item that did not pass, or whose state is not known, with the reason. */
export interface VerdictItem {
  id: string;
  reason: string;
}

export interface VerdictInput {
  /** What the verdict is about, for example `orders of store 12`. */
  subject: string;
  passed: readonly string[];
  failed: readonly VerdictItem[];
  /** Items whose state could not be read. They count as not ok. */
  unknown: readonly VerdictItem[];
}

export interface Verdict {
  subject: string;
  /** True only when nothing failed and nothing is unknown. */
  ok: boolean;
  counts: { passed: number; failed: number; unknown: number; total: number };
  passed: string[];
  failed: VerdictItem[];
  unknown: VerdictItem[];
}

const byId = (a: VerdictItem, b: VerdictItem) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** A computed verdict: `ok` from the partitions, counts, and every partition sorted by id. */
export function verdict(input: VerdictInput): Verdict {
  const passed = [...input.passed].sort();
  const failed = [...input.failed].sort(byId);
  const unknown = [...input.unknown].sort(byId);
  return {
    subject: input.subject,
    ok: failed.length === 0 && unknown.length === 0,
    counts: {
      passed: passed.length,
      failed: failed.length,
      unknown: unknown.length,
      total: passed.length + failed.length + unknown.length,
    },
    passed,
    failed,
    unknown,
  };
}

const verdictItem = z.object({ id: z.string(), reason: z.string() });

/** The output schema of a verdict, for a tool's `output`: `output: z.object({ ...verdictShape })`. */
export const verdictShape = {
  subject: z.string(),
  ok: z.boolean(),
  counts: z.object({ passed: z.number(), failed: z.number(), unknown: z.number(), total: z.number() }),
  passed: z.array(z.string()),
  failed: z.array(verdictItem),
  unknown: z.array(verdictItem),
};

export interface EnvelopeInput {
  /** What the result is about. */
  subject: string;
  /** Where the data came from, for example the upstream host. `fixture` in fixture mode. */
  source: string;
  /** When the source observed the data. Defaults to now. */
  observedAt?: Date;
  /** False when the result is partial, for example a pagination cap was hit. */
  complete: boolean;
}

export interface Envelope {
  subject: string;
  source: string;
  observed_at: string;
  age_seconds: number;
  complete: boolean;
}

/** The fields every result carries so its reader never guesses them: subject, source, age and completeness. */
export function envelope(input: EnvelopeInput, now: Date = new Date()): Envelope {
  const observed = input.observedAt ?? now;
  return {
    subject: input.subject,
    source: input.source,
    observed_at: observed.toISOString(),
    age_seconds: Math.max(0, Math.floor((now.getTime() - observed.getTime()) / 1000)),
    complete: input.complete,
  };
}

/** The output schema of an envelope: `output: z.object({ ...envelopeShape, items: ... })`. */
export const envelopeShape = {
  subject: z.string(),
  source: z.string(),
  observed_at: z.string(),
  age_seconds: z.number(),
  complete: z.boolean(),
};
