# petstore-openapi

What `alex plugin init --from-openapi` makes from an OpenAPI 3 document: `openapi.yaml` (an example Petstore
API on `petstore.example.com`) became `plugin.ts`, `plugin.yaml`, `fixtures/` and `test/` with

```sh
alex plugin init --from-openapi openapi.yaml --name petstore-openapi
```

The files are the generator's output with three changes: `@f200/alex-plugin` is the repository's
`file:../../../sdk/plugin-ts`, prettier and the `check` script are added as in the other examples, and the
template's `AGENTS.md`, `CLAUDE.md` and `.github/workflows/ci.yml` are left out.

| Operation              | Tool         | Tier          | Default access |
| ---------------------- | ------------ | ------------- | -------------- |
| `GET /pets`            | `list_pets`  | `read`        | `allow`        |
| `POST /pets`           | `create_pet` | `change`      | `ask`          |
| `GET /pets/{petId}`    | `get_pet`    | `read`        | `allow`        |
| `DELETE /pets/{petId}` | `delete_pet` | `destructive` | `deny`         |

Tiers come from the HTTP method only; review each before you register a generated plugin. The bearer
token is the secret `PETSTORE_OPENAPI_API_TOKEN`; the base URL is the setting `PETSTORE_OPENAPI_BASE_URL`,
by default the document's server, whose host is the one `egress` entry.

```sh
(cd ../../../sdk/plugin-ts && npm ci && npm run build)   # once: the SDK is a file: dependency
npm install && npm run check && npm test
alex plugin lint && alex plugin test
ALEX_PLUGIN_FIXTURES=1 npm start                          # MCP on :8080/mcp
```

To regenerate after a change to `openapi.yaml`, run the init command into an empty directory and copy
the files over; `--operations listPets,getPet` limits the tools.
