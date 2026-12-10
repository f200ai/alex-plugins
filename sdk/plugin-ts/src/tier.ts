export const TIERS = ['read', 'change', 'destructive'] as const;

/**
 * What a tool does to the world. The author's claim; Alex still classifies the tool itself.
 * read: no side effects. change: a change that can be undone. destructive: cannot be undone, or data loss.
 */
export type Tier = (typeof TIERS)[number];

export interface TierAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
}

const ANNOTATIONS: Record<Tier, TierAnnotations> = {
  read: { readOnlyHint: true, destructiveHint: false },
  change: { readOnlyHint: false, destructiveHint: false },
  destructive: { readOnlyHint: false, destructiveHint: true },
};

export function isTier(value: unknown): value is Tier {
  return typeof value === 'string' && (TIERS as readonly string[]).includes(value);
}

/** MCP tool annotations for a tier. Both hints are always set, so a client never falls back to a default. */
export function annotationsForTier(tier: Tier): TierAnnotations {
  if (!isTier(tier)) {
    throw new TypeError(`tier must be one of ${TIERS.join(', ')}`);
  }
  return { ...ANNOTATIONS[tier] };
}
