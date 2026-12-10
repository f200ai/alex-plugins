import { describe, expect, it } from 'vitest';

import { annotationsForTier, TIERS, type Tier } from '../src/index.ts';

describe('annotationsForTier', () => {
  it('marks a read tool read-only and not destructive', () => {
    expect(annotationsForTier('read')).toEqual({ readOnlyHint: true, destructiveHint: false });
  });

  it('marks a change tool as writing but not destructive', () => {
    expect(annotationsForTier('change')).toEqual({ readOnlyHint: false, destructiveHint: false });
  });

  it('marks a destructive tool as writing and destructive', () => {
    expect(annotationsForTier('destructive')).toEqual({ readOnlyHint: false, destructiveHint: true });
  });

  it('knows exactly the three tiers of the manifest spec', () => {
    expect([...TIERS]).toEqual(['read', 'change', 'destructive']);
  });

  it('refuses a tier outside the spec instead of defaulting', () => {
    expect(() => annotationsForTier('write' as Tier)).toThrow('tier must be one of read, change, destructive');
  });

  it('returns a fresh object, so a caller cannot change the mapping', () => {
    const first = annotationsForTier('read');
    first.readOnlyHint = false;
    expect(annotationsForTier('read').readOnlyHint).toBe(true);
  });
});
