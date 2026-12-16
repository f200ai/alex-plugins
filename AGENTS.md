# Entry file for agents that extend Agent Alex

Start here. You are adding tools (and optionally agents) to an Agent Alex install. There are two
ways; pick one first, then follow its path top to bottom. Every step names the exact CLI command and
the exact MCP call. The CLI is the `alex` binary of the install; the MCP calls go to the install's
MCP endpoint (`alex mcp` serves it to a local agent on stdin/stdout).

## 1. Decide: bundle or plugin

| Choose | When | You write | You host |
| --- | --- | --- | --- |
| **Bundle** | Each tool is one HTTPS request to a JSON API: a GET to read, a POST/PUT/PATCH/DELETE to change. Auth is a bearer token, basic auth, a header or a query key. | one `bundle.yaml` | nothing: Alex sends the request |
| **Plugin** | A tool needs code: several requests, a computation, a verdict, a non-JSON or non-HTTPS upstream, a protocol of its own. | an MCP server on the TypeScript or Python SDK, plus the generated `plugin.yaml` | the server, reachable by Alex over HTTPS |

When both fit, choose the bundle: there is no server to run and nothing to deploy.

## 2. The bundle path

| Step | CLI | MCP call |
| --- | --- | --- |
| Scaffold | `alex bundle init --name <name> --template read\|secret\|change\|agent` | none |
| Implement | edit `bundle.yaml`; the schema is [docs/bundle.schema.json](docs/bundle.schema.json), the guide [docs/bundles.md](docs/bundles.md) | none |
| Check | `alex bundle validate --file bundle.yaml` | `mcp_connection_show view=bundle_check bundle=<text>` |
| Test offline | `alex bundle test --file bundle.yaml` (replays `fixtures/*.json`, no network) | none |
| Test live | `alex bundle test --file bundle.yaml --live --tool <tool> --args '<json>'` | `mcp_connection_run action=bundle_test bundle=<text> tool=<tool> arguments=<json>` (read tools only) |
| Host | nothing to host | none |
| Upload | `alex login`, then `alex bundle upload --file bundle.yaml` | `mcp_connection_run action=bundle_upload bundle=<text>` |
| Secrets | none: a value is never a flag or an argument | `mcp_connection_run action=secret_set connection=<name> secret=<NAME>` answers with a one-time link to a form; a person types the value there |
| Config | none | `mcp_connection_run action=config_set connection=<name> setting=<NAME> value=<value>` |
| Status | `alex bundle status <connection>`: each declared secret `set`, `unset` or `unknown`, each declared setting `set`, `default`, `unset` or `invalid`; never a value, a length or a hash; not ok while a required one is missing | `mcp_connection_show view=plugin_secrets connection=<name>` and `view=plugin_config connection=<name>` |
| Enable | none | `mcp_connection_run action=bundle_enable connection=<name>` |
| Verify | none | `mcp_connection_show view=bundle connection=<name>` (`ready: true`, no `next_steps`), call a tool, then `mcp_connection_show view=calls connection=<name>` |

Rules of a bundle:

- Every answer of upload, enable and `view=bundle` carries `next_steps`: the calls that are left,
  in order. Follow them; `ready: true` with an empty list means done.
- Every host a request goes to is listed in `egress`, exactly. https and port 443 only.
- A secret is declared by name under `secrets` and sent through `request.auth` or
  `{{secret.NAME}}` in a header. Its value never appears in the document, a fixture or a result.
- A setting that is not secret is declared under `config` and used as `{{config.NAME}}`.
- A `read` tool sends GET. A `change` or `destructive` tool waits for a human approval by default.
- Record one fixture per tool in `fixtures/<tool>.json`: the request the tool must send, the
  recorded response, the expected answer. A fixture holds a stand-in for a secret, never a value.
- You are done only when the last line of `alex bundle validate` is `alex bundle validate: ok` and
  the last line of `alex bundle test` is `alex bundle test: ok`. Each finding names what to fix;
  `--json` prints them as `{rule, path, message, fix}`.
- Start from the closest example: `examples/plugins/asset-inventory` (secret, setting,
  pagination), `examples/plugins/maintenance-notes` (change tool), `examples/plugins/queue-depth`
  (agent).

## 3. The plugin path

The CLI column uses the `alex` CLI from a release of this repository (README.md, section Get the
alex CLI).

| Step | CLI | MCP call |
| --- | --- | --- |
| Scaffold | `alex plugin init --name <name> --lang ts\|python --template read\|http\|change\|verdict` | none |
| Implement | edit the plugin source, then regenerate the manifest: `npm run manifest` or `uv run plugin.py manifest` | none |
| Check | `alex plugin validate` and `alex plugin lint` | `mcp_connection_show view=plugin_check manifest=<text of plugin.yaml>`, with `url=<https url>/mcp` once it runs (section 5) |
| Test | `alex plugin test` (runs the plugin's tests, starts it, calls every fixture) | none |
| Try locally | `alex plugin dev --fixtures`, then `alex plugin call <tool> --args '<json>'` | none |
| Host | build the image and run it where Alex reaches it over HTTPS; `alex plugin doctor --url <url>` checks it as Alex sees it | none |
| Register | `alex login`, then `alex plugin register --url <url>` | `mcp_connection_run action=add kind=plugin name=<name> url=<url>` |
| Wire the caller check | set the audience (`plugin:<connection id>`) and the issuer that register prints as `ALEX_PLUGIN_AUDIENCE` and `ALEX_ISSUER` of the deployment, restart it, then refresh: `mcp_connection_run action=refresh connection=<name>` | none |
| Secrets | none: a value is never a flag or an argument | `mcp_connection_run action=secret_set connection=<name> secret=<NAME>` answers with a one-time link to a form |
| Config | none | `mcp_connection_run action=config_set connection=<name> setting=<NAME> value=<value>` |
| Status | `alex plugin status <connection>`: the same read-only report as `alex bundle status` | `mcp_connection_show view=plugin_secrets connection=<name>` and `view=plugin_config connection=<name>` |
| Enable | none | `mcp_connection_run action=tools_set connection=<name> all=true enabled=true`, or one tool with `action=tool` |
| Verify | none | `mcp_connection_show view=one connection=<name>`, call a tool, then `mcp_connection_show view=calls connection=<name>` |

Register first, deploy second: the audience exists only after the plugin is registered, and a
plugin started without it refuses every call.

### Install the SDK from this repository

Never install the SDK from npm or PyPI; it is published only here.

- TypeScript: clone this repository, run `npm ci && npm run build` in `sdk/plugin-ts`, and depend
  on it by path: `"@f200/alex-plugin": "file:<path to clone>/sdk/plugin-ts"`. npm cannot install a
  git subdirectory, so never write a `git+https://...` dependency for it.
- Python: `uv add "alex-plugin @ git+https://github.com/f200ai/alex-plugins#subdirectory=sdk/plugin-py"`.

### The contract of a plugin

- The manifest is generated from the plugin definition (`definePlugin` / `define_plugin`), never
  written by hand. The running plugin serves the same manifest as the MCP resource
  `alex-plugin://manifest`, and Alex governs from that, not from the file.
- Every tool the server lists is declared in the manifest, and every declared tool is listed.
- Each tool has a `tier`. The SDK derives the MCP annotations and the `default_access` from it;
  never write annotations by hand.
- Secrets are declared by name and read only through `ctx.secrets`. A value never appears in code,
  fixtures, logs, results or the manifest.
- Settings that are not secret (a base URL, a region, a limit) are declared under `config` with a
  type; they arrive as environment variables under their declared names.
- Every host the plugin calls is listed in `egress`, exactly. An absent list means the plugin
  reaches nothing. Every outbound request goes through `ctx.http`.
- `audit.arguments` is `hash` or `redacted`; there is no mode that stores arguments as sent.

The full reference: [docs/manifest.md](docs/manifest.md); the schema:
[docs/plugin.schema.json](docs/plugin.schema.json); the guide: [docs/sdk-guide.md](docs/sdk-guide.md);
both SDKs side by side: [docs/sdk-reference.md](docs/sdk-reference.md).

You are done only when the last line of `alex plugin test` is `alex plugin test: ok`.

## 4. Tiers and default access (bundles and plugins)

| Tier          | The tool                                           | MCP annotations                    | `default_access` |
| ------------- | -------------------------------------------------- | ---------------------------------- | ---------------- |
| `read`        | Observes. Changes nothing in the system it calls.  | `readOnlyHint: true`               | `allow`          |
| `change`      | Changes something that can be undone or corrected. | `readOnlyHint: false`, `destructiveHint: false` | `ask` |
| `destructive` | Deletes, overwrites, or cannot be undone.          | `destructiveHint: true`            | `deny`           |

`default_access` is what happens to a call before an admin sets a policy for the tool. There is no
`draft` tier: a tool that creates a draft in the customer's system declares `change`. When unsure,
pick the higher tier; a tier below what the tool does fails the check.

## 5. Checking a plugin without the CLI

When the `alex` CLI is not present, check through the MCP connection of the install instead:

1. `mcp_connection_show view=plugin_check manifest=<text of plugin.yaml>`: manifest v1, the same
   validation as `alex plugin validate`.
2. With the plugin running at a URL the install can reach, add `url=<https url>/mcp`: `/healthz`,
   `/readyz`, an MCP session, the served manifest against the text, and each listed tool's tier
   against its annotations. A loopback or public address also needs `allowed_host`, the URL's host.
   The plugin does not start without `ALEX_ISSUER` and `ALEX_PLUGIN_AUDIENCE`; before it is added,
   start it with `ALEX_ISSUER=<base URL of the install>` and `ALEX_PLUGIN_AUDIENCE=plugin:unregistered`.
3. You are done only when the answer says `ok: true` with nothing in `failed` or `not_run`.
   `findings` are `{rule, path, message, fix}`; an unreachable URL is `ok: false`, never a pass.

It runs no fixtures: `npm test` (or `uv run pytest`) in the plugin still has to pass. Connecting
the plugin afterwards is in `README.md`, "Connect it to Alex".

## 6. Do

- Start from an example in `examples/plugins` that is closest to the task.
- Name tools `<object>_<verb>` in lowercase with underscores.
- Return verdicts and counts, not lists for the model to total; say whether a list is complete.
- Plugin: give every tool an `output` schema, add a fixture per tool and one `"is_error": true`
  fixture per tool for an input it must refuse, pass `ctx.signal` to every outgoing request, log
  through `ctx.log`, take the caller from `ctx.caller`, keep the image non-root with a read-only
  root filesystem.

## 7. Don't

- Don't pass a secret value as a flag, a tool argument or a fixture value, and don't log one.
- Don't edit `plugin.yaml` by hand or write MCP annotations yourself.
- Don't call a host that is not in `egress`, and don't widen `egress` with hosts you don't need.
- Don't trust a user id passed in arguments.
- Don't use the `insecure-dev` caller mode outside a local test.
- Don't change a fixture's `expect` just to make a test pass.
- Don't report success without the `ok` verdict line of the test command.

The SDK conformance suite in `sdk/conformance` is what the SDKs themselves pass (`npm test` in
`sdk/plugin-ts`, `uv run pytest` in `sdk/plugin-py`). Run it when you change an SDK, not when you
write a plugin.
