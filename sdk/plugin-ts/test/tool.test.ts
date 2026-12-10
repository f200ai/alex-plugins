import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { defineTool, PluginDefinitionError, type Tier, type ToolDefinition } from '../src/index.ts';

const base = {
  name: 'status_get',
  description: 'Status of a service.',
  tier: 'read' as Tier,
  input: z.object({ service: z.string() }),
  output: z.object({ healthy: z.boolean() }),
  handler: () => ({ healthy: true }),
};

function fieldsOf(def: unknown): string[] {
  try {
    defineTool(def as ToolDefinition<z.ZodObject, z.ZodObject>);
  } catch (err) {
    expect(err).toBeInstanceOf(PluginDefinitionError);
    return (err as PluginDefinitionError).problems.map((p) => p.field);
  }
  return [];
}

describe('defineTool', () => {
  it('derives the annotations from the tier', () => {
    expect(defineTool(base).annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
    expect(defineTool({ ...base, tier: 'change' }).annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
    });
    expect(defineTool({ ...base, tier: 'destructive' }).annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
    });
  });

  it('derives the manifest entry', () => {
    expect(defineTool(base).manifest).toEqual({
      name: 'status_get',
      tier: 'read',
      default_access: 'allow',
      description: 'Status of a service.',
    });
  });

  it('defaults the access by tier: a read is allowed, a change asks, a destructive call is denied', () => {
    expect(defineTool(base).defaultAccess).toBe('allow');
    expect(defineTool({ ...base, tier: 'change' }).defaultAccess).toBe('ask');
    expect(defineTool({ ...base, tier: 'destructive' }).defaultAccess).toBe('deny');
  });

  it('keeps a default access the author set', () => {
    const tool = defineTool({ ...base, tier: 'destructive', defaultAccess: 'ask' });

    expect(tool.manifest.default_access).toBe('ask');
  });

  it('rejects a default access outside the spec', () => {
    expect(fieldsOf({ ...base, defaultAccess: 'always' })).toEqual(['tool "status_get".defaultAccess']);
  });

  it('rejects a name outside the spec', () => {
    expect(fieldsOf({ ...base, name: 'status get' })).toEqual(['tool "status get".name']);
  });

  it('rejects a missing or blank description', () => {
    expect(fieldsOf({ ...base, description: undefined })).toEqual(['tool "status_get".description']);
    expect(fieldsOf({ ...base, description: '  ' })).toEqual(['tool "status_get".description']);
  });

  it('rejects a tier outside the spec', () => {
    expect(fieldsOf({ ...base, tier: 'write' })).toEqual(['tool "status_get".tier']);
  });

  it('rejects an input or output that is not an object schema', () => {
    expect(fieldsOf({ ...base, input: z.string(), output: z.array(z.string()) })).toEqual([
      'tool "status_get".input',
      'tool "status_get".output',
    ]);
  });

  it('rejects a schema JSON Schema cannot express', () => {
    expect(fieldsOf({ ...base, output: z.object({ at: z.date() }) })).toEqual(['tool "status_get".output']);
  });

  it('rejects a missing handler', () => {
    expect(fieldsOf({ ...base, handler: undefined })).toEqual(['tool "status_get".handler']);
  });
});
