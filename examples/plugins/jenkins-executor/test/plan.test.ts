import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { base64Bytes, exactBytes, findArtifact, planDigest, planSummary, sha256Hex } from '../src/plan.ts';

const hex = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

describe('sha256Hex', () => {
  it('is the lowercase hex SHA-256', () => {
    expect(sha256Hex(Buffer.from('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('exactBytes', () => {
  it('gives the UTF-8 bytes of text that decoded cleanly', () => {
    expect(exactBytes('plan ü\n')).toEqual(Buffer.from('plan ü\n'));
    expect(exactBytes('plan', 4)).toEqual(Buffer.from('plan'));
  });

  it('gives nothing when the decoder replaced a byte or the length differs', () => {
    expect(exactBytes('PK�')).toBeUndefined();
    expect(exactBytes('plan', 9)).toBeUndefined();
  });

  it('puts back a byte order mark the decoder dropped', () => {
    expect(exactBytes('plan', 7)).toEqual(Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('plan')]));
  });
});

describe('base64Bytes', () => {
  it('decodes base64 with line breaks', () => {
    const bytes = Buffer.from(Array.from({ length: 100 }, (_, i) => (i * 37) % 256));
    const wrapped = bytes.toString('base64').replace(/(.{76})/g, '$1\n');
    expect(base64Bytes(`${wrapped}\n`)).toEqual(bytes);
  });

  it('refuses what is not base64', () => {
    expect(base64Bytes('not base64!')).toBeUndefined();
    expect(base64Bytes('abc')).toBeUndefined();
  });
});

describe('findArtifact', () => {
  const artifacts = [
    { file_name: 'tfplan', relative_path: 'a/tfplan' },
    { file_name: 'tfplan', relative_path: 'b/tfplan' },
    { file_name: 'tfplan.json', relative_path: 'out/tfplan.json' },
  ];

  it('takes an exact relative path, else the only artifact with that file name', () => {
    expect(findArtifact(artifacts, 'b/tfplan')).toEqual(artifacts[1]);
    expect(findArtifact(artifacts, 'tfplan.json')).toEqual(artifacts[2]);
  });

  it('says missing or ambiguous rather than pick one', () => {
    expect(findArtifact(artifacts, 'plan.bin')).toBe('missing');
    expect(findArtifact(artifacts, 'tfplan')).toBe('ambiguous');
  });
});

describe('planDigest', () => {
  it('hashes the decoded base64 copy or the exact text', () => {
    const bytes = Buffer.from([0, 0xff, 0xfe, 1]);
    expect(planDigest({ kind: 'ok', text: bytes.toString('base64') }, true)).toEqual({ digest: hex(bytes) });
    expect(planDigest({ kind: 'ok', text: 'plan' }, false)).toEqual({ digest: hex('plan') });
  });

  it('names why there is no digest', () => {
    expect(planDigest({ kind: 'ok', text: '%%%' }, true)).toEqual({ unknown: 'not_base64' });
    expect(planDigest({ kind: 'ok', text: '�' }, false)).toEqual({ unknown: 'not_exact_bytes' });
    expect(planDigest({ kind: 'too_large' }, false)).toEqual({ unknown: 'too_large' });
    expect(planDigest({ kind: 'redirected' }, false)).toEqual({ unknown: 'redirected' });
  });
});

describe('planSummary', () => {
  it('counts actions, delete and create being a replace in either order', () => {
    const plan = {
      format_version: '1.2',
      resource_changes: [
        { change: { actions: ['create'] } },
        { change: { actions: ['create'] } },
        { change: { actions: ['update'] } },
        { change: { actions: ['delete'] } },
        { change: { actions: ['delete', 'create'] } },
        { change: { actions: ['create', 'delete'] } },
        { change: { actions: ['no-op'] } },
        { change: { actions: ['read'] } },
        { change: { actions: ['forget'] } },
      ],
    };

    expect(planSummary(JSON.stringify(plan))).toEqual({
      add: 2,
      change: 1,
      destroy: 1,
      replace: 2,
      no_op: 1,
      read: 1,
      other: 1,
      resources: 9,
      has_changes: true,
    });
  });

  it('has no changes when every resource is no-op or read', () => {
    const plan = {
      format_version: '1.2',
      resource_changes: [{ change: { actions: ['no-op'] } }, { change: { actions: ['read'] } }],
    };
    expect(planSummary(JSON.stringify(plan))).toMatchObject({ no_op: 1, read: 1, resources: 2, has_changes: false });
  });

  it('names text that is not a plan', () => {
    expect(planSummary('not json')).toBe('not_json');
    expect(planSummary('[]')).toBe('not_a_plan');
    expect(planSummary('{"resource_changes":[]}')).toBe('not_a_plan');
    expect(planSummary('{"format_version":"1.2","resource_changes":{}}')).toBe('not_a_plan');
  });
});
