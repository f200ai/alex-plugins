# Rules for agents that generate Agent Alex plugins

You are writing a plugin for Agent Alex: an MCP server built on one of the SDKs in this repository,
plus its manifest, `plugin.yaml`. Alex enforces the manifest on every call. Follow these rules
exactly; a plugin that breaks one is refused when it is registered or tested.

## Install the SDK from this repository

Never install the SDK from npm or PyPI; it is published only here.

- TypeScript: clone this repository, run `npm ci && npm run build` in `sdk/plugin-ts`, and depend
  on it by path: `"@f200/alex-plugin": "file:<path to clone>/sdk/plugin-ts"`. npm cannot install a
  git subdirectory, so never write a `git+https://...` dependency for it.
- Python: `uv add "alex-plugin @ git+https://github.com/f200ai/alex-plugins#subdirectory=sdk/plugin-py"`.

## The contract

- The manifest is generated from the plugin definition (`definePlugin` / `define_plugin`), never
  written by hand. Regenerate it after every change: `node plugin.js manifest` or
  `python plugin.py manifest`. The running plugin serves the same manifest as the MCP resource
  `alex-plugin://manifest`, and Alex governs from that, not from the file.
- Every tool the server lists is declared in the manifest, and every declared tool is listed.
- Each tool has a `tier`. The SDK derives the MCP annotations and the `default_access` from it;
  never write annotations by hand.
- Secrets are declared by name and read only through `ctx.secrets`. A value never appears in code,
  fixtures, logs, results or the manifest.
- Settings that are not secret (a base URL, a region, a limit) are declared under `config` with a
  type; they arrive as environment variables under their declared names.
- Every host the plugin calls is listed in `egress`, exactly. An absent list means the plugin
  reaches nothing.
- `audit.arguments` is `hash` or `redacted`; there is no mode that stores arguments as sent.

The full reference: [docs/manifest.md](docs/manifest.md); the schema:
[docs/plugin.schema.json](docs/plugin.schema.json).

## Tiers and default access

| Tier          | The tool                                           | MCP annotations                    | `default_access` |
| ------------- | -------------------------------------------------- | ---------------------------------- | ---------------- |
| `read`        | Observes. Changes nothing in the system it calls.  | `readOnlyHint: true`               | `allow`          |
| `change`      | Changes something that can be undone or corrected. | `readOnlyHint: false`, `destructiveHint: false` | `ask` |
| `destructive` | Deletes, overwrites, or cannot be undone.          | `destructiveHint: true`            | `deny`           |

`default_access` is what happens to a call before an admin sets a policy for the tool. There is no
`draft` tier: a tool that creates a draft in the customer's system declares `change`. When unsure,
pick the higher tier; a tier below what the tool does fails the check.

## Checking your plugin

In the plugin directory, with the `alex` CLI of the Agent Alex install:

1. `alex plugin validate`: `plugin.yaml` against manifest v1.
2. `alex plugin test`: starts the plugin, checks the listed tools against the manifest, runs every
   fixture in `fixtures/`, and calls once without a caller token to see it refused.
3. You are done only when the last line of `alex plugin test` is `alex plugin test: ok`. Each
   finding names what to fix; `--json` prints them as `{rule, path, message, fix}`.

The SDK conformance suite in `sdk/conformance` is what the SDKs themselves pass
(`npm test` in `sdk/plugin-ts`, `uv run pytest` in `sdk/plugin-py`). Run it when you change an SDK,
not when you write a plugin.

## Do

- Start from an example in `examples/plugins` that is closest to the task.
- Name tools `<object>_<verb>` in lowercase with underscores.
- Give every tool an `output` schema and return a plain object that matches it.
- Add a fixture per tool, and one `"is_error": true` fixture per tool for an input it must refuse.
- Pass `ctx.signal` to every outgoing request; log through `ctx.log`.
- Use the caller from `ctx.caller`; it comes from the token Alex signs.
- Keep the image non-root with a read-only root filesystem.

## Don't

- Don't edit `plugin.yaml` by hand or write MCP annotations yourself.
- Don't read credentials from the environment directly or hard-code them.
- Don't call a host that is not in `egress`, and don't widen `egress` with wildcards you don't need.
- Don't trust a user id passed in arguments.
- Don't use the `insecure-dev` caller mode outside a local test.
- Don't change a fixture's `expect` just to make a test pass.
- Don't log arguments, results or secrets.
- Don't report success without `alex plugin test: ok`.
