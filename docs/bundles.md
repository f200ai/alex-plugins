# Plugin bundles

A plugin bundle is a plugin with no server. It is one YAML or JSON document that extends
[manifest v1](manifest.md) with `http_tools` (HTTPS request templates and a JSON result mapping)
and `agents` (agent profiles: a system prompt, a tool allowlist, a tier ceiling, repositories, a
model, Slack channels and schedules; [agents.md](agents.md)). Alex stores the document, runs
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
```

The agent fields, Slack channels and schedules included, are in [agents.md](agents.md).

Templates are plain substitution, not a language. `{{input.<name>}}` is a top-level argument
declared in `input_schema.properties`; in the URL it is percent-escaped for its position (path
segment or query value), so an argument can never add a path segment, a query parameter or a
host. `{{secret.<NAME>}}` is a declared secret and is allowed only in a header value. The host is
always a literal from `egress`.

Limits: document 256 KiB; response 256 KiB by default, 1 MiB at most; timeout 10 s by default,
30 s at most; items 50 by default, 500 at most; 32 agents; system prompt 16 KiB.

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
message}` (all of them, not the first). Rules, in order: `parse`, `manifest`,
`tools_match_http_tools`, `egress_exact_hosts`, `https_url_in_egress`, `placeholders`, `headers`,
`body`, `input_schema`, `result_mapping`, `limits`, `agents`.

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

Secrets: set each declared secret on the connection's page under Integrations, MCP (Plugin
secrets section), or `PUT /v1/mcp-connections/:id/plugin-secrets/:name`. Values are SSM Parameter
Store SecureStrings under the plugin secret path `plugins/<bundle>/<NAME>`; they are never read
back. A call whose secret is missing answers with an error and sends nothing.

### Install from git

A bundle can live in a GitHub or GitLab repository instead of being pasted. Alex reads it through
an existing Git provider connection (Integrations, Git providers), so no new credential is stored.

```
mcp_connection_run action=plugin_source_connect forge_connection=<id> repo=acme/plugins ref=main path=plugins/tls-guard
mcp_connection_show view=plugin_source                    # count, in_sync, not_in_sync, and a verdict per source
mcp_connection_run action=plugin_source_sync connection=tls-guard
mcp_connection_run action=plugin_source_set_auto_sync connection=tls-guard auto_sync=true
mcp_connection_run action=plugin_source_disconnect connection=tls-guard
```

`path` is the bundle file, or a directory that holds `bundle.yaml`, `bundle.yml` or `bundle.json`.
`ref` is a branch or tag; empty is the default branch. In the web, the same steps are on Integrations, MCP servers,
panel **Plugin bundles from git**: the **Connect a git repository** form, a status line per
source, the **Sync now** button (labelled **Install** while the bundle was never installed) and the
**Auto sync** switch. The HTTP routes are under `/v1/mcp-connections/plugin-sources`.

Sync resolves the ref to a commit, reads the bundle at that commit and installs it exactly like
`bundle_upload`: the same validation, the same approval and four-eyes rules. Each source records
the installed commit, the document digest, `synced_at` and the last error. Text read from the
repository is marked `data_origin: repo`.

The verdict is computed by Alex. `in_sync` is true only for state `in_sync`; every other state
counts as not in sync:

| State | Meaning |
|---|---|
| `in_sync` | the installed commit is the newest commit of the ref |
| `behind` | the ref moved; the status line says "Behind by commit `<sha>`" |
| `never_installed` | connected, never installed |
| `source_unreachable` | the forge did not answer or refused the lookup |
| `invalid_bundle` | the newest commit does not validate; the installed bundle stays |
| `unknown` | never checked, last check rate-limited, or the last check is too old (the job is not running) |

Each source carries `installed_sha`, `remote_sha`, `checked_at` and `age_seconds`.

**Background check.** Every five minutes a job checks every source not checked in the last four
minutes, at most four at a time. Each check is one commit lookup. The bundle file is fetched only when the commit
moved past the installed one and auto sync is on; a commit already found invalid is not fetched
again. A rate limit from the forge stops the round, and the remaining sources wait for the next one.
With auto sync off the job only records the newest commit, so the verdict turns `behind`.

**Auto sync installs without approval.** With auto sync on, the job installs each new commit
without an approval request, egress and secret changes included. Turning it on is that consent,
so it needs the change approval permission (`ChangeApproval.Decide`). The answer and the web
switch both say "auto sync installs new commits without approval, including egress changes". If
the person who turned it on loses the permission, auto sync pauses and says so. Every automatic
install first writes a call-log record (tool `plugin_source:auto_sync`, caller
`auto_sync:<user>`) with the source, repository, ref, old and new commit, the egress and secret
diff, `auto_approved: true` and who turned auto sync on. If the record cannot be written, nothing is
installed. Validation still runs: an invalid commit is recorded as `invalid_bundle` and never
replaces the installed bundle. A manual sync with auto sync off keeps the normal approval.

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
