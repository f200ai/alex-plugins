# Plugin SDK reference

Every export of the TypeScript SDK `@f200/alex-plugin` 0.2.0 and its Python counterpart
`alex_plugin`, and the rules the runtime applies to each call. The flow from an empty directory to
a deployed plugin is in [sdk-guide.md](sdk-guide.md); the manifest the SDKs generate is in
[manifest.md](manifest.md).

Both SDKs follow one contract. Names are camelCase in TypeScript and snake_case in Python
(`requireApproval` / `require_approval`); messages, refusal reasons, environment variables and
paths are identical. Python modules are named in the tables; where a cell says *TS only*, the
Python SDK does not have it in this release.

## Install

The SDKs are not published to npm or PyPI. Both live in the public repository
[github.com/f200ai/alex-plugins](https://github.com/f200ai/alex-plugins).

TypeScript (Node.js 22 or newer):

```bash
git clone https://github.com/f200ai/alex-plugins
(cd alex-plugins/sdk/plugin-ts && npm ci && npm run build)
npm install file:../alex-plugins/sdk/plugin-ts zod
```

Python (3.12 or newer, with uv):

```bash
uv add "alex-plugin @ git+https://github.com/f200ai/alex-plugins#subdirectory=sdk/plugin-py"
```

## definePlugin

`definePlugin(def)` / `define_plugin(...)` checks the whole definition and throws
`PluginDefinitionError` listing every problem, so an invalid plugin fails when the file loads.

| Field | Python | Meaning |
| --- | --- | --- |
| `name` | `name` | Manifest name: 2 to 64 of `a-z`, `0-9`, `-`, starting with a letter. |
| `version` | `version` | Semantic Versioning 2.0.0. |
| `description` | `description` | MCP server description. Not in the manifest. |
| `tools` | `tools` | The tools, from `defineTool`. |
| `secrets` | `secrets` | `{name, description, optional?}` per secret. See [Secrets](#secrets). |
| `config` | `config` (`ConfigDeclaration`) | `{name, description, type, enum?, default?, required?}` per setting. See [Settings](#settings). |
| `egress` | `egress` | Hosts `ctx.http` may reach. See [ctx.http](#ctxhttp). |
| `auditArguments` | `audit_arguments` | `hash` (default) or `redacted`. |
| `fixtures` | `fixtures` | Canned results by tool name. See [Fixture mode](#fixture-mode). |
| `caller` | `caller` | `CallerVerification`, or `'insecure-dev'` (no token checked, loopback only). Default: from the environment. |
| `env` | `env` | Where secrets, settings and caller settings are read. Default: the process environment. |
| `logSink` | `log_sink` | Where log lines go. Default: stdout. |

`definePlugin` also refuses a fixture whose key is not one of the tools.

The returned `Plugin`:

| Member | Python | What it does |
| --- | --- | --- |
| `name`, `version`, `description`, `definition` | `name`, `version`, `description` | The definition. |
| `manifest()` | `manifest()` | The manifest v1 object. |
| `manifestYaml()` | `manifest_yaml()` | The text of `plugin.yaml`. |
| `writeManifest(file?)` | `write_manifest(file)` | Writes `plugin.yaml` (or `file`); returns the path. |
| `handler(overrides?)` | `app(host)` | A web-standard handler (TS) or a Starlette app (Python) of the MCP endpoint. |
| `serve(options?)` | `serve(port=, host=)`, `serving(...)` | Serves MCP. Port: `options.port`, then `PORT`, then 8080; `0` picks a free one. Host: `0.0.0.0`, or `127.0.0.1` in insecure dev mode. |
| `run(argv?)` | `run(argv)` | The whole program: `manifest [file]` writes `plugin.yaml` and exits, anything else serves. |

`RuntimeOverrides` (TS: `handler`, `serve`): `env`, `caller`, `fetch` (behind `ctx.http`),
`logSink`, `httpBackoffMs` (the retry backoff base). Python: `RuntimeOverrides(env=, caller=,
transport=, log_sink=, http_backoff_ms=)`, passed to `serving(overrides=)` and `server(overrides)`;
`transport` is the `httpx2` transport behind `ctx.http`.

### Endpoints

| Path | Constant | Answers |
| --- | --- | --- |
| `/mcp` | `MCP_PATH` | MCP over streamable HTTP. |
| `/healthz` | `HEALTH_PATH` | 200 while the process is up. |
| `/readyz` | `READY_PATH` | 200 or 503 with `{ready, reasons, plugin, version, fixtures}`. |

`reasons` is sorted and uses these forms:

| Reason | When |
| --- | --- |
| `secret_unset:NAME` | A required secret has no value. |
| `config_unset:NAME` | A required setting has no value. |
| `config_invalid:NAME` | A setting's value does not parse as its type. |
| `jwks_never_fetched` | The install's keys have not been fetched yet. |

The plugin starts while it is not ready. Until it is, every call is refused as `not_ready`, naming
the reasons (`jwks_never_fetched` excepted: a call verifies its own token). Point a container
readiness check at `/readyz` and a liveness check at `/healthz`.

## defineTool

`defineTool(def)` / `define_tool(...)` checks one tool and derives its MCP annotations and its
manifest entry.

| Field | Python | Meaning |
| --- | --- | --- |
| `name` | `name` | 1 to 128 of `A-Z`, `a-z`, `0-9`, `_`, `.`, `-`; unique in the plugin. |
| `title` | `title` | A short human name, 1 to 128 characters. |
| `description` | `description` | Required: one line for the model that calls the tool and the admin who reviews it. |
| `tier` | `tier` | `read`, `change` or `destructive`. Sets the annotations. |
| `defaultAccess` | `default_access` | `allow`, `ask` or `deny`. Default by tier: `allow`, `ask`, `deny`. |
| `examples` | `examples` | Up to 5 `{arguments, description}`. Arguments that do not match `input` are refused. |
| `timeoutSeconds` | `timeout_seconds` | 1 to 900 (`MAX_TIMEOUT_SECONDS`). Default `DEFAULT_TIMEOUT_SECONDS`, 60. |
| `idempotent` | `idempotent` | `true` also sets `idempotentHint`. |
| `input` | `input` | A `z.object` (TS) or a pydantic model (Python). Its JSON Schema root is an object. |
| `output` | `output` | Same. The handler's result is checked against it. |
| `handler` | `handler` | `(args, ctx) => result`, sync or async. |

Tiers and annotations (`annotationsForTier`, `TIERS`):

| Tier | `readOnlyHint` | `destructiveHint` | Default access |
| --- | --- | --- | --- |
| `read` | `true` | `false` | `allow` |
| `change` | `false` | `false` | `ask` |
| `destructive` | `false` | `true` | `deny` |

## ToolContext

| Member | Python | What it is |
| --- | --- | --- |
| `caller` | `caller` | The verified caller: `sub`, `email?`, `groups`, `callId`, `approvalId?`, `issuer`, `audience`, `expiresAt`, `verified` (false only in insecure dev mode). |
| `callId` | `call_id` | Id of this call in Alex's call log; on every log line. |
| `secrets` | `secrets` | `get(name)`, `has(name)`, `names()`. |
| `config` | `config` | Typed settings. See [Settings](#settings). |
| `http` | `http` | HTTP bound to egress, the timeout and the call's cancellation. |
| `log` | `log` | JSON logger bound to plugin, tool and call id: `debug`, `info`, `warn`, `error`, `with(fields)`. |
| `signal` | (task cancellation) | Aborted when Alex cancels the call or the timeout passes. |
| `fixtures` | `fixtures` | True in fixture mode. |
| `envelope(input)` | `envelope(...)` | An [envelope](#verdict-and-envelope); `source` is `fixture` in fixture mode. |
| `progress(fraction, message?)` | `progress(fraction, message)` | See [Progress](#progress). |

## Results: refusal versus crash

A handler ends in one of four ways. Alex and the model read them differently, so pick on purpose.

| Outcome | How | What Alex receives |
| --- | --- | --- |
| Success | Return a value matching `output`. | `structuredContent`. |
| Refusal | Throw `ToolRefusal(reason, message)`, or let a helper throw it. | Error result `<tool>: refused (<reason>): <message>`, with `_meta["ai.f200.alex/refusal"] = {reason}` (`REFUSAL_META_KEY`). |
| Crash | Any other exception. | Error result `<tool>: internal error (call <callId>)`. The exception is logged with the call id, never sent. |
| Bad output | A return value that does not match `output`. | Error result `<tool>: the result does not match the declared output schema at <paths>`. |

A refusal is an answer: the request cannot be served as asked, and the reason says why in a word
the model and Alex can act on. A crash is a bug in the plugin: no detail leaves the process, so
a stack trace cannot leak a secret. A call whose time runs out is refused as `timeout`. A call with
a bad caller token never reaches the handler and gets `caller token rejected (<reason>): <detail>`,
where the reason is one of `missing`, `malformed`, `expired`, `audience`, `issuer`, `signature`,
`claims`, `jwks_unavailable`.

`REFUSAL_REASONS`:

| Reason | Raised by |
| --- | --- |
| `approval_required` | `requireApproval`. |
| `group_required` | `requireGroup`. |
| `egress_denied` | `ctx.http`: a host outside egress, or not HTTPS. |
| `upstream_status` | `getJson`, `sendJson`: a non-2xx status other than 404, or a body that is not JSON. |
| `upstream_unreachable` | `ctx.http`: the host did not answer after the retries. |
| `response_too_large` | `ctx.http`: the body passed the size cap. |
| `timeout` | The runtime: the tool's timeout passed. |
| `not_ready` | The runtime: the plugin is not ready. |
| `no_fixture` | The runtime: fixture mode and no fixture for this tool. |
| `invalid_request` | Your handler: the arguments are valid JSON but make no sense together. |
| `not_found` | `getJson`, `sendJson` on 404, or your handler. |

### requireApproval and requireGroup

`requireApproval(ctx)` returns the approval id of the call, or refuses `approval_required`. Call it
first in every `change` and `destructive` handler: Alex gates those tools behind an approval, and
the check in the plugin means a gateway that skipped its gate still writes nothing.

`requireGroup(ctx, ...groups)` returns the first of `groups` the caller is in, or refuses
`group_required`, naming the groups sorted. Use it when a tool must be narrower than "anyone Alex
lets call it".

```ts
handler: async (args, ctx) => {
  const approvalId = requireApproval(ctx);
  requireGroup(ctx, 'payments-admins', 'sre');
  return ctx.http.sendJson('POST', `${ctx.config.string('CMDB_URL')}/tickets`, { ...args, approval_id: approvalId });
},
```

## ctx.http

Python: `alex_plugin.http.Http`, same rules. Every request a handler makes should go through it.

| Rule | Value |
| --- | --- |
| Scheme | HTTPS only; anything else is refused `egress_denied` before any I/O. |
| Host | Must be allowed by `egress`: an exact match, or a `*.` entry for a subdomain (not the bare domain). Otherwise `egress_denied`, naming the host. `egressAllows(egress, host)` is the same test. |
| Redirects | Not followed (`redirect: 'manual'`): a 3xx comes back as the response. |
| Timeout | `timeoutMs` 30000 for the whole request, retries and their waits included; the tool's own timeout cancels the call regardless. Then `timeout`. |
| Retries | 3 (`retries`), only for idempotent methods (GET, HEAD, PUT, DELETE, OPTIONS), on 429, 502, 503, 504 and on network errors. Backoff 250 ms, doubling. `Retry-After` (seconds or a date) is honoured up to 30000 ms. |
| Unreachable | After the retries: `upstream_unreachable`. |
| Size cap | `maxResponseBytes` 10 MiB; past it, `response_too_large`. |
| Cancellation | Bound to `ctx.signal`. |

The defaults are `HTTP_DEFAULTS`: `{timeoutMs: 30000, retries: 3, backoffMs: 250, maxRetryAfterMs: 30000, maxResponseBytes: 10485760}`.

| Method | Returns | Refuses |
| --- | --- | --- |
| `request(url, {method, headers, query, json, body, timeoutMs, retries, maxResponseBytes})` | `{status, ok, url, headers, text, json()}` for any status. | Only the transport rules above. |
| `getJson(url, init?)` | The parsed body. | 404 as `not_found`, other non-2xx and non-JSON as `upstream_status`. |
| `sendJson(method, url, json, init?)` | The parsed body. | Same as `getJson`. |
| `paginate(url, {items, next, maxPages, maxItems, request})` | `{items, pages, complete}`. | As `getJson`, per page. |

`paginate` reads pages until `next` gives none, or `maxPages` (default 20) or `maxItems` (default
1000) is reached; `complete` is false when it stopped at a cap, so say so in the result. `next` is
one of:

| `next` | Python | Next page |
| --- | --- | --- |
| `{kind: 'cursor', param, cursor(body)}` | `NextCursor` | The cursor from the body, in query parameter `param`. |
| `{kind: 'link', link?(body)}` | `NextLink` | The `Link: <url>; rel="next"` header, or a URL from the body. |
| `{kind: 'page', param, start?}` | `NextPageNumber` | Page numbers in `param` from `start` (1) until a page has no items. |

## Verdict and envelope

Return answers, not raw material. Python: `alex_plugin.result`.

`verdict({subject, passed, failed, unknown})` takes `passed` as ids and `failed` and `unknown` as
`{id, reason}`, and returns `{subject, ok, counts: {passed, failed, unknown, total}, passed, failed, unknown}`,
each list sorted. `ok` is true only when `failed` and `unknown` are empty: unknown counts as not ok.

`envelope({subject, source, observedAt?, complete}, now?)` returns
`{subject, source, observed_at, age_seconds, complete}`: what the answer is about, where it came
from and how old it is. Prefer `ctx.envelope(...)`, which sets `source: 'fixture'` in fixture mode.

`verdictShape` and `envelopeShape` are the zod shapes to put into an `output` schema:
`output: z.object({ ...envelopeShape, ...verdictShape })`. They are TS only: in Python, subclass
the pydantic models `Envelope` and `Verdict` for the output model instead.

## Secrets

Declared by environment variable name with a description; the manifest carries names only.
`ctx.secrets.get(name)` returns the value and throws `SecretError` for an undeclared name or an
unset variable; the error never carries a value. `has(name)` is false for an undeclared or unset
one. A required secret that is unset makes the plugin not ready (`secret_unset:NAME`). An
`optional: true` secret does not: check `has` before `get`.

## Settings

Declared in `config` (manifest rules: [manifest.md](manifest.md#settings)). The admin sets them per
connection in Alex; they arrive as environment variables.

| Method | Returns | Throws `ConfigError` |
| --- | --- | --- |
| `get(name)` | The typed value, the default when unset, `undefined` when unset without default. | For an undeclared name or a value not of the type. |
| `string(name)`, `number(name)`, `boolean(name)` | The typed value. | Also when there is no value, or the type differs. |
| `has(name)` | Whether a value or a default exists. | Never. |
| `names()` | Declared names, sorted. | Never. |

`configValueProblem(setting, text)` returns why a text is not a valid value, or nothing.

## Fixture mode

`ALEX_PLUGIN_FIXTURES=1` (`ENV_FIXTURES`) serves `fixtures` instead of the handlers: for a demo,
a UI review or an agent test with no upstream system. A fixture is an object, or a function
`(args, ctx) => result`, checked against the output schema like a handler's result.

In fixture mode:

- Required secrets and settings that are unset get placeholders, so the plugin is ready: secrets
  `fixture-placeholder` (`FIXTURE_SECRET_PLACEHOLDER`), settings `fixture`, `0`, `false` or the
  first enum value.
- A tool without a fixture is refused `no_fixture`; no handler runs and no request leaves.
- `ctx.envelope` forces `source: 'fixture'`, `ctx.fixtures` is true, `/readyz` says `"fixtures": true`,
  and the log warns "fixture mode" at start.
- Caller tokens are still verified, and `requireApproval` and `requireGroup` still apply.

**The safe rule.** A fixture never calls `ctx.http` and never reads a secret: it is made of the
arguments, the caller and constants. Then a plugin in fixture mode cannot reach or change anything,
whatever its configuration, and every answer says it is a fixture. Keep `requireApproval` in the
fixture of a change tool, so the demo shows the gate.

## Progress

`ctx.progress(fraction, message?)` sends an MCP `notifications/progress` with `fraction` from 0 to 1
when the client asked for progress (a `progressToken` in the call); otherwise it does nothing. Use
it in tools that page through many requests or wait on a job.

## Manifest helpers

| Export | Python | What it is |
| --- | --- | --- |
| `MANIFEST_SDK` | `MANIFEST_SDK` | The `sdk` written: `1.1`. |
| `MANIFEST_FILE`, `MANIFEST_URI`, `MANIFEST_MIME_TYPE` | same | `plugin.yaml`, `alex-plugin://manifest`, its MIME type. |
| `MANIFEST_SCHEMA_SHA256` | same | SHA-256 of the shipped `plugin.schema.json` (also exported as `@f200/alex-plugin/plugin.schema.json`). |
| `manifestProblems(m)` | `manifest_problems(m)` | Every problem, as the Go validator words it. |
| `manifestYaml(m)` | `manifest_yaml(m)` | The YAML text. |
| `configValueProblem` | `alex_plugin.config` | See [Settings](#settings). |
| `ACCESSES`, `ARGUMENT_AUDITS`, `CONFIG_TYPES`, `TIERS` | same | The closed lists. |
| `defaultAccessForTier(tier)` | `default_access_for_tier` | `allow`, `ask`, `deny`. |

## Caller verification

| Export | What it is |
| --- | --- |
| `CALLER_META_KEY` | `ai.f200.alex/caller`: where Alex puts the token in `tools/call` `_meta`. |
| `ENV_ISSUER`, `ENV_AUDIENCE`, `ENV_JWKS_URL` | `ALEX_ISSUER`, `ALEX_PLUGIN_AUDIENCE` (`plugin:<connection id>`), `ALEX_JWKS_URL` (optional). |
| `JWKS_PATH` | `/.well-known/jwks.json`, under the issuer when `ALEX_JWKS_URL` is unset. |
| `callerVerificationFromEnv(env)` | `{issuer, audience, jwksUrl?}` from those variables. |
| `createCallerVerifier(config)` | `(token) => Caller`; EdDSA, issuer, audience, expiry. Keys cached 10 minutes; an unknown key id refetches at most every 30 seconds. |

## Errors

| Error | Thrown when |
| --- | --- |
| `PluginDefinitionError` | `definePlugin` / `defineTool` find problems; `problems` lists `{field, message}`. |
| `ToolRefusal` | A deliberate refusal; `reason` is one of `REFUSAL_REASONS`. |
| `SecretError` | An undeclared or unset secret is read; `secret` names it. |
| `ConfigError` | An undeclared, unset or mistyped setting is read; `setting` names it. |
| `CallerTokenError` | A caller token does not verify; `reason` is a `CallerRejection`. |

## Logs

`createLogger(sink, bound?)`. One JSON object per line: `ts`, `level`, `msg`, the bound `plugin`,
`plugin_version`, `tool`, `call_id`, and your fields. The runtime logs one `tool call` line per call
with `outcome` and `duration_ms`. Bound fields cannot be overwritten; arguments, results, tokens and
secret values are never logged by the SDK.

## Testing kit

`@f200/alex-plugin/testing` (Python: `alex_plugin.testing`) plays Alex for the plugin under test: a
fresh Ed25519 key and JWKS on loopback, a caller token minted per call, an MCP client, and mocks for
`ctx.http`.

In Python, `start_test_plugin(plugin, env=, fixtures=, http=, log_sink=)` is an async context manager
(`async with start_test_plugin(plugin) as kit:`), so there is no `close()`. Mocks are
`HttpMock(method=, host=, path=, respond=)` with `respond` a `MockResponse(status=, headers=, body=)` or a
function of the `httpx2.Request`; a string `path` matches exactly, an `re.Pattern` is searched. `call`
takes keyword options (`approval=`, `groups=`, `sub=`, `email=`, `progress=`) and returns
`CallResult(is_error, structured, text, refusal, progress)`.

```ts
import { startTestPlugin } from '@f200/alex-plugin/testing';

const kit = await startTestPlugin(plugin, {
  env: { CMDB_TOKEN: 't' },
  http: [{ method: 'GET', host: 'cmdb.example.com', path: '/api/v1/services/checkout', respond: { body: { team: 'payments' } } }],
});
const read = await kit.call('service_owner_find', { service: 'checkout' });
const write = await kit.call('change_ticket_create', { service: 'checkout', summary: 'pool 200' });
// write.refusal === 'approval_required'
await kit.close();
```

| `startTestPlugin(plugin, options)` | Meaning |
| --- | --- |
| `env` | The environment the plugin reads. |
| `fixtures` | `true` serves fixtures. |
| `http` | Mocks: `{method?, host, path (string or RegExp), respond (object or function)}`. A request no mock matches gets status 599, so the test sees it. |
| `logSink` | Log lines; dropped by default. |

| `TestPlugin` | Meaning |
| --- | --- |
| `call(tool, args?, {approval?, groups?, sub?, email?, progress?})` | `{isError, structured, text, refusal, progress}`. `approval: true` mints an approval id. |
| `mintToken(options?)` | A caller token as Alex mints it (audience `TEST_AUDIENCE`, `plugin:conn-test`). |
| `readiness()` | `GET /readyz`: `{status, ready, reasons}`. |
| `requests` | Every request `ctx.http` made, in order: `{method, url, body}`. |
| `running`, `close()` | The served plugin; stop it. |

## SDK parity

Read from the code of both SDKs. Where a row says *same*, behaviour and values are identical.

| Feature | TypeScript (`sdk/plugin-ts`) | Python (`sdk/plugin-py`) |
| --- | --- | --- |
| Define a plugin | `definePlugin({...})`, one object | `define_plugin(...)`, keyword arguments |
| Generate `plugin.yaml` | `run()` with `manifest [file]`: `npm run manifest` | `run()` with `manifest [file]`: `uv run plugin.py manifest` |
| `plugin.yaml` first line | `# yaml-language-server: $schema=.../plugin-manifest/v1/plugin.schema.json` | same |
| `RESERVED_ENV_PREFIX` (`ALEX_`) | exported from the package index | exported from `alex_plugin` |
| `ctx.http` timeout | 30000 ms (`timeoutMs`) for the whole request, retries included | same (`timeout_ms`) |
| Retries | 3 (`retries`), idempotent methods only, on 429/502/503/504 and network errors; backoff 250 ms doubling | same |
| `Retry-After` | seconds or a date, cut to `HTTP_DEFAULTS.maxRetryAfterMs` 30000; not settable per request | same (`max_retry_after_ms`) |
| Response size cap | 10 MiB (`maxResponseBytes`), then `response_too_large` | same (`max_response_bytes`) |
| Transport to replace in tests | `fetch` (`RuntimeOverrides.fetch`) | `httpx2` transport (`RuntimeOverrides.transport`) |
| Cancellation | `ctx.signal` (an `AbortSignal`) aborts the request and a retry wait | anyio cancellation of the call; no `signal` on `ctx` |
| Pagination call | `ctx.http.paginate(url, {items, next, maxPages, maxItems, request})` | `await ctx.http.paginate(url, items=, next=, max_pages=, max_items=, request=)` |
| Next page | one tagged union: `next: {kind: 'cursor' \| 'link' \| 'page', ...}` | three dataclasses: `NextCursor`, `NextLink`, `NextPageNumber` |
| Per-page request settings | `request`: a plain `HttpRequest` object | `request`: the `HttpRequest` dataclass |
| Page limits | `maxPages` 20, `maxItems` 1000; items cut to `maxItems` | same (`max_pages`, `max_items`) |
| Completeness | `Paged<T>`: `{items, pages, complete}`; `complete` false when a cap stopped the walk | `Paged[T]` dataclass, same fields |
| Secrets | `ctx.secrets.get`, `has`, `names` | same |
| Config | `ctx.config.get`, `string`, `number`, `boolean`, `has`, `names` | same |
| Caller | `ctx.caller`: `sub`, `email?`, `groups`, `callId`, `approvalId?`, `issuer`, `audience`, `expiresAt`, `verified` | same fields in snake_case; `groups` is a tuple |
| Fixture switch | `ALEX_PLUGIN_FIXTURES=1` (`ENV_FIXTURES`), `ctx.fixtures` | same |
| Test kit | `@f200/alex-plugin/testing`: `await startTestPlugin(...)`, then `kit.close()` | `alex_plugin.testing`: `async with start_test_plugin(...) as kit` |

Pagination follows the same rules in both SDKs, but it is shaped differently. TypeScript picks the next
page with a `kind` field on one object. Python picks it by the dataclass type and takes the options as
keyword arguments.
