import { definePlugin, defineTool, type Plugin, type PluginDefinition, type ToolContext } from '@f200/alex-plugin';
import { z } from 'zod';

import {
  createHttpInventory,
  DEFAULT_MAX_PAGES,
  ITEMS_PATH,
  MAX_PAGES,
  PAGE_SIZE,
  QUERY,
  type Inventory,
} from './inventory.ts';
import { createFixtureInventory, FIXTURE_HOST } from './fixture_inventory.ts';

export const CONFIG_URL = 'INVENTORY_URL';
export const SECRET_TOKEN = 'INVENTORY_TOKEN';
/** The inventory of INVENTORY_URL's default. Replace it, and egress, with your inventory's host. */
export const DEFAULT_INVENTORY_URL = `https://${FIXTURE_HOST}`;

export interface InventorySearchOptions {
  caller?: PluginDefinition['caller'];
  /** The clock of `asked_at`. */
  now?: () => Date;
}

const input = z.object({
  query: z
    .string()
    .regex(QUERY)
    .optional()
    .describe('Text the item name contains, for example cable. Leave out to list every item.'),
  max_pages: z
    .number()
    .int()
    .min(1)
    .max(MAX_PAGES)
    .optional()
    .describe(`How many pages to read at most, ${DEFAULT_MAX_PAGES} by default.`),
});

/** The plugin: items of the inventory at INVENTORY_URL, every page of the answer walked by ctx.http.paginate. */
export function inventorySearch(options: InventorySearchOptions = {}): Plugin {
  const clock = options.now ?? (() => new Date());
  const fixtureInventory = createFixtureInventory();

  const liveInventory = (ctx: ToolContext): Inventory =>
    createHttpInventory({ http: ctx.http, url: ctx.config.string(CONFIG_URL), token: ctx.secrets.get(SECRET_TOKEN) });

  async function search(inventory: Inventory, args: z.infer<typeof input>, ctx: ToolContext) {
    const askedAt = clock().toISOString();
    const maxPages = args.max_pages ?? DEFAULT_MAX_PAGES;
    const listing = await inventory.list(args.query, maxPages);
    const source: 'live' | 'fixture' = ctx.fixtures ? 'fixture' : 'live';
    ctx.log.info('inventory items listed', {
      source,
      inventory_host: listing.host,
      count: listing.items.length,
      pages: listing.pages,
      complete: listing.complete,
    });
    return {
      source,
      inventory_host: listing.host,
      asked_at: askedAt,
      query: args.query ?? null,
      looked_in: { inventory_host: listing.host, path: ITEMS_PATH, page_size: PAGE_SIZE, max_pages: maxPages },
      count: listing.items.length,
      pages: listing.pages,
      complete: listing.complete,
      items: listing.items,
    };
  }

  const list = defineTool({
    name: 'inventory_items_list',
    title: 'List inventory items',
    description:
      'Lists inventory items whose name contains the query (every item without one), reading page after page ' +
      'of the inventory API. Returns the items sorted by id, their count, how many pages were read and ' +
      'complete: false when the page cap stopped the walk before the last page, so the list is partial.',
    tier: 'read',
    idempotent: true,
    input,
    output: z.object({
      source: z.enum(['live', 'fixture']).describe('fixture: the in-memory inventory of the plugin, not a real one.'),
      inventory_host: z.string().describe('Host of the inventory that was asked.'),
      asked_at: z.string().describe('When the inventory was asked, RFC 3339.'),
      query: z.string().nullable(),
      looked_in: z.object({
        inventory_host: z.string(),
        path: z.string(),
        page_size: z.number().int().describe('The limit asked per page; the inventory may answer fewer.'),
        max_pages: z.number().int(),
      }),
      count: z.number().int().describe('Number of items returned.'),
      pages: z.number().int().describe('Pages read.'),
      complete: z.boolean().describe('False when more pages were left unread; count is then a lower bound.'),
      items: z
        .array(z.object({ id: z.string(), name: z.string(), location: z.string().nullable() }))
        .describe('Sorted by id.'),
    }),
    examples: [{ arguments: { query: 'cable' }, description: 'Every cable the inventory holds.' }],
    handler: (args, ctx) => search(liveInventory(ctx), args, ctx),
  });

  return definePlugin({
    name: 'inventory-search',
    version: '0.1.0',
    description: 'Search an inventory API, every page of the answer, with ctx.http.paginate.',
    tools: [list],
    secrets: [{ name: SECRET_TOKEN, description: 'Bearer token with read access to the inventory.' }],
    config: [
      {
        name: CONFIG_URL,
        description: 'Base URL of the inventory, https. Its host must be listed under egress.',
        type: 'string',
        default: DEFAULT_INVENTORY_URL,
      },
    ],
    // Replace with the host of your inventory and regenerate plugin.yaml: ctx.http refuses other hosts.
    egress: [FIXTURE_HOST],
    // ALEX_PLUGIN_FIXTURES=1: the same tool over an in-memory inventory; no request leaves the process.
    fixtures: {
      inventory_items_list: (args, ctx) => search(fixtureInventory, input.parse(args), ctx),
    },
    ...(options.caller === undefined ? {} : { caller: options.caller }),
  });
}
