# backup-freshness (Python)

An Agent Alex plugin in Python, on `alex-plugin` (`sdk/plugin-py`). One read tool answers "are the
declared backups fresh?" with a verdict that code computes, never a model.

| Tool | Tier | Answer |
| --- | --- | --- |
| `backup_freshness_check` | `read` | An envelope (subject, source, observed_at, age_seconds, complete) plus `max_age_hours` and `verdict` |

The tool reads `GET {BACKUP_API_URL}/api/v1/backups` through `ctx.http`, following `next_cursor` page by
page. Each item is `{"id": "...", "last_success_at": "<ISO 8601>" | null}`. For each backup in the
`backups` argument:

- **passed**: the last successful run is at most `MAX_AGE_HOURS` old;
- **failed**: it is older, or the API lists the backup with no successful run;
- **unknown**: the API does not list it. Unknown counts as not ok.

`complete` is false when the pagination cap was hit, so a partial listing is never presented as whole.

## Settings and secrets

| Name | Kind | Required | Default | What it is |
| --- | --- | --- | --- | --- |
| `BACKUP_API_URL` | config, string | yes | none | Base URL of the backup API; its host must be in `egress` (`backups.example.com`). |
| `MAX_AGE_HOURS` | config, number | no | `26` | The oldest a last successful run may be, in hours. |
| `BACKUP_API_TOKEN` | secret, optional | no | none | Sent as a bearer token when set. |

Without `BACKUP_API_URL` the plugin starts, `/readyz` answers 503 with `config_unset:BACKUP_API_URL`, and
every call is refused with `not_ready`. The optional token does not affect readiness.

## Run it

```sh
cd examples/plugins/backup-freshness-py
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

In fixture mode (`ALEX_PLUGIN_FIXTURES=1`) the tool answers from built-in demo data: `orders-db` fresh,
`billing-db` 49 hours old, `media-bucket` never succeeded, anything else unlisted. Results say
`source: fixture` and nothing leaves the process.

## Image

```sh
docker build -t backup-freshness .
docker run --read-only --cap-drop ALL --security-opt no-new-privileges -p 8080:8080 \
  -e ALEX_ISSUER=https://alex.example.com -e ALEX_PLUGIN_AUDIENCE=plugin:<connection id> \
  -e BACKUP_API_URL=https://backups.example.com backup-freshness
```

The Dockerfile installs from `uv.lock`, which the first `uv run` writes; commit it before building. This
plugin is not part of the shared `examples/plugins/Dockerfile` or `run-fixtures.sh`.
