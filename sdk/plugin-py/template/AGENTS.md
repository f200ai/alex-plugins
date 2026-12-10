# Plugin rules

This repository is an Agent Alex plugin: an MCP server (`plugin.py`, built on `alex-plugin`) plus a
manifest (`plugin.yaml`). Alex reads the manifest the running plugin serves (the SDK builds it from
`define_plugin`), checks the listed tools against it, and calls them on behalf of a person. These rules
keep the plugin valid. Follow them exactly.

## The loop

1. Change `plugin.py`, `fixtures/` and `tests/` together (see "Adding a tool"). Run `uv run pytest`.
2. Run `uv run plugin.py manifest`. It rewrites `plugin.yaml` from the code. Commit the result.
3. Run `alex plugin validate`. It lists every problem of `plugin.yaml`. Fix them in `plugin.py`.
4. Run `alex plugin test`. It starts the plugin, lists its tools, checks them against `plugin.yaml` and
   calls each tool with its fixtures. It prints one row per check and a verdict line.
5. The work is done only when the last line is `alex plugin test: ok`. A finding names what to fix. Never
   report success without that line, and never edit a fixture's `expect` just to make a row pass.

`alex plugin test` starts the plugin with `uv run plugin.py`, which installs the dependencies and writes
`uv.lock` on the first run. Commit `uv.lock`; the image and CI install exactly what it pins.

## Files

| File                       | What it is                                                          |
| -------------------------- | ------------------------------------------------------------------- |
| `plugin.py`                | Tool definitions and the server. The only code entry point.         |
| `plugin.yaml`              | Manifest v1, written by `uv run plugin.py manifest`. Never by hand. |
| `fixtures/*.json`          | One or more calls per tool, with the expected result.               |
| `tests/test_plugin.py`     | Unit tests on `alex_plugin.testing`, run by `uv run pytest`.        |
| `pyproject.toml`           | Dependencies. The plugin is a script, not a package.                |
| `uv.lock`                  | The pinned dependencies, written by uv.                             |
| `Dockerfile`               | Non-root image that runs with a read-only root filesystem.          |
| `.github/workflows/ci.yml` | The same loop in CI.                                                |

## Adding a tool

Do all five steps; `alex plugin test` fails when one of the first four is missing.

1. In `plugin.py`, write a pydantic model for the input and one for the output, a handler
   `def handler(args: Input, ctx: ToolContext) -> Output` (plain or `async`), and add
   `define_tool(name=, description=, tier=, input=, output=, handler=)` to the `tools` list of
   `define_plugin`. Add a fixture function for the tool to `define_plugin(fixtures={...})`.
2. Add `fixtures/<tool name>.json`. More cases go into `fixtures/<tool name>.<case>.json`.
3. Bump `version` in `plugin.py` and `pyproject.toml` to the same value.
4. Run `uv run plugin.py manifest` and commit `plugin.yaml`.
5. Test the handler in `tests/test_plugin.py` with `start_test_plugin`: `HttpMock` answers `ctx.http`,
   `kit.call(..., approval=True)` signs an approval, `kit.readiness()` reads `/readyz`.

Tool names are lowercase with underscores, `<object>_<verb>`: `orders_list`, `order_cancel`.

## Tiers

| Tier          | Use it when                                       | Default access the SDK writes |
| ------------- | ------------------------------------------------- | ----------------------------- |
| `read`        | The tool changes nothing anywhere.                | `allow`                       |
| `change`      | The tool changes something and it can be undone.  | `ask`                         |
| `destructive` | The change cannot be undone, or data can be lost. | `deny`                        |

When unsure, pick the higher tier. A manifest tier below what the tool does fails the check; a tier above
it passes. Never write MCP annotations by hand: the SDK derives them from `tier`. Pass
`default_access="ask"` to `define_tool` only when the default of the tier is wrong for this tool.

## Fixtures

```json
{
  "arguments": { "service": "billing" },
  "expect": { "is_error": false, "structured_content": { "service": "billing", "healthy": true } }
}
```

- `arguments` is the tool input. `expect.is_error` defaults to `false`.
- `expect.structured_content` is compared as a subset: every field written here must be in the result
  with the same value; fields not written are ignored. Leave out values that change between runs.
- `alex plugin test` runs the plugin with `ALEX_PLUGIN_FIXTURES=1`: each call is answered by the tool's
  function in `define_plugin(fixtures=...)`, not by the handler, and calls nothing upstream. A fixture
  function still calls `require_approval(ctx)` for a change. Results built with `ctx.envelope` say
  `source: fixture`. The handler itself is covered by `tests/`.
- Add one fixture with `"is_error": true` for an input the tool must refuse; `"refusal": "<reason>"`
  names the expected reason.
- Every tool needs at least one fixture. A fixture for a tool that is not in `plugin.yaml` fails.
- `caller` is optional and sets claims of the signed caller token for that call:
  `"caller": { "approval_id": "apr-1", "groups": ["sre"] }`. `groups` replaces the default groups; use it
  to test a handler that checks `ctx.caller.groups` or `ctx.caller.approval_id`.
- `alex plugin test` also calls one passing fixture without a caller token and needs an authentication
  refusal: a plugin that answers it, or refuses for another reason, fails.

## Hard rules

- `plugin.yaml` is always the output of `uv run plugin.py manifest`. CI fails when the committed file
  differs from what the code generates.
- Alex governs from the manifest the running plugin serves at `alex-plugin://manifest`, not from the
  file; it is the same manifest v1. `alex plugin test` fails on every difference (tools, tiers,
  `default_access`, secrets, egress, audit) between `plugin.yaml` and the served manifest.
- Secrets come only from `ctx.secrets.get("NAME")`, with `NAME` listed in
  `define_plugin(secrets=[SecretDeclaration(name=, description=)])`. Never read `os.environ` for a
  credential, never put a value into code, a fixture, a log line or the manifest. On an Alex-hosted
  runtime Alex delivers the values; a self-hosted plugin holds its own secrets and sets them as
  environment variables of its process.
- Settings that are not secret (a base URL, a limit) are `define_plugin(config=[ConfigDeclaration(...)])`
  and are read with `ctx.config.string("NAME")` (or `number`, `boolean`). A required setting or secret
  that is unset keeps `/readyz` false, naming it, and every call is refused with `not_ready`.
- Call other services through `ctx.http` (`get_json`, `send_json`, `request`, `paginate`): it allows only
  the egress hosts over HTTPS, times out, retries and refuses with a stable reason.
- Every host the plugin calls is listed in `define_plugin(egress=[...])`. Alex enforces the list only on
  runtimes it hosts (Fargate, the agent chart); a self-hosted plugin is not blocked, so keep the list
  exact anyway: it is what an admin approves.
- Never use `caller="insecure-dev"`. `alex plugin test` signs a real caller token with a local key, so
  the check always runs. Use `ctx.caller.sub` for the person; never trust a user id from the arguments.
- Return the output model (or a dict that matches it). Do not build MCP content by hand.
- Input validation is strict: `"2"` is not an integer. Put constraints into the model
  (`Field(min_length=1)`), not into the handler.
- Log through `ctx.log`. Never log arguments, results, tokens or secrets.
- Every call to another service has a timeout. A plain handler runs in a worker thread, so a blocking
  client is fine there; an `async` handler must use an async client and never block.
- `alex-plugin` comes from the git tag in `[tool.uv.sources]`. Do not remove that source: no package of
  that name on PyPI is ours.
- The image stays non-root and writes nothing at run time. Do not add `USER root`, a writable volume or
  a build step that runs at start.

## Commands

| Command                              | What it does                                                      |
| ------------------------------------ | ----------------------------------------------------------------- |
| `uv run plugin.py manifest`          | Writes `plugin.yaml` from the code.                               |
| `alex plugin validate`               | Checks `plugin.yaml` and lists every problem. Starts nothing.     |
| `alex plugin test`                   | Starts the plugin and runs every check. Exit code 0 only on PASS. |
| `alex plugin test --run "<command>"` | Uses another start command (default `uv run plugin.py`).          |
| `alex plugin register --url <url>`   | Asks the Alex install to add the running plugin as a connection.  |

`alex plugin register` needs `ALEX_URL` and `ALEX_TOKEN`, and an admin approves the request in Alex. Run
it only when the person asks for it.
