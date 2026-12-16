# Agent Alex plugins

SDKs, examples and the contract for building Agent Alex plugins. A plugin is an MCP server plus a
manifest, `plugin.yaml`. The manifest is the contract Alex enforces: which tools the plugin may
offer, how dangerous each one is, what happens to a call before an admin decides, which secrets,
settings and hosts it needs, and how its calls are audited.

**Who runs the plugin.** An SDK plugin is your own running server at an https URL your Alex install
can reach. Alex does not host uploaded plugin code: you build, deploy and operate the server, and
Alex connects to it. Only a bundle is uploaded: a document of HTTP request templates that Alex runs
itself, with no server of yours. Rule: if every tool is "send this request, map these fields",
write a bundle; as soon as a tool needs code, write an SDK plugin. Both routes are in
[Connect it to Alex](#connect-it-to-alex).

This repository is exported from the Agent Alex source on every release tag. Change it there, not
here: pull requests to this repository are not merged back.

## What is here

| Path               | What it is                                                                          |
| ------------------ | ----------------------------------------------------------------------------------- |
| `sdk/plugin-ts`    | TypeScript SDK, `@f200/alex-plugin`. Node.js 22 or newer.                           |
| `sdk/plugin-py`    | Python SDK, `alex-plugin` (import `alex_plugin`). Python 3.12 or newer.             |
| `sdk/conformance`  | The conformance suite both SDKs run: tiers, manifest, caller tokens, a served plugin. |
| `examples/plugins` | Complete example plugins, each with fixtures and tests.                             |
| `docs/`            | The manifest reference, the JSON Schema and the plugin guides.                      |
| `AGENTS.md`        | Rules for coding agents that generate plugins.                                      |

## Get the alex CLI

The `alex` CLI creates a plugin (`alex plugin init`) and checks it (`alex plugin test`). Every
release of this repository carries it as `alex-<os>-<arch>` for `linux` and `darwin`, `amd64` and
`arm64`, with `SHA256SUMS`. It is distributed here only: there is no npm, PyPI or Homebrew package.

Download the binary of your platform and the checksums from the latest release, check, install:

```sh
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
commands that talk to an Agent Alex install (`alex plugin register`, `alex plugin doctor --url`)
need its address and a token:

```sh
export ALEX_URL=https://alex.example.com                 # the base URL of your install
export ALEX_TOKEN=$(alex login --email you@example.com)  # prints the token
```

`alex login` reads the password from `ALEX_AUTH_PASSWORD` or, when that is unset, from standard
input; add `--code <code>` when the user has a second factor.

## Start a plugin

Clone this repository at a release tag, build the TypeScript SDK once, and create the plugin beside
the clone:

```sh
git clone --branch <tag> https://github.com/f200ai/alex-plugins.git
(cd alex-plugins/sdk/plugin-ts && npm ci && npm run build)   # TypeScript plugins only
alex plugin init --lang ts --name my-plugin --dir my-plugin  # or --lang python
cd my-plugin && alex plugin test                             # ends with: alex plugin test: ok
```

A TypeScript plugin from `alex plugin init` depends on `file:../alex-plugins/sdk/plugin-ts`, the
clone beside it; change the path in `package.json` if your clone is elsewhere. A Python plugin pins
the SDK tag of this repository and needs no clone.

## Install from this repository

The SDKs are installed from this repository, not from a package registry.

### TypeScript

npm cannot install a package from a subdirectory of a git repository, so clone the repository,
build the SDK once, and depend on it by path:

```sh
git clone https://github.com/f200ai/alex-plugins.git
cd alex-plugins/sdk/plugin-ts
npm ci && npm run build
```

Then, in your plugin's `package.json`:

```json
{
  "dependencies": {
    "@f200/alex-plugin": "file:../alex-plugins/sdk/plugin-ts"
  }
}
```

Use the path from your plugin to the clone, and check out a release tag in the clone to pin a
version. pnpm can fetch a git subdirectory (`#path:/sdk/plugin-ts`), but the repository holds no
built `dist/`, so the clone-and-build route above is the supported one.

### Python

```sh
uv add "alex-plugin @ git+https://github.com/f200ai/alex-plugins#subdirectory=sdk/plugin-py"
```

Pin a release with `@<tag>` after the repository URL. With pip:
`pip install "alex-plugin @ git+https://github.com/f200ai/alex-plugins@<tag>#subdirectory=sdk/plugin-py"`.

## A plugin in short

```ts
import { definePlugin, defineTool } from '@f200/alex-plugin';
import { z } from 'zod';

const ordersList = defineTool({
  name: 'erp_orders_list',
  description: 'Lists purchase orders of one cost centre.',
  tier: 'read',
  input: z.object({ cost_centre: z.string() }),
  output: z.object({ orders: z.array(z.object({ id: z.string() })) }),
  handler: async ({ cost_centre }, ctx) => {
    const res = await fetch(`https://erp.example.com/orders?cc=${cost_centre}`, {
      headers: { Authorization: `Bearer ${ctx.secrets.get('ERP_TOKEN')}` },
      signal: ctx.signal,
    });
    return { orders: await res.json() };
  },
});

await definePlugin({
  name: 'acme-erp',
  version: '0.1.0',
  tools: [ordersList],
  secrets: [{ name: 'ERP_TOKEN', description: 'Service token from the ERP admin console.' }],
  egress: ['erp.example.com'],
}).run();
```

`node plugin.js` serves MCP at `/mcp` and `GET /healthz` on `PORT` (8080 by default);
`node plugin.js manifest` writes `plugin.yaml`. The Python SDK has the same shape with
`define_plugin` and `define_tool`; see `sdk/plugin-py/README.md`.

## Checking a plugin

With the `alex` CLI ([Get the alex CLI](#get-the-alex-cli)), in the plugin directory:

```sh
alex plugin validate   # plugin.yaml against manifest v1
alex plugin test       # starts the plugin, checks it against its manifest, runs every fixture
```

A plugin is ready only when the last line of `alex plugin test` is `alex plugin test: ok`.

The SDKs themselves are checked by the conformance suite: `npm ci && npm test` in `sdk/plugin-ts`,
`uv run pytest` in `sdk/plugin-py`.

## Connect it to Alex

There are two routes. The `alex` CLI ships with an Agent Alex install; the MCP route needs only an
MCP client connected to that install, so an agent with this repository and that connection can do
every step. Complete plugins to try it with are in
[examples/plugins/README.md](examples/plugins/README.md).

### An SDK plugin

Run the plugin first, at an https URL the install can reach (see "Who runs the plugin" above).
It does not start without `ALEX_ISSUER` and `ALEX_PLUGIN_AUDIENCE`, and the audience is known only
after the add. Start it with `ALEX_ISSUER=<base URL of the install>` and the placeholder
`ALEX_PLUGIN_AUDIENCE=plugin:unregistered`: it then serves its manifest and `tools/list`, which is
all the checks and the add need, and refuses every tool call until the real audience is set.

| Step | CLI | MCP |
| --- | --- | --- |
| Check the manifest | `alex plugin validate` | `mcp_connection_show view=plugin_check manifest=<text of plugin.yaml>` |
| Check the running plugin | `alex plugin doctor --url <https url>/mcp` | `mcp_connection_show view=plugin_check manifest=<text of plugin.yaml> url=<https url>/mcp` |
| Add the connection | `alex plugin register --dir . --url <https url>/mcp` | `mcp_connection_run action=add kind=plugin name=<name> url=<https url>/mcp` |
| Set the audience | replace the placeholder: set `ALEX_ISSUER` and `ALEX_PLUGIN_AUDIENCE` on the plugin from the printed values, restart it | the same, from `added.plugin` in the answer: `issuer`, `audience` |
| Refresh | in Alex, or the MCP call | `mcp_connection_run action=refresh connection=<name>` |
| Secrets and settings | in Alex, or the MCP calls | `mcp_connection_show view=plugin_secrets connection=<name>`, `view=plugin_config`; `mcp_connection_run action=secret_set`, `action=config_set` |
| Review the tools | in Alex, or the MCP calls | `mcp_connection_show view=catalog connection=<name>`, then `mcp_connection_run action=only_enable connection=<name>` |
| First call | `alex plugin call` (a local plugin) | `mcp_connection_show view=upstream_call connection=<name> tool=<tool> arguments={...}` |

`plugin_check` answers a verdict, not a list to read: `ok`, the checks `passed`, `failed` and
`not_run`, and `findings` as `{rule, path, message, fix}`. With only `manifest` it validates
manifest v1 and needs no more than read access. With `url` it also checks `/healthz`, `/readyz`
and its reasons, an MCP session, the served manifest against the text, and each listed tool's tier
against its annotations; that needs the permission to manage connections, because it makes Alex
dial the address. A URL that does not answer is `ok: false` and the findings name the URL and the
failed checks. It stores nothing. A loopback or public address is refused by the address guard
unless `allowed_host` is the URL's own host, on `plugin_check` and on `add` alike.

Adding waits for another person's approval where approvals are on: the answer says
`applied: false` with the review URL, and the same call is run again once it is approved. The
tools of an added plugin start disabled and in review. The MCP workflow `plugin_onboarding` gives
these steps to an agent in order.

### A bundle

A bundle has no server, so there is nothing to deploy and no CLI step: the document goes to Alex
through MCP.

| Step | CLI | MCP |
| --- | --- | --- |
| Check the document | none | `mcp_connection_show view=bundle_check bundle=<document text>` |
| Upload it | none | `mcp_connection_run action=bundle_upload bundle=<document text>` |
| Review the tools | in Alex, or the MCP calls | `mcp_connection_show view=catalog connection=<name>`, then `mcp_connection_run action=only_enable connection=<name>` |

The bundle format and its rules are in [docs/bundles.md](docs/bundles.md).

## Documentation

- [docs/manifest.md](docs/manifest.md): manifest v1, every field, tiers, validation and the check.
- [docs/plugin.schema.json](docs/plugin.schema.json): the JSON Schema of manifest v1.
- The other guides in [docs/](docs/): bundles, the SDK guide and the SDK reference.

## Licence

Apache License 2.0. See [LICENSE](LICENSE).
