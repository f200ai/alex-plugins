# tls-guard

A read-only plugin bundle: one tool, `certificates`, over the public certificate transparency
search, and one agent, `cert-expiry`, that reports the certificates that expire soonest. No secret,
no setting, no server to host.

| File | What it is |
| --- | --- |
| `bundle.yaml` | the bundle |
| `fixtures/certificates.json` | one recorded call of `certificates` and the answer it must map to |

```
alex bundle validate --file bundle.yaml
alex bundle test --file bundle.yaml                 # replays the fixture, no network
alex bundle test --file bundle.yaml --live --tool certificates --args '{"domain":"example.com"}'
alex bundle upload --file bundle.yaml               # needs "alex login"; prints the steps left
```

The same over MCP: `mcp_connection_show view=bundle_check bundle=<text>`, then
`mcp_connection_run action=bundle_upload bundle=<text>` and
`mcp_connection_run action=bundle_enable connection=tls-guard`.
