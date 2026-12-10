import { startTestPlugin, type TestPlugin } from '@f200/alex-plugin/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { plugin } from '../plugin.ts';

let kit: TestPlugin | undefined;

afterEach(async () => {
  await kit?.close();
  kit = undefined;
});

describe('status_get', () => {
  it('returns the status of the service and names the caller', async () => {
    kit = await startTestPlugin(plugin);

    const result = await kit.call('status_get', { service: 'billing' }, { sub: 'dev@example.com' });

    expect(result.isError).toBe(false);
    expect(result.structured).toEqual({ service: 'billing', healthy: true, checked_by: 'dev@example.com' });
  });

  it('refuses an empty service name', async () => {
    kit = await startTestPlugin(plugin);

    const result = await kit.call('status_get', { service: '' });

    expect(result.isError).toBe(true);
  });

  it('is ready with nothing to configure', async () => {
    kit = await startTestPlugin(plugin);

    expect(await kit.readiness()).toMatchObject({ status: 200, ready: true, reasons: [] });
  });
});
