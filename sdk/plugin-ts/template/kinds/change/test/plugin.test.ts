import { startTestPlugin, type TestPlugin } from '@f200/alex-plugin/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { plugin } from '../plugin.ts';

const env = { TICKETS_API_TOKEN: 'test-token' };
const args = { service: 'billing', summary: 'Raise the pod limit to 12' };

let kit: TestPlugin | undefined;

afterEach(async () => {
  await kit?.close();
  kit = undefined;
});

describe('change_ticket_create', () => {
  it('opens the ticket once approved, with the approval id and the caller', async () => {
    kit = await startTestPlugin(plugin, {
      env,
      http: [
        { method: 'POST', host: 'tickets.example.com', path: '/api/v1/tickets', respond: { body: { id: 'CHG-42' } } },
      ],
    });

    const result = await kit.call('change_ticket_create', args, { approval: 'apr-7', sub: 'dev@example.com' });

    expect(result.isError).toBe(false);
    expect(result.structured).toEqual({
      ticket_id: 'CHG-42',
      service: 'billing',
      requested_by: 'dev@example.com',
      approval_id: 'apr-7',
    });
    expect(JSON.parse(kit.requests[0]?.body ?? '{}')).toMatchObject({
      approval_id: 'apr-7',
      requested_by: 'dev@example.com',
    });
  });

  it('refuses without an approval and calls nothing', async () => {
    kit = await startTestPlugin(plugin, { env });

    const result = await kit.call('change_ticket_create', args);

    expect(result.refusal).toBe('approval_required');
    expect(kit.requests).toEqual([]);
  });

  it('refuses without an approval in fixture mode too', async () => {
    kit = await startTestPlugin(plugin, { fixtures: true });

    expect((await kit.call('change_ticket_create', args)).refusal).toBe('approval_required');
    expect((await kit.call('change_ticket_create', args, { approval: true })).isError).toBe(false);
  });
});
