# Agent Alex plugins

SDKs, examples and the contract for building Agent Alex plugins. A plugin is an MCP server plus a
manifest, `plugin.yaml`. The manifest is the contract Alex enforces: which tools the plugin may
offer, how dangerous each one is, what happens to a call before an admin decides, which secrets,
settings and hosts it needs, and how its calls are audited.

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

With the `alex` CLI of your Agent Alex install, in the plugin directory:

```sh
alex plugin validate   # plugin.yaml against manifest v1
alex plugin test       # starts the plugin, checks it against its manifest, runs every fixture
```

A plugin is ready only when the last line of `alex plugin test` is `alex plugin test: ok`.

The SDKs themselves are checked by the conformance suite: `npm ci && npm test` in `sdk/plugin-ts`,
`uv run pytest` in `sdk/plugin-py`.

## Documentation

- [docs/manifest.md](docs/manifest.md): manifest v1, every field, tiers, validation and the check.
- [docs/plugin.schema.json](docs/plugin.schema.json): the JSON Schema of manifest v1.
- The other guides in [docs/](docs/): bundles, the SDK guide and the SDK reference.

## Licence

Apache License 2.0. See [LICENSE](LICENSE).
