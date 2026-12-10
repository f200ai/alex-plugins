# Writing an Agent Alex plugin

From an empty directory to a plugin Alex calls, in eight steps: init, fixtures, test, dev, call,
lint, doctor, deploy. Every helper is in [sdk-reference.md](sdk-reference.md); the manifest the SDK
generates for you is in [manifest.md](manifest.md).

## Bundle or SDK plugin

Alex runs two kinds of plugin. Start with the lighter one that does the job.

| You need | Bundle ([bundles.md](bundles.md)) | SDK plugin (this guide) |
| --- | --- | --- |
| One HTTPS request per tool, JSON in and out | yes | yes |
| Several requests per tool, paging, joins | no | yes |
| A computed answer: a verdict, a count, a diff | no (field mapping only) | yes |
| A protocol other than HTTPS JSON (TLS handshake, SQL, gRPC, files) | no | yes |
| Secrets in headers only | yes | yes |
| Settings per connection (`config`) | no | yes |
| Your own process, image and deployment | not needed | needed |
| Fixture mode for demos and agent tests | no | yes |
| Install from git with auto sync | yes | no (ship an image) |

Rule: if every tool is "send this request, map these fields", write a bundle. As soon as a tool
needs code, write an SDK plugin.

## Pick each tool's tier

The tier is your claim about what a tool does; Alex applies its approval rules to it and refuses a
plugin whose tier is lower than its MCP annotations say.

| The tool | Tier | Default access | In the handler |
| --- | --- | --- | --- |
| Reads only; repeating it changes nothing | `read` | `allow` | Nothing extra. |
| Writes something a person can undo or correct (a ticket, a label, a scale-up, a draft) | `change` | `ask` | `requireApproval(ctx)` first. |
| Deletes, overwrites, or cannot be undone | `destructive` | `deny` | `requireApproval(ctx)` first; consider `requireGroup`. |

A "draft" in another system is a `change`: it is a real record there. When in doubt, take the
higher tier; a higher tier only tightens the gate. Mark a tool `idempotent: true` when repeating a
call with the same arguments has no further effect; it sets the MCP `idempotentHint`.

## Install

The SDK is not published to npm or PyPI. Get it from the public repository
[github.com/f200ai/alex-plugins](https://github.com/f200ai/alex-plugins):

```bash
git clone https://github.com/f200ai/alex-plugins
(cd alex-plugins/sdk/plugin-ts && npm ci && npm run build)
# in your plugin: npm install file:../alex-plugins/sdk/plugin-ts zod
# Python instead:
uv add "alex-plugin @ git+https://github.com/f200ai/alex-plugins#subdirectory=sdk/plugin-py"
```

`alex plugin init` sets this up for you. The `alex` CLI comes with your Alex install. A TypeScript
plugin needs Node.js 22 or newer and npm, a Python plugin needs uv; `alex plugin doctor` checks them.

## The flow

| Step | Command | Done when |
| --- | --- | --- |
| 1. Init | `alex plugin init --lang ts --name acme-cmdb --template read` | A directory with a plugin, a test and `plugin.yaml`. |
| 2. Fixtures | edit `fixtures` in the plugin | Every tool has a fixture. |
| 3. Test | `alex plugin test` | The tests pass and `plugin.yaml` equals the served manifest. |
| 4. Dev | `alex plugin dev` | The plugin serves on loopback with caller tokens checked. |
| 5. Call | `alex plugin call service_owner_find --args '{"service":"checkout"}'` | The answer you expect, from the fixture or the real system. |
| 6. Lint | `alex plugin lint` | No findings. |
| 7. Doctor | `alex plugin doctor --url https://plugin.example.com/mcp` | The deployed plugin is ready and reachable as Alex will reach it. |
| 8. Deploy | your deployment, then `alex plugin register` | Alex lists the tools for review. |

### 1. Init

```bash
alex plugin init --lang ts --name acme-cmdb --template read --dir acme-cmdb
```

| Flag | Meaning |
| --- | --- |
| `--lang` | `ts` or `python`. |
| `--name` | The manifest name: 2 to 64 of `a-z`, `0-9`, `-`, starting with a letter. |
| `--template` | `read` (one read tool), `http` (a read tool over `ctx.http` with paging), `change` (a change tool behind `requireApproval`), `verdict` (a read tool that returns a verdict and an envelope). |
| `--from-openapi <file or URL>` | Instead of `--template`, TypeScript only: one tool per OpenAPI 3 operation, tier by method (GET and HEAD `read`, others `change`, DELETE `destructive`), input from the path and query parameters and the JSON body, egress and the default base URL from the first `https` server, the credential from the first bearer, OAuth 2, OpenID Connect or API key scheme. An operation whose body is not JSON is skipped, and header parameters are not sent; `plugin.ts` names both in comments. With no `https` server the base URL setting is required and `egress` is empty. Writes a fixture per tool, a refusal fixture per change tool and a test. Review every tier before you go on. |
| `--operations <ids>` | With `--from-openapi`: only these operations, by `operationId` or tool name, comma-separated. |
| `--dir` | Target directory; default `./<name>`. It must be empty or absent. |

### 2. Fixtures

Give every tool a fixture, so the plugin answers without the upstream system. Fixtures are built
from the arguments, the caller and constants, never from `ctx.http` or a secret: that is what makes
fixture mode safe to run anywhere. Keep `requireApproval(ctx)` in the fixture of a change tool.

```ts
fixtures: {
  service_owner_find: (args, ctx) => ({
    ...ctx.envelope({ subject: `service ${(args as { service: string }).service}`, source: 'cmdb', complete: true }),
    team: 'payments',
  }),
},
```

### 3. Test

```bash
alex plugin test
```

Runs the plugin's own tests (`npm test` or `uv run pytest`), then serves the plugin (in fixture mode
when `fixtures/*.json` exist) with a local signing key and checks that the served manifest equals
`plugin.yaml`, that the listed tools match it, that every tool answers its fixtures, and that a call
without a caller token is refused. It prints one row per check, then `N of M checks passed`; each
failed row is a finding. Write the tests with the
[testing kit](sdk-reference.md#testing-kit): mock `ctx.http` by host and path, call with and
without `approval`, and assert on `structured` and `refusal`.

### 4. Dev

```bash
alex plugin dev            # the real handlers; secrets and settings from the environment
alex plugin dev --fixtures # fixture mode
```

Serves the plugin on `127.0.0.1` with a local signing key, as the testing kit does, so caller tokens
are checked exactly as in production. It prints the MCP URL, the issuer, the tools and a token, and
runs until Ctrl-C. It does not watch files: stop and start it again after a change.

### 5. Call

```bash
alex plugin call service_owner_find --args '{"service":"checkout"}'
alex plugin call change_ticket_create --args '{"service":"checkout","summary":"pool 200"}' --approval
alex plugin call change_ticket_create --args '{"service":"checkout","summary":"pool 200"}' --groups sre,payments-admins
```

Calls the plugin started by `dev` (in the same `--dir`) with a token minted like Alex's. `--approval`
adds an approval id; `--groups` sets the caller's groups (default `plugin-developers`). It prints the
structured result, or a finding whose rule is the refusal reason (`tool_error` for an error without
one).

### 6. Lint

```bash
alex plugin lint
```

Reads `plugin.yaml`, `fixtures/` and the source (tests and `node_modules` left out) without starting
the plugin. The rules:

| Rule | Finding |
| --- | --- |
| `manifest`, `manifest_missing` | `plugin.yaml` is invalid or absent. |
| `destructive_name` | A tool named `delete`, `remove`, `purge`, ... is not `destructive`. |
| `read_tool_writes` | A `read` tool is named like a change (`create`, `update`, `set`, ...). |
| `no_examples` | A tool has no example call. |
| `description_short`, `description_style` | A description under 20 characters, or not one sentence. |
| `change_without_approval` | A `change` or `destructive` tool, and the source never calls `requireApproval`. |
| `no_refusal_fixture` | A `change` or `destructive` tool without a fixture that expects `approval_required`. |
| `fixture_upstream` | A fixture calls `ctx.http` or reads a secret. |
| `direct_http` | A bare `fetch(` in TypeScript, or an import of `requests`, `httpx`, `aiohttp`, `urllib3` or `urllib.request` in Python, instead of `ctx.http` (path `file:line`). |
| `egress_missing`, `egress_unused` | A URL host in the code missing from `egress`, or an `egress` host nothing names. |

Whether the running plugin lists exactly the declared tools is a check of `alex plugin test`.

### 7. Doctor

```bash
alex plugin doctor --url https://plugin.example.com/mcp
```

Without `--url` it checks this machine and the directory: the manifest, the toolchain (Node.js 22+ and
npm, or uv), the SDK dependency, fixtures and a `Dockerfile`. With `--url` it also checks the running
plugin the way Alex reaches it: `/healthz`, `/readyz` with one finding per reason (an unset secret or
setting, keys of the issuer never fetched), an MCP session, and the served manifest against
`plugin.yaml`. Run it after every deployment.

### 8. Deploy

Build an image from the plugin (the template ships a `Dockerfile`) and run it with your deployment.
It needs:

| Environment | Value |
| --- | --- |
| `ALEX_ISSUER` | The base URL of your Alex install. |
| `ALEX_PLUGIN_AUDIENCE` | `plugin:<connection id>`, printed by `alex plugin register`. |
| `ALEX_JWKS_URL` | Only when the keys are not at `<ALEX_ISSUER>/.well-known/jwks.json`. |
| `PORT` | Where MCP listens; default 8080. |
| each secret | By its declared name, from your secret store. |
| each setting | By its declared name, as set on the connection in Alex. |

Outbound traffic should leave only to the hosts in `egress`. The plugin can start before
`connection_id` is known; it answers `/readyz` with 503 until its configuration is complete.

```bash
alex plugin register --dir . --url https://plugin.example.com/mcp
```

asks Alex to add the connection, and prints its id, the audience and the issuer. Set the audience,
restart the plugin, and refresh the connection in Alex: its tools wait for an admin's review.
Secrets and settings are set on the connection in Alex.

## Machine output

Every command takes `--json` and then prints one JSON object instead of text:

```json
{
  "command": "lint",
  "subject": "acme-cmdb@0.2.0",
  "ok": false,
  "findings": [
    {
      "rule": "change_without_approval",
      "path": "tools[1]",
      "message": "change tool change_ticket_create, and the source never calls requireApproval",
      "fix": "call requireApproval(ctx) (Python: require_approval(ctx)) first in the handler and in its fixture"
    }
  ]
}
```

`ok` is true only when `findings` is empty. Every finding names its `rule`, the `path` it concerns,
a `message` and a `fix`, and the list is sorted by path and rule. Exit status: 0 ok, 1 not ok, 2 a
usage error. Without `--json`, the last line is always `alex plugin <command>: ok` or
`alex plugin <command>: not ok, <n> findings`, so a script or an agent can read the verdict from
one line.

## Rules worth knowing early

- Every outbound request goes through `ctx.http`: it enforces egress, timeouts, retries and the
  size cap, and turns failures into refusals Alex understands.
- Return verdicts and counts, not lists for the model to total. Name the subject, the source and its
  age in every answer: `ctx.envelope`.
- Refuse with a reason (`ToolRefusal`), do not throw strings: a crash tells Alex nothing.
- Never log a secret, a token or the raw arguments; the SDK does not either.
- Regenerate `plugin.yaml` (`npm run manifest` or `uv run plugin.py manifest`) after any tool change
  and commit it.
