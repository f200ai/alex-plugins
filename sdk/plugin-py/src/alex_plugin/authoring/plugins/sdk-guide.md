# Writing an Agent Alex plugin

From an empty directory to a plugin Alex calls, in eight steps: init, fixtures, test, dev, call,
lint, doctor, deploy. Every helper is in [sdk-reference.md](sdk-reference.md); the manifest the SDK
generates for you is in [manifest.md](manifest.md).

An SDK plugin is your own running server at an https URL your Alex install can reach. Alex does not
host uploaded plugin code: you deploy and operate the server (step 8), and Alex connects to it.
Only a bundle is uploaded.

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
| Install from git, with diff, policy and rollback ([plugins-from-git.md](plugins-from-git.md)) | yes | no (ship an image) |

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

`alex plugin init` sets this up for you: a TypeScript plugin depends on
`file:../alex-plugins/sdk/plugin-ts`, so create it beside the clone (or change the path in its
`package.json`), and a Python plugin pins the SDK tag of the public repository. A TypeScript plugin
needs Node.js 22 or newer and npm, a Python plugin needs uv; `alex plugin doctor` checks them.

## Get the alex CLI

Every release of the public repository carries the `alex` CLI as `alex-<os>-<arch>` for `linux` and
`darwin`, `amd64` and `arm64`, with `SHA256SUMS`. It is distributed there only: there is no npm,
PyPI or Homebrew package. Download the binary of your platform and the checksums, check, install:

```bash
os=$(uname -s | tr '[:upper:]' '[:lower:]')
arch=$(uname -m); case "$arch" in x86_64) arch=amd64 ;; aarch64) arch=arm64 ;; esac
base=https://github.com/f200ai/alex-plugins/releases/latest/download
curl -fsSLO "$base/alex-$os-$arch"
curl -fsSLO "$base/SHA256SUMS"
grep " alex-$os-$arch\$" SHA256SUMS | shasum -a 256 -c -   # must print: alex-<os>-<arch>: OK
install -m 0755 "alex-$os-$arch" /usr/local/bin/alex      # or any directory on your PATH
```

For a fixed release, replace `latest/download` with `download/<tag>`. Do not install a binary whose
checksum line is not `OK`.

`alex plugin init`, `validate`, `lint`, `test`, `dev` and `call` work on your machine alone. The
commands that talk to an Alex install (`alex plugin register`, `alex plugin doctor --url`) need its
address and a token:

```bash
export ALEX_URL=https://alex.example.com                 # the base URL of your install
export ALEX_TOKEN=$(alex login --email you@example.com)  # prints the token
```

`alex login` reads the password from `ALEX_AUTH_PASSWORD` or, when that is unset, from standard
input; add `--code <code>` when the user has a second factor.

## Authoring skills and guides

The same authoring kit ships in four places, all copies of one source made by
`integrations/agent-clients/sync.sh`:

- **Both SDK packages.** The agent skills plugin-author, bundle-author, agent-author, workflow-author and
  plugins-from-git (`skills/<name>/SKILL.md`), these guides (`plugins/*.md`) and the worked examples
  (`plugins/examples/*`, workflow-approval.yaml among them). TypeScript: `authoring/` in
  `@f200/alex-plugin`, readable as `@f200/alex-plugin/authoring/...`. Python: `alex_plugin/authoring/`,
  readable with `importlib.resources.files("alex_plugin") / "authoring"`. Copy a skill folder into your
  agent client's skills folder (for Claude Code, `.claude/skills/`).
- **The MCP server.** The skills over the skills extension, the guides and examples as
  `aidevops://reference` resources, and the `/plugin_new`, `/bundle_new`, `/agent_new` and
  `/workflow_new` prompts.
- **The web console.** Setup, Dev Kit, Authoring reference (`/dev-kit/authoring`) lists every skill and
  document with a Copy button for each, and the commands that connect a client to the MCP server.
- **The agent client bundles** for Claude Code, Codex and Cursor in `integrations/agent-clients`.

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

Outbound traffic should leave only to the hosts in `egress`. The plugin does not start without
`ALEX_ISSUER` and `ALEX_PLUGIN_AUDIENCE`, and the connection id is known only after the add: start
it the first time with the placeholder `ALEX_PLUGIN_AUDIENCE=plugin:unregistered`. It then serves
its manifest and `tools/list`, which is all the checks and the add need, refuses every tool call,
and answers `/readyz` with 503 until the rest of its configuration is complete.

```bash
alex plugin register --dir . --url https://plugin.example.com/mcp
```

asks Alex to add the connection, and prints its id, the audience and the issuer. Set the audience,
restart the plugin, and refresh the connection in Alex: its tools wait for an admin's review.
Secrets and settings are set on the connection in Alex.

### 9. After register: secrets, config, enable, verify

Each step is one MCP call to the install (`alex mcp` serves its MCP endpoint to a local agent):

| Step | MCP call |
| --- | --- |
| Refresh the tools after the restart | `mcp_connection_run action=refresh connection=<name>` |
| Set each declared secret | `mcp_connection_run action=secret_set connection=<name> secret=<NAME>`: answers with a one-time link to a form where a person types the value; the value is never an argument |
| Set each declared setting | `mcp_connection_run action=config_set connection=<name> setting=<NAME> value=<value>` |
| See what is left | `mcp_connection_show view=plugin_secrets connection=<name>` (each secret set or not, `all_set`) and `mcp_connection_show view=plugin_config connection=<name>` (each setting, `ready`); the answer of the register call itself carries `next_steps`, the calls still to make, in order |
| Enable the reviewed tools | `mcp_connection_run action=tools_set connection=<name> all=true enabled=true`, or one tool with `action=tool` |
| Verify | call a tool, then `mcp_connection_show view=calls connection=<name>` lists the call with its outcome |

An empty `next_steps` means nothing is left. A bundle has the same path with no
server to host: [bundles.md](bundles.md), and `alex bundle init | validate | test | upload` is its
CLI.

Without the CLI, register and the steps before it are MCP calls too on the install, in this order, with the plugin
running on `ALEX_ISSUER=<base URL of the install>` and `ALEX_PLUGIN_AUDIENCE=plugin:unregistered`:

```
mcp_connection_show view=plugin_check manifest=<text of plugin.yaml>
mcp_connection_show view=plugin_check manifest=<text of plugin.yaml> url=<https url>/mcp
mcp_connection_run action=add kind=plugin name=<name> url=<https url>/mcp
mcp_connection_run action=refresh connection=<name>
mcp_connection_show view=plugin_secrets connection=<name>
mcp_connection_show view=plugin_config connection=<name>
mcp_connection_show view=catalog connection=<name>
mcp_connection_run action=only_enable connection=<name>
mcp_connection_show view=upstream_call connection=<name> tool=<tool> arguments={...}
```

- `plugin_check` is `alex plugin validate` and, with `url`, `alex plugin doctor --url` plus the
  listed tools against the manifest: `ok`, the checks `passed`, `failed` and `not_run`, and
  `findings` as `{rule, path, message, fix}`. It stores nothing. The manifest alone needs read
  access; a `url` needs the permission to manage connections. A URL that does not answer is
  `ok: false`, and the findings name the URL and the failed checks.
- `add` answers `added.plugin` with `connection_id`, `audience` (`plugin:<connection id>`),
  `issuer`, `jwks_url` and `tools_to_review`, as `alex plugin register` prints them. Replace the
  placeholder: set `ALEX_ISSUER` and `ALEX_PLUGIN_AUDIENCE` from them and restart the plugin
  before the refresh.
  Where approvals are on, the first `add` answers `applied: false` with the review URL; run the
  same call again once another person approved it.
- The address guard refuses a loopback or public address unless `allowed_host` is the URL's own
  host; give it on `plugin_check` and on `add` alike.
- `secret_set` never takes a value as an argument: it asks for the value in a masked form (MCP
  elicitation) or answers with a one-time link to the secret form; `config_set` sets a declared
  setting.
- The MCP workflow `plugin_onboarding` gives an agent these steps in order.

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
