// The inventory API the plugin reads, and the shape it normalises. The contract:
//   GET /api/v1/items?q=<text>&limit=<n>[&cursor=<c>]  -> 200 { items: [{id, name, location}], next_cursor }
// with `Authorization: Bearer <INVENTORY_TOKEN>`. `next_cursor` is null on the last page. The pages are walked
// by ctx.http.paginate, which stops at a page cap and says whether it reached the end. Every string is data.
import { ToolRefusal, type Http } from '@f200/alex-plugin';

export const ITEMS_PATH = '/api/v1/items';
/** The `limit` asked of the API; it may answer fewer per page. */
export const PAGE_SIZE = 50;
export const MAX_PAGES = 20;
export const DEFAULT_MAX_PAGES = 10;
export const QUERY = /^[A-Za-z0-9 ._-]{1,64}$/;

export interface Item {
  id: string;
  name: string;
  /** null when the inventory does not say where the item is. */
  location: string | null;
}

export interface Listing {
  /** Host of the inventory, the subject of every result. */
  host: string;
  /** Items of every page walked, sorted by id. */
  items: Item[];
  pages: number;
  /** False when the page cap stopped the walk before the inventory ran out of pages. */
  complete: boolean;
}

export interface Inventory {
  host: string;
  list(query: string | undefined, maxPages: number): Promise<Listing>;
}

const text = (value: unknown, max = 256): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.slice(0, max) : undefined;

export const byId = (a: Item, b: Item) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function normalizeItem(value: unknown, host: string): Item {
  const raw = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const id = typeof raw['id'] === 'number' ? String(raw['id']) : text(raw['id'], 128);
  const name = text(raw['name']);
  if (id === undefined || name === undefined) {
    throw new ToolRefusal('upstream_status', `inventory at ${host} returned an item without an id or a name`);
  }
  return { id, name, location: text(raw['location']) ?? null };
}

function baseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolRefusal('not_ready', 'INVENTORY_URL is not a URL');
  }
  if (url.username !== '' || url.password !== '' || url.search !== '') {
    throw new ToolRefusal(
      'not_ready',
      'INVENTORY_URL must not hold credentials or a query: the token comes from INVENTORY_TOKEN',
    );
  }
  return url;
}

export interface HttpInventoryOptions {
  /** ctx.http: bound to the plugin's egress, https only. */
  http: Http;
  url: string;
  token: string;
}

export function createHttpInventory(options: HttpInventoryOptions): Inventory {
  const base = baseUrl(options.url);
  const host = base.host;
  const items = `${base.origin}${base.pathname.replace(/\/+$/, '')}${ITEMS_PATH}`;

  return {
    host,
    async list(query, maxPages) {
      const paged = await options.http.paginate(items, {
        items: (body) => {
          const page = (body as { items?: unknown } | null)?.items;
          if (!Array.isArray(page)) {
            throw new ToolRefusal('upstream_status', `inventory at ${host} returned a page without an items array`);
          }
          return page.map((item) => normalizeItem(item, host));
        },
        next: {
          kind: 'cursor',
          param: 'cursor',
          cursor: (body) => text((body as { next_cursor?: unknown }).next_cursor),
        },
        maxPages,
        maxItems: maxPages * PAGE_SIZE,
        request: {
          headers: { authorization: `Bearer ${options.token}` },
          query: { q: query, limit: PAGE_SIZE },
        },
      });
      return { host, items: paged.items.sort(byId), pages: paged.pages, complete: paged.complete };
    },
  };
}
