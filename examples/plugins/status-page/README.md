# status-page

An example Agent Alex plugin, built with the TypeScript SDK (`sdk/plugin-ts`). It reads a public status page
with a computed verdict, and opens and resolves incidents on it, each only through an Alex approval.

| Tool               | Tier     | Default access | What it does                                             |
| ------------------ | -------- | -------------- | -------------------------------------------------------- |
| `component_status` | `read`   | `allow`        | counts per status, verdict, not-ok components, incidents |
| `incident_post`    | `change` | `ask`          | opens an incident and sets component status              |
| `incident_resolve` | `change` | `ask`          | resolves an incident and sets its components operational |

## What the results say

`component_status` (`group` optional) names the status host, the scope and `checked_at`. It counts components
per status in code and gives `verdict` (operational, degraded, unknown) and `ok`, true only while every
component is operational. A status the page reports that the API does not define counts as `unknown` and keeps
`reported_status`; unknown is not ok. An empty scope is `unknown` and says which group and host it looked in.
Components are sorted worst status first, then name; open incidents oldest first, each with the `approval_id`
it was opened under, or null. Names and titles come from the page and are data.

`incident_post` (`title`, `message`, `impact`, `component_ids`, `component_status` optional) and
`incident_resolve` (`incident_id`, `message`) refuse, before any request, unless the caller token carries an
`approval_id`. Unknown component ids are named and nothing is posted. The update ends with a footer naming the
requester, the approval and the call, and sends the same three as `metadata`, so a later read shows them.
Component status defaults by impact: minor degraded_performance, major partial_outage, critical major_outage.

Refusals carry a reason: no approval is `approval_required`, an unknown component or incident is `not_found`,
resolving a resolved incident is `invalid_request`, a rejected token or an error answer is `upstream_status`
(naming the secret, never its value or the body), a host outside `egress` or plain http is `egress_denied`,
and a plugin without its token is `not_ready`.

## Upstream

`GET /v1/components`, `GET /v1/incidents?status=open`, `GET /v1/incidents/{id}`, `POST /v1/incidents` and
`PATCH /v1/incidents/{id}` (`{status: resolved, message, component_status, metadata}`).

Mapping to real products (a thin adapter in front, or rewrite `src/status_api.ts`):

1. Statuspage: `GET /v1/pages/{page_id}/components` and `.../incidents/unresolved`; same status names.
2. Statuspage: `POST .../incidents` with `component_ids` and `components: {id: status}`; `metadata` is native.
3. Statuspage: `PATCH .../incidents/{id}` with `status: resolved`; keep the footer in the body.
4. Instatus: `GET /v2/{page_id}/components` (`OPERATIONAL`, `MAJOROUTAGE`... lower-cased with underscores).
5. Instatus: `POST /v1/{page_id}/incidents` and `PUT .../incidents/{id}`; no metadata, so parse the footer.

## Configuration

| Name                              | Kind   | Meaning                                                          |
| --------------------------------- | ------ | ---------------------------------------------------------------- |
| `STATUS_API_URL`                  | config | status page API base URL, https; `https://status.example.com`    |
| `STATUS_API_TOKEN`                | secret | status page API bearer token, read and incident write scope      |
| `ALEX_ISSUER`                     | env    | base URL of your Alex install; its signing keys are fetched      |
| `ALEX_PLUGIN_AUDIENCE`            | env    | `plugin:<connection id>` of this plugin in Alex                  |
| `ALEX_PLUGIN_FIXTURES=1`          | env    | deterministic in-memory page, changes in memory, no token needed |
| `ALEX_PLUGIN_CALLER=insecure-dev` | env    | laptop only: no caller token is checked, listens on loopback     |

Requests go through `ctx.http`: https only, and only the hosts under `egress` (`status.example.com`; replace
it, and the URL default, in `src/plugin.ts`, then `npm run manifest`). The token never appears in results,
errors or logs.

## Run

```sh
npm install && npm test                     # fixture, manifest and end-to-end tests (SDK test kit)
ALEX_PLUGIN_FIXTURES=1 npm start            # MCP on :8080/mcp, /healthz; PORT overrides
ALEX_PLUGIN_FIXTURES=1 alex plugin test --run "node src/main.ts"
```

The fixture page has seven components: Product search degraded under incident `inc-fx-0007`, and Warehouse
stock sync reporting `no_data`, which counts as unknown. Fixture changes still need the approval.
