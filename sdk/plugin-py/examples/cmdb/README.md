# acme-cmdb: a read and an approved change against a CMDB

The Python port of `sdk/plugin-ts/examples/cmdb`: the same two tools against a CMDB over HTTPS, the same
manifest and the same fixtures. Fixture mode answers without any CMDB, so a demo needs no customer system.

| Tool                   | Tier   | What it does                                                    |
| ---------------------- | ------ | --------------------------------------------------------------- |
| `service_owner_find`   | read   | Owner team, email, on-call and tier of a service.               |
| `change_ticket_create` | change | Opens a change ticket as the caller. Alex asks for an approval. |

Files: `plugin.py` (the plugin and its fixtures), `plugin.yaml` (the manifest, generated and checked by
`tests/test_cmdb_example.py`), `fixtures/` (the calls `alex plugin test` makes).

## Environment

| Variable               | Kind    | Meaning                                                                        |
| ---------------------- | ------- | ------------------------------------------------------------------------------ |
| `CMDB_TOKEN`           | secret  | Bearer token of the CMDB API. Required, except in fixture mode.                |
| `CMDB_URL`             | setting | Base URL of the CMDB. Default `https://cmdb.example.com`; its host is egress.  |
| `PORT`                 | runtime | Listen port. Default 8080.                                                     |
| `ALEX_ISSUER`          | runtime | Base URL of the Alex install; caller tokens are checked against its JWKS.      |
| `ALEX_PLUGIN_AUDIENCE` | runtime | `plugin:<connection id>`, known once the connection is registered in Alex.     |
| `ALEX_JWKS_URL`        | runtime | Optional: where the JWKS is, when not `<issuer>/.well-known/jwks.json`.        |
| `ALEX_PLUGIN_FIXTURES` | runtime | `1`: tools answer with fixtures marked `source: fixture`. Callers are checked. |
| `CMDB_PLUGIN_CALLER`   | example | `insecure-dev`: check no token, listen on loopback only. Dev installs.         |

## Run

    uv sync
    CMDB_TOKEN=... ALEX_ISSUER=... ALEX_PLUGIN_AUDIENCE=plugin:... uv run plugin.py

`GET /readyz` answers 503 and names what is missing while the token or the JWKS is not there.
`uv run plugin.py manifest` rewrites `plugin.yaml` from the code.

## Check

    ALEX_PLUGIN_FIXTURES=1 alex plugin test

`alex plugin test` must end with `alex plugin test: ok`. The fixtures in `fixtures/` expect fixture mode:
`change_ticket_create.json` carries an approval and gets ticket `CHG-0001`;
`change_ticket_create.unapproved.json` carries none and is refused.

The change tool calls `require_approval(ctx)`: a call that names no approval is refused as
`approval_required` before any request, so a gateway that skipped its approval gate still writes
nothing. The calls against a CMDB, with its answers mocked, are covered by `tests/test_cmdb_example.py`.
