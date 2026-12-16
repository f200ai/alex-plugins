// The in-memory inventory of fixture mode (ALEX_PLUGIN_FIXTURES=1): no request leaves the process. It serves
// FIXTURE_PAGE_SIZE items per page and applies the page cap the way ctx.http.paginate does, so `pages` and
// `complete` read the same as against a live inventory.
import { byId, type Inventory, type Item } from './inventory.ts';

export const FIXTURE_HOST = 'inventory.example.com';
export const FIXTURE_PAGE_SIZE = 3;

const ITEMS: readonly Item[] = [
  { id: 'itm-0001', name: 'Rack server 1U', location: 'dc-east/row-4' },
  { id: 'itm-0002', name: 'Rack server 2U', location: 'dc-east/row-4' },
  { id: 'itm-0003', name: 'Top-of-rack switch', location: 'dc-east/row-4' },
  { id: 'itm-0004', name: 'Patch cable 2m', location: 'store-1/bin-12' },
  { id: 'itm-0005', name: 'Patch cable 5m', location: 'store-1/bin-12' },
  { id: 'itm-0006', name: 'Power cable C13', location: null },
  { id: 'itm-0007', name: 'Spare disk 4TB', location: 'store-1/bin-3' },
  { id: 'itm-0008', name: 'Console server', location: 'dc-west/row-1' },
];

export function createFixtureInventory(): Inventory {
  return {
    host: FIXTURE_HOST,
    list(query, maxPages) {
      const needle = query?.toLowerCase();
      const matching = ITEMS.filter((item) => needle === undefined || item.name.toLowerCase().includes(needle));
      // An empty answer is still one page asked for.
      const available = Math.max(1, Math.ceil(matching.length / FIXTURE_PAGE_SIZE));
      const pages = Math.min(available, maxPages);
      const items = matching.slice(0, pages * FIXTURE_PAGE_SIZE).sort(byId);
      return Promise.resolve({ host: FIXTURE_HOST, items, pages, complete: available <= maxPages });
    },
  };
}
