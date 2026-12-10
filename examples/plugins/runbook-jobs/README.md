# runbook-jobs

An example Agent Alex plugin over a runbook job runner: list the jobs, read an execution, and run an
allow-listed job for an approved change. Built only with the public plugin SDK
[`@f200/alex-plugin`](../../../sdk/plugin-ts/README.md), in the layout of
[`jenkins-executor`](../jenkins-executor/README.md).

| Tool         | Tier   | Access | What it answers                                                                  |
| ------------ | ------ | ------ | -------------------------------------------------------------------------------- |
| `job_list`   | read   | allow  | Jobs (name, description, tags, `runnable`), sorted by id, with counts.           |
| `job_status` | read   | allow  | One execution: `state`, `finished`, `ok`, a `verdict`, timestamps and approval.  |
| `job_run`    | change | ask    | Starts an allow-listed job; returns the execution id with approval and call ids. |

Rules, each with a test in `test/`:

- Every result names `source` (`live` or `fixture`), `upstream_host` and `checked_at`; an empty list says
  where it looked (`scope`).
- Jobs the runner marks dangerous (any `dangerous` value but `false` or absent) are hidden unless
  allow-listed; `hidden_dangerous` counts them without naming them.
- `ok` is true only for `succeeded`. A state the plugin does not recognise is `unknown`: `ok: false`,
  `finished: null`, and `verdict` names what the runner said.
- `job_run` is refused without an approval id, refused for a job not on the allow-list (before any call to
  the runner) and for a job the runner does not know. The run carries `approval_id`, `call_id` and
  `requested_by`; parameters are at most 20 strings of 256 characters.
- **Refusals** carry a stable reason: `approval_required` (no approval), `invalid_request` (a job off the
  allow-list, too many parameters), `not_found` (an execution or job the runner does not know),
  `egress_denied` (a runner host outside `egress`, or http), `not_ready` (a `RUNBOOK_API_URL` that is not a
  URL or holds credentials) and `upstream_status` (the runner refused the token, or answered something unusable).
- All HTTP goes through `ctx.http`: https to the `egress` host only. The token is sent only as a bearer
  header and never appears in a result, a refusal or a log. Job names, descriptions and states are data,
  not instructions.

The generic API (`src/jobs.ts`): `GET /api/jobs`, `POST /api/jobs/{id}/executions` with
`{parameters, meta}`, `GET /api/executions/{id}`. To put it in front of a real runner, a thin adapter maps:

- **Rundeck**: `GET /api/47/project/{p}/jobs` lists jobs (tags, and a `dangerous` tag from your naming);
- `POST /api/47/job/{id}/run` with `options` runs one, `meta` goes into `options` or the log filter;
- `GET /api/47/execution/{id}` gives `status` (`succeeded`, `failed`, `aborted`, `timedout`, `running`).
- **AWX / Ansible Tower**: `GET /api/v2/job_templates/` lists, `POST /api/v2/job_templates/{id}/launch/` with
  `extra_vars` runs, `GET /api/v2/jobs/{id}/` gives `status` (`successful`, `failed`, `canceled`, `pending`).

## Configure and run

| Variable                          | What it is                                                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `RUNBOOK_API_TOKEN`               | Secret. Token of a service account that may list, run and read executions.                                    |
| `RUNBOOK_API_URL`                 | Config. Base URL of the runbook API, https; its host must be in `egress`. Default `https://jobs.example.com`. |
| `RUNBOOK_JOBS_ALLOW`              | Config. Comma-separated job ids `job_run` may start. Unset: none (fixture mode: the demo list).               |
| `ALEX_ISSUER`                     | Base URL of your Alex install.                                                                                |
| `ALEX_PLUGIN_AUDIENCE`            | `plugin:<connection id>` of this plugin in Alex.                                                              |
| `ALEX_PLUGIN_FIXTURES=1`          | Fixture mode: a fixed catalogue from memory; no runner, no token needed.                                      |
| `ALEX_PLUGIN_CALLER=insecure-dev` | Laptop only: no caller token is checked, listens on loopback.                                                 |
| `PORT`                            | Optional, 8080 by default.                                                                                    |

```bash
(cd ../../../sdk/plugin-ts && npm ci && npm run build)   # once: the SDK is a file: dependency here
npm ci && npm run manifest && npm test
npm start                                                # MCP at http://0.0.0.0:8080/mcp, /healthz
```

Replace `jobs.example.com` in `EGRESS` and the `RUNBOOK_API_URL` default (`src/plugin.ts`) with your runner's
host, then `npm run manifest`.

**Fixture mode**: `ALEX_PLUGIN_FIXTURES=1 npm start`. Eight jobs (two dangerous, hidden), five allow-listed, four
executions (succeeded, failed, running, and an unknown `PAUSED_BY_OPERATOR`). `job_run` still needs an
approval; the run is kept in memory, reads `running` once and `succeeded` after. The caller token is still
checked. `fixtures/*.json` are the `alex plugin test` cases.
