# Plugin bundles

A plugin bundle is a plugin with no server. It is one YAML or JSON document that extends
[manifest v1](manifest.md) with `http_tools` (HTTPS request templates and a JSON result mapping)
and `agents` (agent profiles: a system prompt, a tool allowlist, a tier ceiling, repositories, a
model, Slack channels and schedules; [agents.md](agents.md)), `workflows` (custom workflows:
a trigger, an autonomy and tool steps, the definition the console's Workflows page writes) and
`recipes` (ordered tool-call runbooks, the definition the Recipes page runs). Alex stores the document, runs
each tool's template itself through an egress guard and maps the answer. Alex never executes
customer code from a bundle: there is no script, no expression language and no plugin process.

A bundle is an MCP connection of kind `bundle`. Its tools go through the same path as every
other connection tool: search, approval, four-eyes, tool policy (named `plugin:<bundle>/<tool>`),
audit and call records.

Example: the `tls-guard` bundle below. Whether a bundle or an SDK plugin fits a job:
[sdk-guide.md](sdk-guide.md#bundle-or-sdk-plugin).

## 1. Write a bundle

Every manifest v1 field keeps its meaning (`name`, `version`, `sdk`, `description`, `secrets`,
`egress`, `audit`, `tools`). `tools` may be left out: it is derived from `http_tools`. When it is
present, each entry must equal its `http_tool` (name, tier, access, description).

```yaml
name: tls-guard
version: 1.0.0
egress: [crt.sh]                 # exact host names only: no wildcard, no IP address
audit: {arguments: redacted}     # or hash (default)
secrets:                         # optional; values never appear in the document
  - {name: API_TOKEN, description: Read token for the API}
http_tools:
  - name: certificates
    tier: read                   # read, change or destructive
    description: Unexpired certificates issued for a domain.
    input_schema:                # JSON Schema, type object; arguments are checked against it
      type: object
      required: [domain]
      properties: {domain: {type: string, pattern: "^(%\\.)?[A-Za-z0-9.-]+$"}}
    request:
      method: GET                # a read tool sends GET; change tools may POST, PUT, PATCH, DELETE
      url: "https://crt.sh/?q={{input.domain}}&output=json&exclude=expired"
      headers: {Authorization: "Bearer {{secret.API_TOKEN}}"}   # secrets only in headers
      # body: {name: "{{input.name}}"}                          # change tools only, JSON
    result:                      # RFC 6901 JSON pointers; "#" is the length of the document
      fields: {certificates_total: "#"}
      items:
        from: ""                 # pointer to an array; "" is the whole document
        limit: 100
        fields: {issuer: /issuer_name, not_after: /not_after}
    limits: {max_response_bytes: 1048576, timeout_seconds: 30}
agents:
  - name: cert-expiry
    description: Certificates that expire soonest.
    tools: [certificates, k8s_*] # an http_tool of this bundle, an Alex tool, a prefix* or plugin:<conn>/<tool>
    tier: read                   # read (default), propose or change: the highest tier it may call
    repos: [acme/infra]          # optional: owner/name, owner/* or owner/name/*
    system_prompt: |
      You check certificate expiry using only the certificates tool. ...
workflows:
  - enabled: false               # the starting state when the bundle is enabled (default false)
    definition:                  # a workflow definition, as a mapping or as a YAML/JSON string
      name: cert-check           # unique among the install's workflows
      trigger: {type: manual}    # manual, event, schedule, count, sequence or log_pattern
      autonomy: auto_read        # notify_only, ask or auto_read
      actions:
        - type: tool
          tool: mcp_connection_show            # an http_tool of this bundle, through upstream_call
          args: {view: upstream_call, connection: tls-guard, tool: certificates, arguments: {domain: example.com}}
        - type: tool
          tool: cost_spend_show                # or an Alex tool, at most change tier
recipes:
  - enabled: false               # the starting state when the bundle is enabled (default false)
    definition: |                # a recipe definition, as a YAML/JSON string or as a mapping
      name: cert_review          # unique among the install's recipes, built-in ones included
      description: Certificates of a domain and this month's spend.
      steps:
        - id: certs
          tool: mcp_connection_show            # an http_tool of this bundle, through upstream_call
          args: {view: upstream_call, connection: tls-guard, tool: certificates, arguments: {domain: example.com}}
        - id: spend
          tool: cost_spend_show                # or an Alex tool, at most change tier
```

The agent fields, Slack channels and schedules included, are in [agents.md](agents.md). A
workflow's `definition` is the same definition a console workflow has: trigger, conditions,
autonomy, cooldown and steps. Its name comes from the definition. A recipe's `definition` is the
same YAML a recipe saved on the install has: params, steps with `needs`, `when`, `foreach` and
`on_error`, and an output. Its name comes from the definition; a recipe whose steps call a tool
that is not read-only declares `mutating: true`.

Templates are plain substitution, not a language. `{{input.<name>}}` is a top-level argument
declared in `input_schema.properties`; in the URL it is percent-escaped for its position (path
segment or query value), so an argument can never add a path segment, a query parameter or a
host. `{{config.<NAME>}}` is a setting declared in `config` and is allowed in the URL, `query`,
headers and the body. `{{secret.<NAME>}}` is a declared secret and is allowed only in a header
value and in `auth.username`; `auth` is the usual way to send one. The host is always a literal
from `egress`.

Limits: document 256 KiB; response 256 KiB by default, 1 MiB at most; timeout 10 s by default,
30 s at most; items 50 by default, 500 at most; 32 agents; system prompt 16 KiB; 32 workflows;
32 recipes.

### Settings: `{{config.NAME}}`

A value that differs per install (an organisation, a region) is a setting, not an argument and not
a secret. Declare it in `config`; the call uses the stored value, else the default.

```yaml
config:
  - {name: REGION, description: Region the list is read from, type: string, default: eu}
http_tools:
  - name: items
    request: {method: GET, url: "https://api.example.com/{{config.REGION}}/items"}
```

An admin sets it with `mcp_connection_run action=config_set connection=<bundle> setting=REGION
value=us`. A setting with neither a value nor a default sends nothing; the error names that call.

### Query parameters: `request.query`

`query` is a map of parameter name to template. Values are query-escaped, names are sent in
alphabetical order after the query of `url`, and a parameter whose value renders empty (an optional
argument the caller left out) is not sent.

```yaml
request:
  method: GET
  url: "https://api.example.com/items"
  query: {status: "{{input.status}}", region: "{{config.REGION}}"}
```

### Secret auth: `request.auth`

`auth` sends one declared secret with every request of the tool, every page of a paged call
included. The value never appears in a result, a log, a call record or an error: where the upstream
echoes it, it is replaced by `[secret NAME]`.

| scheme | sends | fields |
| --- | --- | --- |
| `bearer` | `Authorization: Bearer <secret>` | `secret` |
| `basic` | `Authorization: Basic base64(username:secret)` | `username`, `secret` |
| `header` | `<name>: <secret>` | `name`, `secret` |
| `query` | query parameter `<name>=<secret>` | `name`, `secret` |

```yaml
secrets:
  - {name: API_KEY, description: API key of the account}
http_tools:
  - name: items
    request:
      method: GET
      url: "https://api.example.com/items"
      auth: {scheme: query, name: api_key, secret: API_KEY}
      # auth: {scheme: bearer, secret: API_KEY}
      # auth: {scheme: header, name: X-Api-Key, secret: API_KEY}
      # auth: {scheme: basic, username: "{{config.ACCOUNT}}", secret: API_KEY}
      # auth: {scheme: basic, username: "{{secret.API_KEY}}"}   # key as the user, empty password
```

### Pagination: `pagination`

A read tool that sends GET and maps `result.items` may read several pages in one call. The items of
every page are appended; `result.fields` come from the first page.

| type | the next page is | fields |
| --- | --- | --- |
| `cursor` | the value at JSON pointer `cursor`, sent back as query parameter `param` | `cursor`, `param` |
| `link_header` | the `rel="next"` URL of the `Link` header; https on the same host only | none |
| `page` | query parameter `param`, counted from `start` (1 unless set), until a page has no items | `param`, `start` |

```yaml
http_tools:
  - name: items
    tier: read
    request: {method: GET, url: "https://api.example.com/items"}
    pagination: {type: cursor, cursor: /meta/next_cursor, param: cursor, max_pages: 10}
    # pagination: {type: link_header}
    # pagination: {type: page, param: page, start: 1}
    result:
      items: {from: /data, fields: {id: /id, name: /name}}
```

Hard limits: `max_pages` is 5 by default and 20 at most, and one call reads at most 4 MiB over all
pages (it stops before a page that could pass that). The result always says how it ended: `pages`,
`complete` (true only when the upstream named no further page) and, when false,
`incomplete_reason` naming the limit that stopped it (`pagination.max_pages`, `result.items.limit`,
the byte limit, or a page the upstream named twice). An upstream error on any page fails the call.

### Upstream errors and the size limit

A non-2xx answer is a tool error `<host> answered HTTP <status>` plus `error_excerpt`: the first
2 KiB of the upstream's own body, with secrets masked. `view=calls` records the same text in
`error`.

```json
{"status": 422, "error": "api.example.com answered HTTP 422", "error_excerpt": "{\"message\":\"quantity must be positive\"}"}
```

A response over the size limit is refused as `response_too_large`; the error names the limit in
force, the setting that raises it and its ceiling:

```yaml
limits: {max_response_bytes: 1048576}   # default 262144, at most 1048576
```

Pure HTTP cannot inspect TLS: a bundle cannot open a handshake to an endpoint and read the chain,
protocol or ciphers it serves. tls-guard therefore reads the public certificate transparency log
(what was issued), not what an endpoint presents.

### Validation

Check a document without storing it:

```
mcp_connection_show view=bundle_check bundle="<document text>"
```

The answer is a verdict, not a list to read: `valid`, `verdict.ok`, `verdict.passed` and
`verdict.failed` partition the rules, and `findings` lists every finding as `{rule, path,
message, fix}` (all of them, not the first), the same four fields `plugin_check` and the CLI
give; `fix` is what to write instead. Rules, in order: `parse`, `manifest`,
`tools_match_http_tools`, `egress_exact_hosts`, `https_url_in_egress`, `method_matches_tier`,
`placeholders`, `headers`, `body`, `auth`, `input_schema`, `result_mapping`, `pagination`,
`limits`, `agents`, `notification_templates`, `workflows`, `recipes`.

The `workflows` rule holds each workflow to:

- its definition passes the workflow definition check (paths like `workflows[0].trigger.type`);
- no two workflows of the bundle share a name (case ignored), and at upload no workflow outside
  the bundle, a console workflow or another bundle's, holds the name;
- every tool step (`workflows[i].actions[j].tool`) names an Alex tool (`area_subject_verb`) outside
  the control plane (`self`, `mcp`, `kb`, `voice`, `chat`, `account`), or calls an http_tool of
  this bundle as `mcp_connection_show view=upstream_call` (read tools only) or
  `mcp_connection_run action=upstream_call`, with `args.connection` the bundle and `args.tool`
  one of its http_tools;
- no step calls a tool above `change`, the tier ceiling of a bundle's workflows: an Alex
  `*_delete` tool or a `destructive` http_tool is a finding;
- at upload, every Alex tool a step names is registered on the install: a well-formed name the
  install does not have is a finding `unknown tool: ... is not registered on this install`
  (find the name with `mcp_tool_find`). A step's tier is then the registered tool's (a
  destructive tool destructive, a write tool change, a draft tool propose, the rest read);
  offline, with no install to ask, it is its verb's (`delete` destructive, `run` change, `draft`
  propose, the rest read). An http_tool's tier is its declared one.

The `recipes` rule holds each recipe to:

- its definition parses and passes the recipe check (paths like `recipes[0].definition` for a
  definition that does not parse, `recipes[0].steps` or `recipes[0].<step>.<field>` for one that
  does not validate);
- no two recipes of the bundle share a name, no built-in recipe has it, and at upload no recipe
  outside the bundle, one saved on the install or another bundle's, holds it;
- every tool step (`recipes[i].steps[j].tool`) follows the tool rules of a workflow step above:
  an Alex tool outside the control plane, registered on the install at upload, or an http_tool of
  this bundle through `upstream_call`, and none above `change`;
- a recipe whose steps call a tool that is not read-only declares `mutating: true`
  (`recipes[i].mutating`).

The same check runs offline with the CLI, on a file:

```
alex plugin bundle --file bundle.yaml [--json]
```

It prints the verdict and every finding with its rule and path, and exits non-zero when the
bundle is not valid. Offline, Alex tool names are checked for their syntax only: whether the
install registers each tool, and whether a stored workflow or recipe already holds a name, is
checked at upload, and the CLI says so (`checked_at_upload` in `--json`).

A document that passes (the data of the answer):

```json
{
  "valid": true,
  "verdict": {
    "ok": true,
    "passed": ["agents", "auth", "body", "egress_exact_hosts", "headers", "https_url_in_egress",
      "input_schema", "limits", "manifest", "method_matches_tier", "notification_templates",
      "pagination", "parse", "placeholders", "recipes", "result_mapping", "tools_match_http_tools",
      "workflows"],
    "failed": [],
    "unknown": [],
    "reason": "all 18 passed"
  },
  "findings": []
}
```

A document that fails: its one tool has tier `read`, sends `POST`, and calls a host that
`egress` does not list.

```json
{
  "valid": false,
  "verdict": {
    "ok": false,
    "passed": ["agents", "auth", "body", "egress_exact_hosts", "headers", "input_schema", "limits",
      "manifest", "notification_templates", "pagination", "parse", "placeholders", "recipes",
      "result_mapping", "tools_match_http_tools", "workflows"],
    "failed": ["https_url_in_egress (1)", "method_matches_tier (1)"],
    "unknown": [],
    "reason": "2 failed: https_url_in_egress (1), method_matches_tier (1)"
  },
  "findings": [
    {
      "rule": "https_url_in_egress",
      "path": "http_tools[0].request.url",
      "message": "host \"other.example\" is not listed in egress",
      "fix": "Add other.example to egress, or correct the host of the URL."
    },
    {
      "rule": "method_matches_tier",
      "path": "http_tools[0].request.method",
      "message": "a read tool sends GET; POST may change something, so declare tier change or destructive",
      "fix": "Set request.method to GET for a tool of tier read, or declare tier change or destructive for a tool that sends another method."
    }
  ]
}
```

How to read it:

- `valid` (the same as `verdict.ok`) is the answer. False means the document would not be stored.
- `verdict.failed` names each broken rule once, with the number of its findings in brackets. Two
  different mistakes are two entries; here, the URL and the method.
- Each finding is one place to change: `path` is the field in the document (`http_tools[0]` is
  the first tool), `message` says what is wrong there, `fix` says what to change.
- Change every finding, then check again. The document is ready when `findings` is empty.

A finding of a rule with several causes names the cause in its `fix`:

```json
{"rule": "auth", "path": "http_tools[0].request.auth.name",
 "message": "query auth needs name",
 "fix": "Add name, the query parameter the upstream reads the key from, e.g. name: api_key."}
```

### next_steps and ready

The whole path can be finished over MCP, without the web UI and without a cloud console. Every
answer of `bundle_check`, `bundle_test`, `bundle_upload`, `bundle_enable`, `secret_set`,
`plugin_source_connect` and `add` with `kind=plugin` ends with `next_steps`: the calls that are
still needed, in order, each as `{tool, arguments, needs, why}`. `arguments` holds what is known
(the action or view, the connection, the secret or tool name); `needs` names what only the caller
has (`bundle`, `arguments`, `value` of a setting). The list is computed from stored state: required
secrets and settings that are unset, tools awaiting review, and whether the newest tool call in
the call log ended `ok`. Follow the first step, read the next answer, repeat.

An install with nothing left answers `next_steps: []` and `ready: true`. `view=bundle
connection=<name>` shows the same verdict with what it was computed from:

| `readiness` field | Partition |
| --- | --- |
| `tools` | `enabled` / `awaiting_review` |
| `secrets` | `set` / `unset` / `unknown` |
| `config` | `set` / `unset` / `unknown` |
| `last_call` | `state`: `ok` / `failed` / `none`, with the tool, its call log status and time |

A state that could not be read is `unknown`, is named, and counts as not ready. `last_call` is the
newest call of one of the bundle's tools; the audit records of secret and setting changes are not
tool calls.

### Dry run

Run one read tool of a document once, before or after uploading it:

```
mcp_connection_run action=bundle_test bundle="<document text>" tool=certificates arguments={"domain":"example.com"}
```

The request goes out under the same egress guard and limits as a stored bundle's call, and
nothing is stored or enabled. The answer is `ran`, `ok`, `status` (the HTTP status), `result` (the
mapped result a stored call would return), `duration_ms`, and for a non-2xx answer `error_excerpt`:
the start of the response body with credentials redacted. Rules:

- Read tier only. A `change` or `destructive` tool is refused with the reason and sends nothing;
  it runs after upload through `action=upstream_call`, which waits for approval.
- Declared secrets must already be set. Secrets are kept per uploaded bundle, so a tool that uses
  one runs only when a bundle of the same name is uploaded and each secret it uses is set; every
  missing one is named in `missing_secrets`, and `next_steps` says how to set it.
- A document that allows a host the uploaded bundle does not is not lent that bundle's secrets:
  upload it first.

### From the command line: `alex bundle`

The same validator and the same executor, with no install and no network:

```
alex bundle init --name disk-items --template read    # or secret, change, agent: bundle.yaml, fixtures/, README.md
alex bundle validate --file bundle.yaml               # findings as {rule, path, message, fix}
alex bundle test --file bundle.yaml                   # replays every fixtures/*.json
alex bundle test --file bundle.yaml --live --tool list_items --args '{}' --config REGION=us
alex bundle upload --file bundle.yaml                 # needs "alex login"; prints next_steps
```

The last line of each is the verdict: `alex bundle <command>: ok` or `alex bundle <command>: not
ok, <n> findings`; `--json` prints one object with `ok` and `findings`. A test that ran no fixture
is not ok, and the tools without a fixture are named in `untested_tools`.

A fixture is one recorded call: the request the tool must send, the recorded response, and the
answer it must map to. The members of `expect` left out are not compared.

```json
{
  "tool": "list_items",
  "arguments": {},
  "config": {"REGION": "eu"},
  "secrets": {"API_TOKEN": "stand-in-value-of-a-recording"},
  "exchanges": [{
    "request": {"method": "GET", "url": "https://api.example.com/v1/items", "headers": {"Authorization": "Bearer stand-in-value-of-a-recording"}},
    "response": {"status": 200, "body": {"items": [{"id": "1"}]}}
  }],
  "expect": {"ok": true, "status": 200, "fields": {"items_total": 1}, "items": [{"id": "1"}], "complete": true}
}
```

A paged tool lists one exchange per page, in order. `expect` may also hold `items_total`,
`refused` (the egress guard's reason) and, with `"ok": false`, `error_contains`. A fixture holds a
stand-in for a secret, never a value. A live test reads a secret from the environment variable
`ALEX_BUNDLE_SECRET_<NAME>`; it is never a flag. `--live` sends the real request with no approval
in between, so use it for read tools.

### Schema

[bundle.schema.json](bundle.schema.json) is the JSON Schema of a bundle document, generated from
the Go types (`just golden-update` rewrites it; never edit it). Put this on the first line of a
`bundle.yaml` and an editor checks the shape as you type:

```yaml
# yaml-language-server: $schema=https://f200.tech/schemas/plugin-bundle/v1/bundle.schema.json
```

The schema covers the shape. The rules across fields (a host listed in `egress`, a secret declared
before it is used, a read tool sending GET) are the validator's: `alex bundle validate`.

## 2. Upload through MCP

```
mcp_connection_run action=bundle_upload bundle="<document text>"
```

Upload validates first. An invalid document is not stored and the answer carries every finding.
A valid one is stored as connection `<name>` with **every tool disabled and in review**
(`needs_review`), and the answer says what to do next. Uploading the same name again replaces the
document on the same connection; tools whose template changed go back to review. A name already
used by an MCP server or SDK plugin connection is refused (conflict).

Upload is an admin write on this install (`mcp.connection.bundle_upload`, product reach) and goes
through the same approval and four-eyes rules as the other `mcp_connection_run` actions.

Secrets: a secret value never passes a tool argument and is never in a tool result. From MCP:

```
mcp_connection_run action=secret_set connection=tls-guard secret=API_TOKEN
```

depends on the client. A client that declared URL-mode elicitation (`capabilities.elicitation.url`,
protocol 2026-07-28 or later) is sent to the secret form inside the call: it shows the page, the
person types the value there, and the retried call answers the secret's status, never the link.
Form-mode elicitation is never used for a secret. Any other client gets a **one-time link**
(`secret_link.link.url`) to the secret form of that secret, with
`written: false` and the `next_steps` that follow once the form is submitted. Give the link to a
person who may manage connections: they open it, sign in, type the value, and Alex writes it to
Parameter Store as a SecureString under `plugins/<bundle>/<NAME>`. The link is not a credential (the
web session and the manage permission are still checked), holds for 15 minutes, and is used up by
its first submission: the use is recorded atomically (`mcp_connection_plugin_link_uses`, only the
ticket's digest), so two submissions racing cannot both write, and deleting the secret does not
open the link again. A call that carries `value`, or `secret_source=value`, is refused
before it is recorded or filed for approval. To point the secret at a parameter or secret the
install already keeps, pass `secret_source=parameter|secret` with `secret_ref`; that writes only
the reference.

The same form is on the connection's page under Integrations, MCP (Plugin secrets section), and
behind `PUT /v1/mcp-connections/:id/plugin-secrets/:name`. Values are never read back. A call
whose secret is missing answers with an error and sends nothing.

### Install from git

A bundle can live in a GitHub or GitLab repository instead of being pasted: one bundle, or a
directory of bundles, at a branch, a tag or a pinned commit. Alex checks it on every push and every
five minutes, shows a classified diff when the repository differs from the installed bundle, and
installs it under the source's sync policy (`manual` by default, or `auto` for non-widening
changes). Every install is in the audit ledger, and a rollback installs an earlier commit again.

```
mcp_connection_run action=plugin_source_connect forge_connection=<id> repo=acme/plugins ref=main path=plugins/tls-guard
mcp_connection_show view=plugin_source_diff connection=tls-guard
mcp_connection_run action=plugin_source_sync connection=tls-guard
```

Repository layout, policies, what widens, every MCP call, the console and rollback:
[plugins-from-git.md](plugins-from-git.md). A bundle installed from git cannot be replaced by an
upload.

### In the web console

Everything above is also in the console under Integrations -> MCP servers -> "Add plugin or bundle",
through HTTP routes that call the same service functions as the MCP actions:

| Console | Route | MCP action |
| --- | --- | --- |
| Check (findings with rule, path, message and fix; Store stays disabled until the check passes) | `POST /v1/mcp-connections/bundles/check` | `view=bundle_check` |
| Store | `POST /v1/mcp-connections/bundles` | `bundle_upload` |
| Bundle panel on the detail page | `GET /v1/mcp-connections/{id}/bundle` | `view=bundle` |
| Readiness panel | `GET /v1/mcp-connections/{id}/readiness` | `ready`, `readiness` and `next_steps` of `view=bundle` and of every install answer |
| Enable bundle, Disable bundle | `POST /v1/mcp-connections/{id}/bundle/enable`, `.../disable` | `bundle_enable`, `bundle_disable` |
| Remove | `DELETE /v1/mcp-connections/{id}/bundle` | `bundle_remove` |
| Try tool (enabled read tools only; one real call, in the call log) | `POST /v1/mcp-connections/{id}/tools/{tool}/try` | `view=upstream_call` |

A change that needs approval answers 202 with the approval to open, exactly as over MCP. The detail
page also holds the secret form, the settings editor and the agents of the bundle. For an SDK
plugin the same page shows the connection id, the token audience and the issuer with a copy button
each: register the plugin first, then deploy it with those values
([sdk-guide.md](sdk-guide.md)).

## 3. Approve and enable

Review the stored bundle, its tools and agents:

```
mcp_connection_show view=bundle connection=tls-guard
mcp_connection_show view=bundle                      # every bundle, with tool counts
```

Then enable it, which approves and enables every tool as listed now:

```
mcp_connection_run action=bundle_enable connection=tls-guard
```

`bundle_enable` is an `mcp_connection_run` action, so it waits for approval like the other admin
actions. One tool can still be switched off or have its risk raised with `action=tool`.
`bundle_enable` also makes the bundle's agents live agent profiles (source `bundle:<name>`); an
agent name or Slack channel another bundle or a built-in agent holds aborts the enable and names
both. `bundle_disable` disables every tool and the agents and keeps the document; `bundle_remove`
deletes the connection, its tools, its secrets, its agents and the document. Uploading or syncing
an enabled bundle again updates its agents.

`bundle_enable` also makes the bundle's workflows custom workflows, with source `bundle:<name>`
and the enabling user as their author; each starts enabled or disabled as its `enabled` says. A
workflow name another workflow holds aborts the enable and names both. In the console a bundle
workflow can be switched on or off, and copied to an own workflow to change it; its definition
changes only with the bundle. `bundle_disable` and `bundle_remove` delete the bundle's workflows.
Uploading or syncing an enabled bundle again updates its workflows (a new version of each) and
keeps the state each was switched to. `mcp_connection_show view=bundle` counts each bundle's
`workflows`.

`bundle_enable` also makes the bundle's recipes install recipes, with source `bundle:<name>` and
the enabling user as their author; each starts enabled or disabled as its `enabled` says, and a
disabled recipe is listed but does not run. A recipe name another recipe holds aborts the enable
and names both. A bundle recipe is read-only: saving or deleting it is refused, and the Recipes
page shows its bundle with a "Copy to my own" button (`POST /v1/recipes/copy`), which saves it as
an install recipe, enabled, named `<name>_copy` unless named otherwise. It can be switched on or
off (`POST /v1/recipes/enabled`). `bundle_disable` and `bundle_remove` delete the bundle's
recipes. Uploading or syncing an enabled bundle again updates its recipes and keeps the state
each was switched to. `mcp_connection_show view=bundle` counts each bundle's `recipes`, and the
diff of a git source names recipes added, removed and changed; a new recipe, or a tool a recipe
calls that it did not call before, widens (`recipe_added`, `recipe_tool_added`).

## 4. Use from Claude Code

Once enabled, the tools are found like any connection tool:

```
mcp_connection_show view=upstream_tools query=certificates
mcp_connection_show view=upstream_call connection=tls-guard tool=certificates arguments={"domain":"example.com"}
```

A read tool answers through `view=upstream_call`. A change or destructive tool is called with
`mcp_connection_run action=upstream_call connection=<bundle> tool=<tool> arguments={...}` and
waits for approval, which covers exactly those arguments; its reach is `estate(DirectExternal)`.
Tool policy rules name the tool `plugin:<bundle>/<tool>`.

Every answer names its subject (bundle, tool, host), its source and age (`observed_at`,
`age_seconds`, live), the HTTP status, the mapped `fields` and `items` with `items_total`, any
pointers that matched nothing (`missing`), and, when the egress guard refused, why (`refused`).

The agents are an MCP prompt: `plugin_bundle_agent` with arguments `bundle` and `agent`. In
Claude Code, pick the prompt (for example `/mcp__aidevops__plugin_bundle_agent tls-guard
cert-expiry`). It returns the agent's system prompt followed by its allowed tools and the exact
call for each.

In Claude Code the prompt is guidance: the caller's own permissions apply. Inside Alex (a Slack
channel bound to the agent, or the agent's schedule) the profile is enforced on every call before
the tool policy: a tool outside the allowlist, a call above the tier or a repository outside
`repos` is refused, and the refusal names the agent and the limit ([agents.md](agents.md)).

## 5. Use from a schedule

A workflow with a schedule trigger and a `tool` action calls the bundle's read tool through
`mcp_connection_show`. The workflow engine runs only read-only tools from a schedule; a change
tool runs only through the approval flow.

```yaml
name: cert-expiry-daily
trigger:
  type: schedule
  schedule: {expression: "every day at 8", timezone: Europe/Kyiv}
actions:
  - type: tool
    tool: mcp_connection_show
    args:
      view: upstream_call
      connection: tls-guard
      tool: certificates
      arguments: {domain: example.com}
autonomy: auto_read
```

## Egress guard

Each call:

- HTTPS only, port 443, no user info.
- The host must equal an `egress` entry exactly.
- The host is resolved once and every address is checked; the connection dials that checked
  address, so DNS cannot change between check and connect. Loopback, private (RFC 1918, CGNAT,
  ULA), link-local, cloud metadata (169.254.169.254, 169.254.170.0/24, fd00:ec2::254) and any
  other non-public address is refused, also when only one of several addresses is.
- Redirects are followed only to the same host over HTTPS, at most 3.
- The response is cut off at the size limit (refused, not truncated) and the call at the time
  limit.

On an install without network lockdown Alex reaches the host directly from its own process.

On a locked-down install (the default) nothing leaves but through the install's egress proxy, so
the call goes through it. The proxy resolves the name and lets out only hosts of the install's
egress policy; the address checks above are then the proxy's. A host that is in the bundle's
`egress` but not in the install's egress policy is refused as `host_not_in_install_egress`: an
install admin adds it as an extra rule of the egress policy (an approved change), once per host:
`k8s_network_draft kind=egress_request` with `params.add_rules` and `params.reason` opens the
approval request, and `k8s_network_run action=egress_apply params.request_id=<id>` applies it once
approved. A host the policy lets through but whose name the proxy cannot resolve (it answers 503) is
refused as `install_egress_upstream_unresolved`: the likely cause is the install's DNS firewall allow
list, which must hold the name as well.
