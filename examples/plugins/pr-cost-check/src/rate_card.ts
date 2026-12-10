// The internal rate card and the arithmetic of pricing one resource of a plan against it.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

import { z } from 'zod';

export const ACTIONS = ['add', 'change', 'destroy'] as const;
export type Action = (typeof ACTIONS)[number];

export const attributes = z
  .record(z.string().min(1).max(128), z.union([z.string().max(256), z.number(), z.boolean()]))
  .refine((record) => Object.keys(record).length <= 64, 'at most 64 attributes');
export type Attributes = z.infer<typeof attributes>;

export const planResource = z.object({
  address: z.string().min(1).max(512).describe('Terraform address, for example module.db.aws_db_instance.main.'),
  type: z.string().min(1).max(128).describe('Resource type, for example aws_db_instance.'),
  action: z.enum(ACTIONS),
  size: attributes
    .default({})
    .describe('Size attributes after the change; for destroy, the attributes of what is destroyed.'),
  previous_size: attributes.optional().describe('Size attributes before the change. Needed for action change.'),
});
export type PlanResource = z.infer<typeof planResource>;

const component = z
  .object({
    name: z.string().min(1),
    unit: z.enum(['hour', 'month', 'gb_month']),
    price: z.number().nonnegative().optional(),
    by: z.string().min(1).optional(),
    prices: z.record(z.string(), z.number().nonnegative()).optional(),
    quantity: z.string().min(1).optional(),
    factors: z.record(z.string(), z.record(z.string(), z.number().nonnegative())).optional(),
  })
  .refine((c) => (c.price === undefined) !== (c.by === undefined || c.prices === undefined), {
    message: 'a component has either price, or by together with prices',
  });

export const rateCardSchema = z.object({
  version: z.string().min(1),
  currency: z.string().regex(/^[A-Z]{3}$/),
  hours_per_month: z.number().positive(),
  resources: z.record(z.string(), z.object({ components: z.array(component).min(1) })),
});
export type RateCard = z.infer<typeof rateCardSchema>;

export interface LoadedRateCard {
  card: RateCard;
  /** `default` for the card shipped with the plugin, otherwise `file:<name>`. */
  source: string;
}

const DEFAULT_FILE = new URL('./rate_card.default.json', import.meta.url);

/** Reads and checks a rate card; `file` undefined means the default card. Throws naming every problem. */
export function loadRateCard(file?: string): LoadedRateCard {
  const source = file === undefined ? 'default' : `file:${basename(file)}`;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file ?? DEFAULT_FILE, 'utf8'));
  } catch (err) {
    throw new Error(`rate card ${source} cannot be read as JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = rateCardSchema.safeParse(raw);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
    throw new Error(`rate card ${source} is invalid: ${problems.sort().join('; ')}`);
  }
  return { card: parsed.data, source };
}

export type Priced = { monthly: number } | { reason: string };

function numberOf(value: string | number | boolean | undefined): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === 'string' && /^[0-9]+(\.[0-9]+)?$/.test(value)) {
    return Number(value);
  }
  return undefined;
}

/** The monthly cost of one resource of `type` with `size`, or the reason it has none. */
export function monthlyCost(card: RateCard, type: string, size: Attributes): Priced {
  const entry = card.resources[type];
  if (entry === undefined) {
    return { reason: `no rate for ${type} in rate card ${card.version}` };
  }
  let monthly = 0;
  for (const c of entry.components) {
    let unitPrice = c.price;
    if (unitPrice === undefined) {
      const key = c.by === undefined ? undefined : size[c.by];
      if (key === undefined) {
        return { reason: `${type} ${c.name}: attribute ${c.by} is not given` };
      }
      unitPrice = c.prices?.[String(key)];
      if (unitPrice === undefined) {
        return { reason: `${type} ${c.name}: no rate for ${c.by}=${String(key)} in rate card ${card.version}` };
      }
    }
    let quantity = 1;
    if (c.quantity !== undefined) {
      const q = numberOf(size[c.quantity]);
      if (q === undefined) {
        return { reason: `${type} ${c.name}: attribute ${c.quantity} is not a non-negative number` };
      }
      quantity = q;
    }
    let factor = 1;
    for (const [attribute, table] of Object.entries(c.factors ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
      const value = size[attribute];
      if (value === undefined) {
        continue;
      }
      const f = table[String(value)];
      if (f === undefined) {
        return { reason: `${type} ${c.name}: no factor for ${attribute}=${String(value)}` };
      }
      factor *= f;
    }
    monthly += unitPrice * quantity * factor * (c.unit === 'hour' ? card.hours_per_month : 1);
  }
  return { monthly };
}

/** The change of monthly cost one planned resource brings, or the reason it cannot be priced. */
export function monthlyDelta(card: RateCard, resource: PlanResource): Priced {
  if (resource.action === 'change' && resource.previous_size === undefined) {
    return { reason: 'action change without previous_size' };
  }
  const after = monthlyCost(card, resource.type, resource.size);
  if ('reason' in after) {
    return after;
  }
  if (resource.action === 'add') {
    return after;
  }
  if (resource.action === 'destroy') {
    return { monthly: -after.monthly };
  }
  const before = monthlyCost(card, resource.type, resource.previous_size ?? {});
  if ('reason' in before) {
    return { reason: `previous_size: ${before.reason}` };
  }
  return { monthly: after.monthly - before.monthly };
}

export function round2(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}
