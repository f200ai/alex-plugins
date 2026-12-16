# asset-inventory

A read-only plugin bundle that uses a **secret**, a setting and pagination: `assets_list` reads the
assets of a region from `inventory.example.com`, sends `INVENTORY_TOKEN` as a bearer token, takes
the region from the setting `REGION` (default `eu`) and follows the cursor to the end of the list.
The answer carries `pages`, and `complete: true` only when the upstream named no further page.

| File | What it is |
| --- | --- |
| `bundle.yaml` | the bundle |
| `fixtures/assets_list.json` | a recorded two-page call: the requests the tool must send, the responses, the expected answer |

The fixture holds a stand-in for the secret, never a real value. It also pins that the token goes
out in the `Authorization` header of every page.

```
alex bundle validate --file bundle.yaml
alex bundle test --file bundle.yaml                 # replays the fixture, no network
ALEX_BUNDLE_SECRET_INVENTORY_TOKEN=... alex bundle test --file bundle.yaml --live --tool assets_list --config REGION=us
alex bundle upload --file bundle.yaml               # needs "alex login"; prints the steps left
```

After upload, over MCP:

```
mcp_connection_run action=secret_set connection=asset-inventory secret=INVENTORY_TOKEN   # answers with a one-time link; the value is typed into the form, never passed as an argument
mcp_connection_run action=config_set connection=asset-inventory setting=REGION value=us  # optional: the default is eu
mcp_connection_run action=bundle_enable connection=asset-inventory
mcp_connection_show view=bundle connection=asset-inventory                               # ready: true when nothing is left
```
