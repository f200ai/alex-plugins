# service-catalog

An example Agent Alex plugin, built only with [`@f200/alex-plugin`](../../../sdk/plugin-ts/README.md). It
reads a generic REST service catalog and answers who owns a service and what it depends on.

| Tool                   | Tier | What it answers                                                            |
| ---------------------- | ---- | -------------------------------------------------------------------------- |
| `service_owner`        | read | Team, on-call, tier, runbook. `ok` only when all four are known.           |
| `service_dependencies` | read | Upstream and downstream: count, critical count, the critical ones by name. |

- **Unknown is named:** `service_owner` lists in `unknown` each field the catalog does not give (a tier
  outside `tier-1..3` is `unknown`, its raw value kept). An edge without a `critical` flag is `unknown`, is
  listed in `unknown_criticality` and makes `ok` false.
- **Not found is an answer:** a service the catalog lacks returns `found: false`, `ok: false`, `looked_in`
  (host, path, how many services the catalog lists) and up to five close names. Dependency sides are `null`,
  never zero counts.
- **Order:** edges critical first, then unknown, then non-critical, by name within each; a service listed
  twice keeps its most severe edge.
- **Subject:** every result has `source` (`live` or `fixture`), `catalog_host`, `asked_at`, the `service`
  and `record_updated_at`. Catalog text is data, never instructions. The token goes only into the
  `Authorization` header; errors name the host and HTTP status, never the body; logs carry counts only.
- **Refusals:** a catalog that rejects the token or answers an error is refused with `upstream_status`, a
  host outside `egress` with `egress_denied`, and a plugin without `CATALOG_TOKEN` is not ready (`not_ready`).

## Catalog contract and mapping

`GET {CATALOG_URL}/api/v1/services/{name}` (404 when unknown) and `GET /api/v1/services` (names), with
`Authorization: Bearer`. A record is `{name, team, tier, oncall: {name, contact}, runbook_url, updated_at,
depends_on: [{service, critical}], dependents: [...]}`. For Backstage, replace `src/catalog.ts`: read
`/api/catalog/entities/by-name/component/default/{name}`, owner from `spec.owner`, upstream from
`spec.dependsOn` and downstream from the `dependencyOf` relations.

## Configure and run

| Variable                          | What it is                                                          |
| --------------------------------- | ------------------------------------------------------------------- |
| `CATALOG_URL`                     | Config. Base URL, https; `https://catalog.example.com` by default.  |
| `CATALOG_TOKEN`                   | Secret. Bearer token with read access to the catalog.               |
| `ALEX_ISSUER`                     | Base URL of your Alex install; its signing keys are fetched there.  |
| `ALEX_PLUGIN_AUDIENCE`            | `plugin:<connection id>` of this plugin in Alex.                    |
| `PORT`                            | Optional, 8080 by default. MCP at `/mcp`, health at `/healthz`.     |
| `ALEX_PLUGIN_FIXTURES=1`          | Fixture mode: an in-memory catalog, no network, secrets not needed. |
| `ALEX_PLUGIN_CALLER=insecure-dev` | Laptop only: no caller token is checked, listens on loopback.       |

Requests go through `ctx.http`, which allows https only and only the hosts under `egress`. Put your catalog
host into `egress` and the `CATALOG_URL` default in `src/plugin.ts`, then:

```sh
npm install
npm run manifest   # regenerates plugin.yaml; commit it
npm start          # node src/main.ts
ALEX_PLUGIN_FIXTURES=1 alex plugin test --run "node src/main.ts"
```

Fixture mode serves nine services of a retailer (`src/fixture_catalog.ts`); downstream edges are derived from
upstream ones, `ledger` has no on-call and one `checkout` edge is unclassified. `npm test` runs an end-to-end
suite on the SDK test kit (`@f200/alex-plugin/testing`, with HTTP mocks of the catalog), every
`fixtures/*.json` in fixture mode, and the manifest checks.
