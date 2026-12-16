# Example plugins

Twelve plugins for the workshop use cases 8.1 to 8.12, next to `jenkins-executor`. Each is a
TypeScript plugin on `sdk/plugin-ts` (a `file:` dependency, so build the SDK once). Facts below come
from each plugin's README, `plugin.yaml` and `src/`.

| Use case | Plugin | Tools | Secrets | Config |
| --- | --- | --- | --- | --- |
| 8.1 | `cert-expiry-guard` | `cert_expiry_check` | none | `CERT_HOSTS` |
| 8.2 | `change-tickets` | `ticket_search`, `change_ticket_create` | `TRACKER_TOKEN` | `TRACKER_URL` |
| 8.3 | `service-catalog` | `service_owner`, `service_dependencies` | `CATALOG_TOKEN` | `CATALOG_URL` |
| 8.4 | `pr-cost-check` | `pull_request_cost` | `COST_SERVICE_TOKEN` | `COST_SERVICE_URL`, `PR_COST_THRESHOLD_MONTHLY`, `PR_COST_RATE_CARD_FILE` |
| 8.5 | `oncall-handoff` | `oncall_next`, `handoff_post` | `ONCALL_API_TOKEN`, `HANDOFF_API_TOKEN` | `ONCALL_API_URL`, `HANDOFF_API_URL` |
| 8.6 | `status-page` | `component_status`, `incident_post`, `incident_resolve` | `STATUS_API_TOKEN` | `STATUS_API_URL` |
| 8.7 | `feature-flags` | `flag_list`, `flag_history`, `flag_switch` | `FLAGS_API_TOKEN` | `FLAGS_API_URL` |
| 8.8 | `upgrade-rules` | `upgrade_readiness_rules` | none | none |
| 8.9 | `runbook-jobs` | `job_list`, `job_status`, `job_run` | `RUNBOOK_API_TOKEN` | `RUNBOOK_API_URL`, `RUNBOOK_JOBS_ALLOW` |
| 8.10 | `postmortem-wiki` | `page_find`, `postmortem_page_create` | `WIKI_API_TOKEN` | `WIKI_URL` |
| 8.11 | `drift-exceptions` | `drift_triage` | `DRIFT_REGISTER_TOKEN` | `DRIFT_REGISTER_URL` |
| 8.12 | `team-pager` | `page_team`, `page_status`, `team_list` | `PAGER_API_TOKEN` | `PAGER_URL` |

`backup-freshness-py` is the Python example, on `sdk/plugin-py`: one verdict tool, `backup_freshness_check`, with its own `pyproject.toml`, tests and Dockerfile (see its README); it is not in the shared image below. `maintenance-window-py` is the second Python example: a read tool, `maintenance_window_list`, and a `change` tool, `maintenance_window_create`, whose default access `ask` makes Alex hold each call for a person's approval before it calls the plugin (see its README); it is not in the shared image either.

`petstore-openapi` is what `alex plugin init --from-openapi openapi.yaml` generates from the
`openapi.yaml` next to it: four tools with their tiers taken from the HTTP methods, fixtures and tests
(see its README); it is not in the shared image below either.

`inventory-search` shows `ctx.http.paginate`: one read tool, `inventory_items_list`, walks the pages of an
inventory API and says with `complete` whether a page cap left some unread (see its README); it is not in
the shared image below.

Five directories hold a bundle, not a plugin: one `bundle.yaml` the install runs itself, with nothing
to host. Each has a README and a fixture per tool; `alex bundle validate --file bundle.yaml` and
`alex bundle test --file bundle.yaml` check one with no network.

| Bundle | Shows |
| --- | --- |
| `tls-guard` | a read tool with no secret, and an agent |
| `vendor-status` | two read tools, the result mapping, and an agent |
| `asset-inventory` | a secret sent as a bearer token, a setting and cursor pagination |
| `maintenance-notes` | a `change` tool held for approval next to a read tool |
| `queue-depth` | an agent that works with the bundle's tools |

Every plugin uses the SDK's standard fixture switch, `ALEX_PLUGIN_FIXTURES=1`: the tools answer from
built-in demo data, results say `source: fixture`, nothing leaves the process, and unset secrets and
required config get a placeholder, so nothing is needed to try them. Without the switch a plugin with
an unset secret or required config is not ready and refuses every call with `not_ready`. Config and
secrets are read from environment variables of the same name; URL settings default to an
`https://<name>.example.com` host, and outbound requests go through `ctx.http`, which allows https to the
hosts under `egress` in `plugin.yaml` only. `ALEX_PLUGIN_CALLER=insecure-dev` turns off the caller check
for a laptop (loopback only).

## Common start command

```sh
(cd sdk/plugin-ts && npm ci && npm run build)    # once: the SDK is a file: dependency
cd examples/plugins/<plugin>
npm ci && npm run manifest && npm test
ALEX_ISSUER=https://alex.example.com ALEX_PLUGIN_AUDIENCE=plugin:unregistered \
  ALEX_PLUGIN_FIXTURES=1 npm start               # MCP on :8080/mcp, /healthz; PORT overrides
```

A plugin does not start without `ALEX_ISSUER` and `ALEX_PLUGIN_AUDIENCE`. Before it is added the
audience is the placeholder `plugin:unregistered`: the plugin serves `tools/list` and its manifest
and refuses every `tools/call`. After the add, set the audience Alex answers, `plugin:<connection id>`.

`npm test` runs on the SDK test kit (`@f200/alex-plugin/testing`): HTTP mocks of the upstream, every
`fixtures/*.json` in fixture mode, and the manifest checks. `npm run check` typechecks and checks the format. `npm run manifest` regenerates `plugin.yaml`; CI
fails when the committed file differs (the "Plugin examples" step of `release-checks` in
`.github/workflows/ci.yml`, on a push to `release/**`).

## All twelve in one container

`Dockerfile` here builds the SDK and the twelve plugins above into one image. `run-fixtures.sh` starts
each plugin with `ALEX_PLUGIN_FIXTURES=1` on its own port, 8101 (`cert-expiry-guard`) to 8112 (`team-pager`) in table
order, and stops the container when any plugin exits. The build context is the repository root:

```sh
docker build -f examples/plugins/Dockerfile -t example-plugins .
docker run --read-only --cap-drop ALL -p 8101-8112:8101-8112 -e ALEX_ISSUER=https://alex.example.com example-plugins
```

Every plugin needs `ALEX_ISSUER` and the audience `plugin:<connection id>`. `CONNECTION_ID_<NAME>`
(`CONNECTION_ID_FEATURE_FLAGS=conn_...`) sets it per plugin; without one the plugin serves `tools/list`
and its manifest and refuses every `tools/call`. On an install, `example_plugins_enabled = true` in
`deploy/terraform/agent-alex` runs the image as the service `example-plugins`
(`example_plugins.tf`, which lists the steps).
