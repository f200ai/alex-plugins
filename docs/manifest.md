# Plugin manifest v1

A plugin is an MCP server plus a manifest. The MCP server says what tools exist; the manifest is
the contract Agent Alex enforces on them: which tools the plugin may offer, how dangerous each one
is, what happens to a call before an admin decides, which secrets, settings and hosts the plugin
needs, and how its calls are audited.

There is one plugin contract for Agent Alex and the FinOps agent:

- Go types, parser, validator and check: package `manifest` of the Go module
  `github.com/f200ai/aidevops/pkg/pluginsdk`. Both agents import it; neither defines a manifest or
  validator of its own.
- JSON Schema: [plugin.schema.json](plugin.schema.json), generated from the Go types and embedded in
  the module as `manifest.SchemaJSON`. Its SHA-256 is
  `2f116789f9be41f66c1da06d39fd3ff59b71b6e231fd54b631e00ec03c05c7b6`. The TypeScript and Python SDKs
  are tested against these bytes, so one `plugin.yaml` works in both agents.
- Alex governs a plugin connection from the manifest the running plugin serves as the MCP resource
  `alex-plugin://manifest`, not from a file: every refresh reads it, runs `Parse` and `Validate`,
  and `Check`s the listed tools against it. Both SDKs serve this manifest and write the same text to
  `plugin.yaml`; `alex plugin test` fails when the file and the served manifest differ.

How to build a plugin: [sdk-guide.md](sdk-guide.md). Every SDK helper: [sdk-reference.md](sdk-reference.md).

## Example

The file is YAML or JSON, by convention `plugin.yaml`.

```yaml
name: acme-erp
version: 1.4.0
sdk: "1.1"
tools:
  - name: erp_orders_list
    title: List purchase orders
    tier: read
    default_access: allow
    description: Lists purchase orders by cost centre and period.
    examples:
      - arguments: { cost_centre: "CC-100", period: "2026-11" }
        description: Orders of cost centre CC-100 in November 2026.
    idempotent: true
  - name: erp_order_update
    tier: change
    default_access: ask
    description: Changes the cost centre of one purchase order.
    timeout_seconds: 120
    idempotent: true
  - name: erp_order_cancel
    tier: destructive
    default_access: deny
    description: Cancels a purchase order; the ERP cannot restore it.
secrets:
  - name: ERP_API_TOKEN
    description: Service token from the ERP admin console, scope orders.
  - name: ERP_AUDIT_TOKEN
    description: Read token for the ERP audit trail. Without it, orders carry no change history.
    optional: true
config:
  - name: ERP_BASE_URL
    description: Base URL of the ERP API, for example https://erp.example.com/api.
    type: string
    required: true
  - name: ERP_REGION
    description: The ERP region whose orders the plugin reads.
    type: enum
    enum: [eu, us]
    default: eu
  - name: ERP_PAGE_LIMIT
    description: Most pages one list call reads.
    type: number
    default: 20
egress:
  - erp.example.com
  - "*.erp-cdn.example.com"
audit:
  arguments: redacted
```

## Fields

| Field | Required | Rule |
| --- | --- | --- |
| `name` | yes | 2 to 64 of `a-z`, `0-9`, `-`; starts with a letter, does not end with `-`. |
| `version` | yes | Semantic Versioning 2.0.0, `MAJOR.MINOR.PATCH` with optional pre-release and build. No `v` prefix. |
| `sdk` | yes | Plugin SDK contract the plugin was built against: `1` or `1.MINOR` (pattern `^1(\.(0\|[1-9][0-9]*))?$`). The SDKs write `1.1`; `1` and `1.0` stay valid. Another major is refused. |
| `tools` | yes | 1 to 256 entries, names unique. |
| `tools[].name` | yes | The name exactly as the MCP server lists it: 1 to 128 of `A-Z`, `a-z`, `0-9`, `_`, `.`, `-`. |
| `tools[].title` | no | A short human name shown instead of the tool name: 1 to 128 characters, not blank. |
| `tools[].tier` | yes | `read`, `change` or `destructive`. See below. |
| `tools[].default_access` | yes | `allow`, `ask` or `deny`: what happens to a call before an admin sets a policy for the tool. |
| `tools[].description` | yes | 1 to 1024 characters, for the admin who reviews the plugin. |
| `tools[].examples` | no | Up to 5 sample calls, shown in tool search and tool details. |
| `tools[].examples[].arguments` | yes | A JSON object of arguments that match the tool's input schema; `{}` for a tool without arguments. The SDKs refuse an example that does not match. |
| `tools[].examples[].description` | yes | 1 to 1024 characters: what this call answers, in one line. |
| `tools[].timeout_seconds` | no | How long one call may run before it is cancelled: 1 to 900. Left out means the SDK default, 60. |
| `tools[].idempotent` | no | `true` when repeating a call with the same arguments has no further effect. Left out means `false`. |
| `secrets` | no | Up to 64 entries, names unique. The manifest names a secret; a value never appears in it. |
| `secrets[].name` | yes | 1 to 64 of `A-Z`, `0-9`, `_`; starts with a letter. |
| `secrets[].description` | yes | 1 to 1024 characters. |
| `secrets[].optional` | no | `true` when the plugin starts and works without the secret. Left out means required. |
| `config` | no | Up to 64 non-secret settings an admin sets per connection, names unique. |
| `config[].name` | yes | The environment variable the value arrives in: `^[A-Z][A-Z0-9_]{0,63}$`. Not starting with `ALEX_` (reserved for the runtime) and not the name of a secret. |
| `config[].description` | yes | 1 to 1024 characters, for the admin who sets the value. |
| `config[].type` | yes | `string`, `number`, `boolean` or `enum`. |
| `config[].enum` | with `enum` | The accepted values: 1 to 64, unique, each 1 to 128 characters and not blank. Only a setting of type `enum` lists values. |
| `config[].default` | no | The value used when the admin sets none, of the setting's type; for an `enum`, one of its values. Never together with `required: true`. |
| `config[].required` | no | `true` when the plugin is not ready until an admin sets a value. Left out means optional. |
| `egress` | no | Up to 64 hosts, unique. An absent or empty list means the plugin reaches nothing. |
| `egress[]` | | A lower-case DNS name or an IPv4 address (four numbers from 0 to 255, no leading zeros), no scheme, port or path. On a DNS name a leading `*.` matches subdomains and needs at least two labels after it (`*.example.com`, not `*.com`). A host whose last label is all digits must be an IPv4 address. |
| `audit.arguments` | yes | `hash` (SHA-256 of the call arguments) or `redacted` (arguments with secret-looking values removed). There is no mode that stores arguments as sent. |

Unknown fields and repeated keys are parse errors. A misspelt `tier` must not turn into an empty
value that some later default fills in.

### Limits

| Limit | Value |
| --- | --- |
| Tools | 256 |
| Secrets | 64 |
| Config settings | 64 |
| Egress hosts | 64 |
| Examples per tool | 5 |
| Values per enum setting | 64 |
| Characters in an enum value | 128 |
| Characters in a title | 128 |
| Characters in a description | 1024 |
| `timeout_seconds` | 900 |

## Optional secrets

An optional secret does not hold a plugin back. While it is unset, the plugin starts and is ready,
the handler sees `ctx.secrets.has(NAME)` as false, and reading it still throws. Alex lists the
secret as `optional_unset` on the connection, does not count it as missing, and the connection's
secrets verdict stays ok. A required secret that is unset makes the plugin not ready.

## Settings

A setting is a value that is not secret and differs between installs or connections: a base URL,
a region, a page limit. The admin sets it on the plugin connection in Alex; your deployment passes
the values to the plugin as environment variables under their declared names, next to the secrets.

The value arrives as text and the SDK reads it by the declared type:

| Type | Accepted text | Read as |
| --- | --- | --- |
| `string` | Anything. | The text. |
| `number` | A JSON number: `^-?(0\|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$`. | A number. |
| `boolean` | `true` or `false`. | A boolean. |
| `enum` | One of the declared values. | The text. |

A required setting that is unset makes the plugin not ready (`config_unset:NAME`); a value that
does not parse makes it not ready too (`config_invalid:NAME`). An optional setting that is unset
reads as its default, or as nothing when it has none. Alex checks a value against the same rule
before it stores it, so an admin learns about a typo when setting it, not on the next call.

Names the runtime sets itself cannot be settings or secrets: `PORT`, `HTTP_PROXY`, `HTTPS_PROXY`,
`NO_PROXY`, `ALEX_ISSUER`, `ALEX_PLUGIN_AUDIENCE`, `ALEX_JWKS_URL` and anything else starting with
`ALEX_`.

## Tiers

| Tier | Meaning |
| --- | --- |
| `read` | Observes. Changes nothing in the system the plugin talks to. |
| `change` | Changes something, and the change can be undone or corrected. |
| `destructive` | Deletes, overwrites or otherwise cannot be undone. |

The manifest tier and the MCP tool annotations follow one rule, `manifest.AnnotationTier`:

| Server annotations | Tier |
| --- | --- |
| `readOnlyHint: true` | `read` |
| `destructiveHint: false` (and not read-only) | `change` |
| anything else, including no annotations | `destructive` (the MCP default) |

`idempotent: true` also sets the tool's `idempotentHint` annotation. It does not change the tier.

### Why `draft` is not a tier

Alex's built-in tools have a `draft` risk: the tool produces a proposal, such as a branch, a plan
or a pull request body, and changes nothing live. That claim holds for built-in tools because Alex
owns where the draft lands and reviews that code.

A plugin cannot make the same claim. A plugin "draft" is a write to the customer's own system: a
draft order in the ERP, a draft ticket in the tracker, a draft record in the CMDB. It occupies an
id, appears in other people's lists, fires that system's webhooks and automations, and Alex can
neither see nor undo any of it. Whether a draft is harmless is a property of the customer system,
not something a manifest can promise. So a plugin tool that creates a draft declares `change`, and
`draft` is refused by the validator and by the schema with the accepted tiers named.

## Validation

`manifest.Parse` decodes; `manifest.Validate` returns every problem at once, each with
a path such as `tools[2].tier` and a message that names what is accepted, sorted by path and then
message. An empty result means valid. `manifest.ConfigValueProblem` checks one setting value
against its declaration, by the rules in the settings table above.

The schema carries the same patterns, closed lists and limits, since both read them from the same
Go constants. Some rules are not expressible in the schema and only the Go validator enforces them:
uniqueness of tool, secret, setting and host names, a setting named like a secret, the `ALEX_`
prefix, a default of the wrong type or outside the enum, a default on a required setting, the
two-label rule for wildcards, and the range of IPv4 numbers (the schema pattern accepts
`999.1.1.1`; the validator refuses it). The Go validator is authoritative.

## Checking a server against its manifest

`manifest.Check(manifest, listedTools)` returns a verdict, not material for a model to judge:

- `ok` is true only when `failed`, `unknown` and `manifest_problems` are all empty.
- Every declared and every listed tool name is in exactly one of `passed`, `failed`, `unknown`.
  All three are sorted, so the verdict does not depend on the order the server lists tools in.
- `declared` and `listed` are the counts on each side; `plugin` and `version` name the subject.

| Where | Reason | When |
| --- | --- | --- |
| `failed` | `undeclared_tool` | The server lists a tool the manifest does not declare. Read-only tools included. |
| `failed` | `missing_tool` | The manifest declares a tool the server does not list. |
| `failed` | `tier_mismatch` | The manifest tier is lower than the annotation tier. Both tiers are in the finding. |
| `failed` | `duplicate_tool` | The server lists the same name more than once. |
| `unknown` | `no_annotations` | The server sent no annotations and the manifest tier is below `destructive`: nothing confirms the lower tier. |
| `unknown` | `invalid_manifest` | The manifest has problems; no tool is compared and every name is listed here. |

A manifest tier higher than the annotation tier passes: declaring more danger than the server
reports only tightens the gate. Unknown counts as not ok.

## Versioning

The schema `$id` ends in `/v1/`. Adding an optional field is a v1 change and raises the SDK minor:

| `sdk` | Adds |
| --- | --- |
| `1.0` (or `1`) | The fields above without the ones below. |
| `1.1` | `secrets[].optional`, `config[]`, `tools[].title`, `tools[].examples`, `tools[].timeout_seconds`, `tools[].idempotent`. |

A manifest that says `1.0` stays valid and may still use the 1.1 fields; Alex reads one v1 schema.
Removing a field, adding a required one, or changing what a value means is v2: a new `$id`, a new
SDK major, and v1 manifests keep validating against v1.
