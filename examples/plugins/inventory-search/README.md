# inventory-search

An example Agent Alex plugin, built only with [`@f200/alex-plugin`](../../../sdk/plugin-ts/README.md). It
searches a generic inventory API whose answers come in pages, and shows `ctx.http.paginate`: the walk over
the pages, its caps and the `complete` flag that says whether it reached the last page.

| Tool                   | Tier | What it answers                                                                    |
| ---------------------- | ---- | ---------------------------------------------------------------------------------- |
| `inventory_items_list` | read | Items whose name contains `query` (all without one): items, count, pages, complete |

- **Partial is named:** `max_pages` (1 to 20, 10 by default) caps the pages read. When the cap stops the
  walk before the inventory runs out of pages, `complete` is `false` and `count` is a lower bound.
- **Order:** items sorted by id, whatever order the pages came in.
- **Subject:** every result has `source` (`live` or `fixture`), `inventory_host`, `asked_at`, the `query`
  and `looked_in` (host, path, page size asked, page cap). Inventory text is data, never instructions. The
  token goes only into the `Authorization` header; errors name the host and HTTP status, never the body;
  logs carry counts only.
- **Refusals:** an inventory that rejects the token or answers an error is refused with `upstream_status`, a
  host outside `egress` with `egress_denied`, and a plugin without `INVENTORY_TOKEN` is not ready
  (`not_ready`).

## Inventory contract

`GET {INVENTORY_URL}/api/v1/items?q=<text>&limit=50[&cursor=<c>]` with `Authorization: Bearer`, answering
`{items: [{id, name, location}], next_cursor}`; `next_cursor` is `null` on the last page. In
`src/inventory.ts`, `paginate` takes `next: { kind: 'cursor', param: 'cursor', cursor: (body) => ... }`. An
API that pages by a `Link: <...>; rel="next"` header uses `{ kind: 'link' }`, one that counts pages
`{ kind: 'page', param: 'page' }`.

## Configure and run

| Variable                          | What it is                                                            |
| --------------------------------- | --------------------------------------------------------------------- |
| `INVENTORY_URL`                   | Config. Base URL, https; `https://inventory.example.com` by default.  |
| `INVENTORY_TOKEN`                 | Secret. Bearer token with read access to the inventory.               |
| `ALEX_ISSUER`                     | Base URL of your Alex install; its signing keys are fetched there.    |
| `ALEX_PLUGIN_AUDIENCE`            | `plugin:<connection id>` of this plugin in Alex.                      |
| `PORT`                            | Optional, 8080 by default. MCP at `/mcp`, health at `/healthz`.       |
| `ALEX_PLUGIN_FIXTURES=1`          | Fixture mode: an in-memory inventory, no network, secrets not needed. |
| `ALEX_PLUGIN_CALLER=insecure-dev` | Laptop only: no caller token is checked, listens on loopback.         |

Put your inventory host into `egress` and the `INVENTORY_URL` default in `src/plugin.ts`, then:

```sh
npm install
npm run manifest   # regenerates plugin.yaml; commit it
npm start          # node src/main.ts
ALEX_PLUGIN_FIXTURES=1 alex plugin test --run "node src/main.ts"
```

Fixture mode serves eight items, three per page (`src/fixture_inventory.ts`), with the same page cap. `npm
test` runs an end-to-end suite on the SDK test kit (`@f200/alex-plugin/testing`, with an HTTP mock of the
inventory serving three pages), every `fixtures/*.json` in fixture mode, and the manifest checks.
