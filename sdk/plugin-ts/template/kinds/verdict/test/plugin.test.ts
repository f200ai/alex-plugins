import { startTestPlugin, type TestPlugin } from '@f200/alex-plugin/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { plugin, rotationVerdict } from '../plugin.ts';

let kit: TestPlugin | undefined;

afterEach(async () => {
  await kit?.close();
  kit = undefined;
});

describe('rotationVerdict', () => {
  it('is ok only when every secret passed', () => {
    expect(rotationVerdict([{ name: 'a', rotated_days_ago: 1 }], 90).ok).toBe(true);
  });

  it('counts an unknown age as not ok and names it', () => {
    const answer = rotationVerdict([{ name: 'a', rotated_days_ago: 1 }, { name: 'b' }], 90);

    expect(answer.ok).toBe(false);
    expect(answer.unknown).toEqual([{ id: 'b', reason: 'the last rotation is not known' }]);
  });
});

describe('secret_rotation_check', () => {
  it('returns the verdict with every partition sorted', async () => {
    kit = await startTestPlugin(plugin);

    const result = await kit.call('secret_rotation_check', {
      secrets: [
        { name: 'z-key', rotated_days_ago: 1 },
        { name: 'a-key', rotated_days_ago: 1 },
        { name: 'old', rotated_days_ago: 91 },
      ],
    });

    expect(result.structured).toMatchObject({
      ok: false,
      counts: { passed: 2, failed: 1, unknown: 0, total: 3 },
      passed: ['a-key', 'z-key'],
      failed: [{ id: 'old', reason: 'rotated 91 days ago, over 90' }],
    });
  });

  it('refuses an empty list', async () => {
    kit = await startTestPlugin(plugin);

    expect((await kit.call('secret_rotation_check', { secrets: [] })).isError).toBe(true);
  });
});
