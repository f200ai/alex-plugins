# alex-plugin

The Python SDK for F200 Alex plugins. A plugin is an MCP server plus a manifest v1 (`plugin.yaml`).
This package is the Python twin of `@f200/alex-plugin` (`sdk/plugin-ts`): the same manifest, the same
caller verification, the same wire behaviour, held together by the shared fixtures in `sdk/conformance`.

It is built on the official `mcp` Python SDK and pydantic.

## Install

The SDK is installed from git, not from a package index:

```sh
uv add "alex-plugin @ git+https://github.com/f200ai/alex-plugins#subdirectory=sdk/plugin-py"
```

## A plugin in one file

```python
from pydantic import BaseModel

from alex_plugin import ToolContext, define_plugin, define_tool


class StatusIn(BaseModel):
    service: str


class StatusOut(BaseModel):
    service: str
    status: str
    checked_by: str


def status_get(args: StatusIn, ctx: ToolContext) -> StatusOut:
    ctx.log.info("status read", service=args.service)
    return StatusOut(service=args.service, status="ok", checked_by=ctx.caller.sub)


plugin = define_plugin(
    name="my-plugin",
    version="0.1.0",
    tools=[
        define_tool(
            name="status_get",
            description="Returns the status of a service.",
            tier="read",
            input=StatusIn,
            output=StatusOut,
            handler=status_get,
        )
    ],
)

if __name__ == "__main__":
    plugin.run()
```

`python plugin.py` serves MCP over streamable HTTP at `/mcp` and a health check at `/healthz` on `PORT`
(default 8080). `python plugin.py manifest` writes `plugin.yaml`.

Start a new plugin with `alex plugin init --lang python`, check it with `alex plugin validate` and
`alex plugin test`.

## What the SDK does for you

- **Tools from pydantic models.** `input` and `output` are pydantic models. Their JSON Schemas are the
  tool's `inputSchema` and `outputSchema`. Arguments are validated strictly before the handler runs, the
  result is validated before it is sent, and it is returned as `structuredContent` plus the same JSON
  as text. A handler may be sync or async and may return the output model or a dict.
- **Tiers.** `tier` is `read`, `change` or `destructive`. It sets the MCP annotations
  (`readOnlyHint`, `destructiveHint`) and the default access (`allow`, `ask`, `deny`), which
  `default_access=` overrides per tool.
- **Manifest v1.** `define_plugin` checks the definition against the manifest rules and raises
  `PluginDefinitionError` naming every problem. The manifest is served as the MCP resource
  `alex-plugin://manifest` (`application/yaml`), so the file and the server cannot drift apart.
  The JSON Schema ships in the package: `manifest_schema_text()`. `description=` is not a manifest
  field: it is sent as the MCP server description (`serverInfo`).
- **Caller verification.** Alex signs a short-lived EdDSA JWT for each call and sends it in
  `_meta["ai.f200.alex/caller"]`. The SDK verifies signature, issuer, audience and expiry against the
  install's JWKS before the handler runs; a call without a valid token never reaches your code. The
  handler gets `ctx.caller` (`sub`, `email`, `groups`, `call_id`, `approval_id`).
- **Secrets.** Declared by environment variable name in `secrets=[SecretDeclaration(...)]`; the handler
  reads them with `ctx.secrets.get("NAME")`, and an undeclared name raises `SecretError`.
- **Settings.** Non-secret settings in `config=[ConfigDeclaration(...)]`, typed (`string`, `number`,
  `boolean`, `enum`) with an optional default; the handler reads `ctx.config.string("NAME")` (or `get`,
  `number`, `boolean`). An undeclared or mistyped name raises `ConfigError`.
- **Readiness.** The plugin starts while a required secret or setting is unset. `/readyz` then answers
  503 with the reasons (`secret_unset:NAME`, `config_unset:NAME`, `config_invalid:NAME`), and every call
  is refused as `not_ready`, naming them.
- **HTTP.** `ctx.http` (`request`, `get_json`, `send_json`, `paginate`) reaches only the `egress` hosts
  over HTTPS, with a timeout, retries for idempotent methods and a size cap.
- **Refusals.** `raise ToolRefusal(reason, message)`, `require_approval(ctx)` and `require_group(ctx, ...)`
  give an error result with a stable reason in `_meta["ai.f200.alex/refusal"]`; any other exception is
  logged and answered as an internal error without detail.
- **Answers.** `verdict(...)` and `ctx.envelope(...)` build a verdict with its partition and an envelope
  with subject, source and age.
- **Fixture mode.** With `ALEX_PLUGIN_FIXTURES=1` the plugin serves `define_plugin(fixtures=...)` instead
  of the handlers, fills unset secrets and settings with placeholders and marks envelopes
  `source: fixture`. `alex plugin test` turns it on when `fixtures/` has files.
- **Testing kit.** `alex_plugin.testing.start_test_plugin` serves the plugin on loopback with a test key,
  signs a caller token per call and answers `ctx.http` from `HttpMock`s.
- **Logs.** `ctx.log` writes one JSON object per line with `plugin`, `plugin_version`, `tool` and
  `call_id`. The caller token is never logged.

## Environment

| Variable               | Meaning                                                            |
| ---------------------- | ------------------------------------------------------------------ |
| `ALEX_ISSUER`          | Base URL of the Alex install that signs caller tokens.             |
| `ALEX_PLUGIN_AUDIENCE` | Audience of this plugin's tokens, `plugin:<connection id>`.        |
| `ALEX_JWKS_URL`        | Optional. Defaults to `<ALEX_ISSUER>/.well-known/jwks.json`.       |
| `ALEX_PLUGIN_FIXTURES` | `1` serves fixtures instead of the handlers.                       |
| `PORT`                 | Port to listen on, default 8080.                                   |

`define_plugin(..., caller="insecure-dev")` skips verification and listens on loopback only. It is for
a first local run, never for a deployed plugin.

## Authoring skills and guides

The package ships the authoring kit under `alex_plugin/authoring/`: the agent skills
`skills/<name>/SKILL.md` (plugin-author, bundle-author, agent-author, workflow-author, plugins-from-git)
and the plugin guides and worked examples `plugins/*.md`, `plugins/examples/*`. Read them with
`importlib.resources.files("alex_plugin") / "authoring"`, or copy a skill folder into your agent
client's skills folder.

## Development

```sh
uv sync
uv run ruff check . && uv run ruff format --check .
uv run pytest
```

`tests/test_conformance.py` runs the shared suite of `sdk/conformance`. The TypeScript SDK runs the same
files; change a case in the fixture, never in one harness.

`examples/cmdb` is the CMDB example ported from TypeScript. `template/` is what
`alex plugin init --lang python` copies: the root files plus one of `template/kinds/{read,http,change,verdict}`
(the same kinds as the TypeScript template), each with `plugin.py`, `plugin.yaml`, `fixtures/` and
`tests/`. `tests/test_template.py` checks every kind's manifest and fixtures.
