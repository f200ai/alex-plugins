// End to end with the SDK's test kit: it plays Alex (a signed caller token per call) and answers ctx.http
// with a mock of the inventory API at the default INVENTORY_URL, which serves its items a few per page.
import { startTestPlugin, type HttpMock, type TestPlugin } from '@f200/alex-plugin/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { inventorySearch } from '../src/plugin.ts';

const HOST = 'inventory.example.com';
const TOKEN = 'inventory-test-token-0000';
const PER_PAGE = 3;

/** Seven items, served newest id first so the plugin's sort by id shows. */
const SEED = [7, 6, 5, 4, 3, 2, 1].map((n) => ({
  id: `itm-000${n}`,
  name: n % 2 === 0 ? `Patch cable ${n}m` : `Rack server ${n}U`,
  ...(n === 3 ? {} : { location: `store-1/bin-${n}` }),
}));

/** The contract of src/inventory.ts: the cursor is the offset of the next page, null on the last one. */
function inventoryMocks(status?: number): HttpMock[] {
  return [
    {
      method: 'GET',
      host: HOST,
      path: '/api/v1/items',
      respond: (request) => {
        if (status !== undefined) {
          return { status, body: { error: `token ${TOKEN}` } };
        }
        if (request.headers.get('authorization') !== `Bearer ${TOKEN}`) {
          return { status: 401, body: {} };
        }
        const url = new URL(request.url);
        const q = url.searchParams.get('q')?.toLowerCase();
        const matching = SEED.filter((item) => q === undefined || item.name.toLowerCase().includes(q));
        const offset = Number(url.searchParams.get('cursor') ?? '0');
        const next = offset + PER_PAGE < matching.length ? String(offset + PER_PAGE) : null;
        return { body: { items: matching.slice(offset, offset + PER_PAGE), next_cursor: next } };
      },
    },
  ];
}

describe('inventory-search against a paged inventory API', () => {
  let kit: TestPlugin;
  let logLines: string[];

  async function start(options: { token?: string; status?: number; env?: Record<string, string> } = {}) {
    logLines = [];
    kit = await startTestPlugin(inventorySearch({ now: () => new Date('2026-12-01T08:00:00Z') }), {
      env: { INVENTORY_TOKEN: options.token ?? TOKEN, ...options.env },
      http: inventoryMocks(options.status),
      logSink: (line) => logLines.push(line),
    });
  }

  const cursors = () => kit.requests.map((request) => new URL(request.url).searchParams.get('cursor'));

  afterEach(async () => {
    await kit.close();
  });

  it('reads all three pages, returns every item sorted by id, and says the list is complete', async () => {
    await start();

    const result = await kit.call('inventory_items_list', {});

    expect(result.structured).toMatchObject({
      source: 'live',
      inventory_host: HOST,
      asked_at: '2026-12-01T08:00:00.000Z',
      query: null,
      looked_in: { inventory_host: HOST, path: '/api/v1/items', page_size: 50, max_pages: 10 },
      count: 7,
      pages: 3,
      complete: true,
    });
    const items = result.structured?.['items'] as { id: string; location: string | null }[];
    expect(items.map((item) => item.id)).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => `itm-000${n}`));
    expect(items.find((item) => item.id === 'itm-0003')?.location).toBeNull();
    expect(cursors()).toEqual([null, '3', '6']);
  });

  it('stops at max_pages and says the list is not complete', async () => {
    await start();

    const result = await kit.call('inventory_items_list', { max_pages: 2 });

    expect(result.structured).toMatchObject({ count: 6, pages: 2, complete: false });
    expect(cursors()).toEqual([null, '3']);
  });

  it('sends the query and the page size on every page', async () => {
    await start();

    const result = await kit.call('inventory_items_list', { query: 'cable' });

    expect(result.structured).toMatchObject({ query: 'cable', count: 3, pages: 1, complete: true });
    const url = new URL(kit.requests[0]?.url ?? '');
    expect([url.searchParams.get('q'), url.searchParams.get('limit')]).toEqual(['cable', '50']);
  });

  it('refuses with upstream_status when the inventory rejects the token, never echoing it', async () => {
    await start({ token: 'wrong-token-value' });

    const result = await kit.call('inventory_items_list', {});

    expect(result.refusal).toBe('upstream_status');
    expect(result.text).not.toContain('wrong-token-value');
  });

  it('does not echo an upstream error body, which may hold the request', async () => {
    await start({ status: 500 });

    const result = await kit.call('inventory_items_list', {});

    expect(result.refusal).toBe('upstream_status');
    expect(result.text).not.toContain(TOKEN);
  });

  it('refuses an inventory outside egress without calling it', async () => {
    await start({ env: { INVENTORY_URL: 'https://inventory.elsewhere.example.org' } });

    const result = await kit.call('inventory_items_list', {});

    expect(result.refusal).toBe('egress_denied');
    expect(kit.requests).toEqual([]);
  });

  it('rejects a query outside the allowed characters without calling the inventory', async () => {
    await start();

    const result = await kit.call('inventory_items_list', { query: 'cable&admin=1' });

    expect(result.isError).toBe(true);
    expect(kit.requests).toEqual([]);
  });

  it('logs counts, neither the token nor item names', async () => {
    await start();

    await kit.call('inventory_items_list', {});

    const logs = logLines.join('\n');
    expect(logs).toContain('inventory items listed');
    expect(logs).not.toContain(TOKEN);
    expect(logs).not.toContain('Patch cable');
  });

  it('is not ready without the token, and names it', async () => {
    kit = await startTestPlugin(inventorySearch(), { http: inventoryMocks() });

    expect(await kit.readiness()).toMatchObject({ ready: false, reasons: ['secret_unset:INVENTORY_TOKEN'] });
    expect((await kit.call('inventory_items_list', {})).refusal).toBe('not_ready');
  });
});
