# vendor-status

A read-only plugin bundle with two tools over a public status page, `component_health` and
`unresolved_incidents`, and one agent, `vendor-triage`, that says whether a failing pipeline is
explained by an outage of the code host. No secret, no setting, no server to host.

| File | What it is |
| --- | --- |
| `bundle.yaml` | the bundle |
| `fixtures/component_health.json` | a recorded call of `component_health` and the answer it must map to |
| `fixtures/unresolved_incidents.json` | the same for `unresolved_incidents` |

```
alex bundle validate --file bundle.yaml
alex bundle test --file bundle.yaml                 # replays both fixtures, no network
alex bundle test --file bundle.yaml --live --tool component_health
alex bundle upload --file bundle.yaml               # needs "alex login"; prints the steps left
```

The same over MCP: `mcp_connection_show view=bundle_check bundle=<text>`, then
`mcp_connection_run action=bundle_upload bundle=<text>` and
`mcp_connection_run action=bundle_enable connection=vendor-status`.
