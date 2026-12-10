# cmdb: a read and an approved change against a CMDB

Two tools against a CMDB over HTTPS. Fixture mode answers without any CMDB, so a demo needs no
customer system.

| Tool                   | Tier   | What it does                                                    |
| ---------------------- | ------ | --------------------------------------------------------------- |
| `service_owner_find`   | read   | Owner team, email, on-call and tier of a service.               |
| `change_ticket_create` | change | Opens a change ticket as the caller. Alex asks for an approval. |

Files: `plugin.ts` (the plugin and its fixtures), `plugin.yaml` (the manifest, generated and checked by
`test/cmdb-example.test.ts`), `Dockerfile` and `docker-compose.yaml` (the runtime).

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

    npm ci && npm run build:examples
    CMDB_TOKEN=... ALEX_ISSUER=... ALEX_PLUGIN_AUDIENCE=plugin:... node dist-examples/examples/cmdb/plugin.js

or with fixtures in a container: `docker compose -f examples/cmdb/docker-compose.yaml up --build -d`.
`GET /readyz` answers 503 and names what is missing while the token or the JWKS is not there.

The change tool calls `requireApproval(ctx)`: a call that names no approval is refused as
`approval_required` before any request, so a gateway that skipped its approval gate still writes
nothing. The demo, step by step: `docs/plugins/poc-runbook.md`. The automated version: `tests/plugine2e`.
