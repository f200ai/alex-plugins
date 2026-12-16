# maintenance-window (Python)

An Agent Alex plugin in Python, on `alex-plugin` (`sdk/plugin-py`). One read tool lists maintenance
windows; one change tool creates a window, and only after a person has approved the call.

| Tool | Tier | Default access | Answer |
| --- | --- | --- | --- |
| `maintenance_window_list` | `read` | `allow` | An envelope (subject, source, observed_at, age_seconds, complete) plus `count` and `windows`, sorted by start |
| `maintenance_window_create` | `change` | `ask` | `window_id`, `service`, `starts_at`, `ends_at`, `requested_by`, `approval_id` |

`maintenance_window_list` reads `GET {MAINTENANCE_API_URL}/api/v1/windows` (with `service` when given)
through `ctx.http`, following `next_cursor` page by page; `complete` is false when the pagination cap was
hit. `maintenance_window_create` sends `POST {MAINTENANCE_API_URL}/api/v1/windows` with the service, the
start and end in UTC, the reason, the caller (`ctx.caller.sub`) and the approval id, plus the call id as
`idempotency-key`. The input is strict: a start without a time zone, or a duration outside 5 to 1440
minutes, is refused before any request.

## The approval flow

An admin registers the plugin with Alex, which reads the manifest: `maintenance_window_create` has tier
`change`, so its default access is `ask`. When a person or an agent calls it, Alex does not call the
plugin; the call returns a pending approval instead. A human approves it in Alex, and only then does Alex
call the plugin, with the approval id in the signed caller token. The handler checks that id with
`require_approval(ctx)` and refuses with `approval_required` without it, so the plugin never acts on a
call that skipped the approval.

## Settings and secrets

| Name | Kind | Required | Default | What it is |
| --- | --- | --- | --- | --- |
| `MAINTENANCE_API_URL` | config, string | no | `https://maintenance.example.com` | Base URL of the maintenance API; its host must be in `egress`. |
| `MAINTENANCE_API_TOKEN` | secret | yes | none | Sent as a bearer token, read with `ctx.secrets.get`. |

Without `MAINTENANCE_API_TOKEN` the plugin starts, `/readyz` answers 503 with
`secret_unset:MAINTENANCE_API_TOKEN`, and every call is refused with `not_ready`.

## Run it

```sh
cd examples/plugins/maintenance-window-py
uv run pytest                                   # unit tests on alex_plugin.testing
uv run plugin.py manifest                       # rewrites plugin.yaml; CI compares it
ALEX_PLUGIN_FIXTURES=1 uv run plugin.py          # MCP on :8080/mcp, /healthz, /readyz
alex plugin test                                # alex plugin test: ok
```

`alex-plugin` comes from the git tag `alex-plugin-py-v0.2.0` of `f200ai/alex-plugins` (see
`[tool.uv.sources]`); it is not on PyPI. To test against the SDK in this repository instead, without editing
`pyproject.toml`:

```sh
uv run --no-project --with-editable ../../../sdk/plugin-py --with pytest --with ruff --with mypy \
  sh -c 'ruff check . && ruff format --check . && pytest && mypy'
```

In fixture mode (`ALEX_PLUGIN_FIXTURES=1`) the tools answer from built-in demo data: two windows, one for
`billing` and one for `search`, and a created window `mw-0001`. The create fixture still needs an approval
id. Results say `source: fixture` and nothing leaves the process.

## Image

```sh
docker build -t maintenance-window .
docker run --read-only --cap-drop ALL --security-opt no-new-privileges -p 8080:8080 \
  -e ALEX_ISSUER=https://alex.example.com -e ALEX_PLUGIN_AUDIENCE=plugin:<connection id> \
  -e MAINTENANCE_API_TOKEN=<token> maintenance-window
```

The Dockerfile installs from `uv.lock`, which the first `uv run` writes; commit it before building. This
plugin is not part of the shared `examples/plugins/Dockerfile` or `run-fixtures.sh`.
