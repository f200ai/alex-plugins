# @f200/alex-plugin

TypeScript SDK for Agent Alex plugins. A plugin is an MCP server plus a manifest, `plugin.yaml`. This
package wraps the official MCP TypeScript SDK (`@modelcontextprotocol/server` v2, streamable HTTP,
protocol 2026-07-28) so that a plugin written with it is valid by construction:

- the MCP tool annotations come from the tool's tier, never written by hand;
- the manifest is generated from the same definition the server runs, served at `alex-plugin://manifest`
  and written to `plugin.yaml`;
- every call is checked against the caller token Alex signs, and the handler gets the caller;
- secrets come only from the environment, and only by a declared name;
- results are returned as `structuredContent`, checked against the declared output schema;
- logs are JSON lines carrying the call id;
- `ctx.http` keeps every request inside the declared egress, with timeouts, retries and a size cap;
- fixture mode (`ALEX_PLUGIN_FIXTURES=1`) answers without the upstream system, for demos and tests.

Requires Node.js 22 or newer. Guides: [writing a plugin](../../docs/sdk-guide.md),
[SDK reference](../../docs/sdk-reference.md), [manifest](../../docs/manifest.md).

## Install

Not published to npm. Install from the public repository
[github.com/f200ai/alex-plugins](https://github.com/f200ai/alex-plugins):

```bash
git clone https://github.com/f200ai/alex-plugins
(cd alex-plugins/sdk/plugin-ts && npm ci && npm run build)
npm install file:../alex-plugins/sdk/plugin-ts zod
```

## A plugin

```ts
import { definePlugin, defineTool, envelopeShape, requireApproval } from '@f200/alex-plugin';
import { z } from 'zod';

const invoicesList = defineTool({
  name: 'erp_invoices_list',
  title: 'List invoices',
  description: 'Lists ERP invoices for a month.',
  tier: 'read',
  idempotent: true,
  examples: [{ arguments: { month: '2026-11' }, description: 'Invoices of November 2026.' }],
  input: z.object({ month: z.string().regex(/^[0-9]{4}-[0-9]{2}$/) }),
  output: z.object({
    ...envelopeShape,
    count: z.number(),
    invoices: z.array(z.object({ id: z.string(), amount: z.string() })),
  }),
  handler: async ({ month }, ctx) => {
    const page = await ctx.http.paginate<{ id: string; amount: string }>(`${ctx.config.string('ERP_URL')}/invoices`, {
      items: (body) => (body as { invoices: { id: string; amount: string }[] }).invoices,
      next: { kind: 'page', param: 'page' },
      request: { query: { month }, headers: { Authorization: `Bearer ${ctx.secrets.get('ERP_TOKEN')}` } },
    });
    return {
      ...ctx.envelope({ subject: `invoices ${month}`, source: 'erp', complete: page.complete }),
      count: page.items.length,
      invoices: page.items,
    };
  },
});

const invoiceVoid = defineTool({
  name: 'erp_invoice_void',
  description: 'Voids one invoice; the ERP keeps it as voided.',
  tier: 'change',
  input: z.object({ id: z.string() }),
  output: z.object({ id: z.string(), status: z.string() }),
  handler: async ({ id }, ctx) => {
    requireApproval(ctx);
    return ctx.http.sendJson(
      'POST',
      `${ctx.config.string('ERP_URL')}/invoices/${id}/void`,
      {},
      {
        headers: { Authorization: `Bearer ${ctx.secrets.get('ERP_TOKEN')}` },
      },
    ) as Promise<{ id: string; status: string }>;
  },
});

const plugin = definePlugin({
  name: 'acme-erp',
  version: '0.1.0',
  tools: [invoicesList, invoiceVoid],
  secrets: [{ name: 'ERP_TOKEN', description: 'Service token from the ERP admin console.' }],
  config: [
    {
      name: 'ERP_URL',
      description: 'Base URL of the ERP API.',
      type: 'string',
      default: 'https://erp.example.com/api',
    },
  ],
  egress: ['erp.example.com'],
  fixtures: {
    erp_invoices_list: (args, ctx) => ({
      ...ctx.envelope({ subject: `invoices ${(args as { month: string }).month}`, source: 'erp', complete: true }),
      count: 1,
      invoices: [{ id: 'INV-1', amount: '10.00' }],
    }),
    erp_invoice_void: (args, ctx) => {
      requireApproval(ctx);
      return { id: (args as { id: string }).id, status: 'voided' };
    },
  },
});

await plugin.run();
```

`plugin.run()` is the whole program:

| Command                          | What it does                                                                                            |
| -------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `node plugin.js`                 | Serves MCP at `http://0.0.0.0:$PORT/mcp` (8080 when `PORT` is unset), `GET /healthz` and `GET /readyz`. |
| `node plugin.js manifest [file]` | Writes `plugin.yaml` (or `file`) and exits. Needs no secrets and no caller settings.                    |

The plugin starts while a required secret or setting is unset. `/readyz` then answers 503 and names
what is missing (`secret_unset:NAME`, `config_unset:NAME`, `config_invalid:NAME`,
`jwks_never_fetched`), and every call is refused as `not_ready`.

`definePlugin` and `defineTool` throw a `PluginDefinitionError` that lists every problem, so an invalid
plugin fails when the file is loaded, not when it is registered with Alex.

## Tiers

| Tier          | Meaning                                       | `readOnlyHint` | `destructiveHint` |
| ------------- | --------------------------------------------- | -------------- | ----------------- |
| `read`        | No side effects.                              | `true`         | `false`           |
| `change`      | A change that can be undone.                  | `false`        | `false`           |
| `destructive` | A change that cannot be undone, or data loss. | `false`        | `true`            |

The tier is the author's claim. Alex still classifies each tool itself and applies its own approval rules.

## The manifest

The manifest follows the F200 plugin manifest v1, the contract of the Go package
`pkg/pluginsdk/manifest`. Its JSON Schema is shipped in this package as
`@f200/alex-plugin/plugin.schema.json` (SHA-256 `MANIFEST_SCHEMA_SHA256`), the same bytes the Go
validator embeds.

| Definition                            | Manifest field                                         |
| ------------------------------------- | ------------------------------------------------------ |
| `name`, `version`                     | `name`, `version`                                      |
| (set by the SDK)                      | `sdk`: `1.1`                                           |
| `tools[].name`, `tier`, `description` | `tools[].name`, `tier`, `description`                  |
| `tools[].title`, `examples`           | `tools[].title`, `examples`                            |
| `tools[].timeoutSeconds`              | `tools[].timeout_seconds` (1 to 900; default 60)       |
| `tools[].idempotent`                  | `tools[].idempotent`                                   |
| `tools[].defaultAccess`               | `tools[].default_access`: `allow`, `ask` or `deny`     |
| `secrets[].name`, `description`       | `secrets[].name`, `description` (never a value)        |
| `secrets[].optional`                  | `secrets[].optional`                                   |
| `config[]`                            | `config[]`: name, description, type, enum, default     |
| `egress`                              | `egress`: host names, `*.` wildcards or IPv4 addresses |
| `auditArguments`                      | `audit.arguments`: `hash` (the default) or `redacted`  |
| `description`                         | none: it is the MCP server description (`serverInfo`)  |
| `fixtures`                            | none: served only in fixture mode                      |

`defaultAccess` is what happens to a call before an admin sets a policy. When it is not set it follows
the tier: a `read` is allowed, a `change` asks, a `destructive` call is denied. Every tool and every
secret needs a description: it is what the admin who reviews the plugin reads.

The zod schemas of a tool are not part of the manifest; the server lists them in `tools/list`. Alex
checks the manifest against that listing: every listed tool must be declared, every declared tool
listed, and no declared tier may be lower than the tool's annotations say. A plugin built with this
SDK passes by construction, because both sides come from one definition.

Commit `plugin.yaml` next to the plugin and regenerate it whenever a tool changes. The server answers
`resources/read` of `alex-plugin://manifest` with the same text.

## The caller

Alex puts a signed token for each call into `_meta["ai.f200.alex/caller"]` of the `tools/call` request.
The SDK verifies it before the handler runs: signature (EdDSA) against the install's JWKS, issuer,
audience and expiry. The key set is fetched once and cached for 10 minutes; an unknown key id refetches
it at most every 30 seconds.

| Variable               | Meaning                                                                                          |
| ---------------------- | ------------------------------------------------------------------------------------------------ |
| `ALEX_ISSUER`          | Base URL of the Alex install; the `iss` of its tokens.                                           |
| `ALEX_PLUGIN_AUDIENCE` | `plugin:<connection id>`; the `aud` of tokens for this plugin. A token for another plugin fails. |
| `ALEX_JWKS_URL`        | Optional. Defaults to `<ALEX_ISSUER>/.well-known/jwks.json`.                                     |

The same settings can be passed as `definePlugin({ caller: { issuer, audience, jwksUrl } })`. Without them
the plugin does not start.

The handler reads `ctx.caller`: `sub`, `email`, `groups`, `callId`, `approvalId`. A call with a missing,
expired or foreign token never reaches the handler; it returns an error result with the reason
(`missing`, `malformed`, `expired`, `audience`, `issuer`, `signature`, `claims`, `jwks_unavailable`). The
token is never logged and never put into an error.

For local development only, `caller: 'insecure-dev'` skips the check, sets `ctx.caller.verified` to
`false` and listens on 127.0.0.1 only.

## Secrets

Declare each secret by its environment variable name, with a description. `ctx.secrets.get('ERP_TOKEN')` returns the value;
a name that was not declared throws, even when the variable exists. While a required secret is unset the
plugin is not ready and `/readyz` names it. The manifest carries names only.

A secret declared with `optional: true` does not hold the plugin back: `ctx.secrets.has('NAME')` says
whether it is set, and `get` still throws while it is not. The manifest carries `optional: true` (sdk 1.1).

## Settings

`config` declares non-secret settings (`string`, `number`, `boolean`, `enum`) that the admin sets per
connection in Alex; they arrive as environment variables of the same name. `ctx.config.get('NAME')`
returns the typed value or the default; `string`, `number` and `boolean` throw `ConfigError` when there
is no value of that type. Rules: [manifest.md](../../docs/manifest.md#settings).

## Helpers

| Helper                               | What it does                                                                                      |
| ------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `ctx.http`                           | `request`, `getJson`, `sendJson`, `paginate`: HTTPS inside `egress`, timeouts, retries, size cap. |
| `requireApproval(ctx)`               | The approval id, or a refusal `approval_required`. First line of every change tool.               |
| `requireGroup(ctx, ...groups)`       | The caller's matching group, or a refusal `group_required`.                                       |
| `ToolRefusal(reason, message)`       | A refusal with a reason from `REFUSAL_REASONS`, instead of a crash.                               |
| `verdict(...)`, `verdictShape`       | A computed verdict: ok, counts, passed, failed, unknown; unknown is not ok.                       |
| `ctx.envelope(...)`, `envelopeShape` | Subject, source, `observed_at`, `age_seconds`, complete.                                          |
| `ctx.progress(fraction, message)`    | An MCP progress notification, when the client asked for one.                                      |
| `@f200/alex-plugin/testing`          | `startTestPlugin`: caller tokens, an MCP client and `ctx.http` mocks, in process.                 |

Every export, with the rules behind it: [sdk-reference.md](../../docs/sdk-reference.md).

## Fixture mode

`ALEX_PLUGIN_FIXTURES=1` serves `definePlugin({ fixtures })` instead of the handlers. Required secrets and
settings get placeholders, a tool without a fixture is refused `no_fixture`, `ctx.envelope` says
`source: 'fixture'`, and caller tokens and `requireApproval` are still checked. A fixture never calls
`ctx.http` and never reads a secret, so fixture mode cannot reach any system.

## Logs

One JSON object per line on stdout:

```json
{
  "ts": "2026-11-27T10:00:00.000Z",
  "level": "info",
  "msg": "tool call",
  "outcome": "ok",
  "duration_ms": 12,
  "plugin": "acme-erp",
  "plugin_version": "0.1.0",
  "tool": "erp_invoices_list",
  "call_id": "call-77"
}
```

`ctx.log` is bound to the plugin, the tool and the call id; a handler cannot overwrite those fields.
Arguments and results are not logged by the SDK.

## Authoring skills and guides

The package ships the authoring kit under `authoring/`: the agent skills `skills/<name>/SKILL.md`
(plugin-author, bundle-author, agent-author, workflow-author, plugins-from-git) and the plugin guides
and worked examples `plugins/*.md`, `plugins/examples/*`. Copy a skill into your agent client's skills
folder, for example `cp -r node_modules/@f200/alex-plugin/authoring/skills/plugin-author .claude/skills/`,
or resolve one with `import.meta.resolve('@f200/alex-plugin/authoring/plugins/agents.md')`.

## Development

```bash
npm ci
npm run check   # typecheck and formatting
npm test
npm run build
```

`UPDATE_FIXTURES=1 npm test` rewrites `examples/minimal/plugin.yaml` and `examples/minimal/tools.json`
(what the minimal plugin answers to `tools/list`) after a deliberate change. The two files are the inputs
of the Go check `manifest.Check`.
Releases are published to github.com/f200ai/alex-plugins with each Agent Alex release. The package is not on
npm.
