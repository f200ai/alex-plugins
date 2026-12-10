# team-pager

An example Agent Alex plugin that pages an on-call team after an approval and answers whether the page was
acknowledged. Built only with the public plugin SDK, [`@f200/alex-plugin`](../../../sdk/plugin-ts/README.md).

| Tool          | Tier   | Access | What it answers                                                                        |
| ------------- | ------ | ------ | -------------------------------------------------------------------------------------- |
| `page_team`   | change | ask    | Pages a team with a summary and severity; returns `page_id` and who is on call.        |
| `page_status` | read   | allow  | `acknowledged` yes/no, `acknowledged_by`, `acknowledged_at`, `seconds_to_acknowledge`. |
| `team_list`   | read   | allow  | The teams, sorted by id, with who is on call; `count`.                                 |

Rules the plugin holds, each with a test in `test/`:

- **No approval, no page.** `page_team` refuses a caller token without `approval_id`, and a team the pager
  does not have (naming the teams it has).
- **The page names its approval.** `metadata` carries `alex_approval_id`, `alex_call_id`, `alex_requested_by`.
- **Acknowledged means proven.** True only for status `acknowledged` or `resolved` with a valid
  `acknowledged_at` not before `created_at`. Any other status, a missing or bad time, or a page the pager
  does not have is `state: unknown`, `acknowledged: false`, with `unknown_reason`.
- **Every answer names its subject:** `source`, `pager_host`, `asked_at`, the page or team.
- **Credentials stay out.** No result, error or log line holds the token. Summaries and names are data.

## The pager API it expects

```text
GET  /api/teams                -> {teams: [{id, name, on_call}]}
POST /api/teams/<team>/pages   {summary, severity, details?, metadata} -> 201 {id, status, created_at, url}
GET  /api/pages/<id>           -> {id, team, status, created_at, acknowledged_at, acknowledged_by}, 404 when absent
```

Mapping to real pagers (a thin adapter in `src/pager.ts`):

- **Opsgenie:** teams = `GET /v2/teams`, on call = `GET /v2/schedules/{id}/on-calls`; token = `GenieKey`.
- Opsgenie page = `POST /v2/alerts` with `responders: [{type: team}]`, `priority` P1-P4, `details` for the Alex ids.
- Opsgenie status = `GET /v2/alerts/{id}`: `acknowledged`, `report.ackTime` (ms) and `report.acknowledgedBy`.
- **Splunk On-Call:** teams = `GET /api-public/v1/team`; page = REST endpoint `message_type: CRITICAL`, `routing_key` = team.
- Splunk On-Call status = `GET /api-public/v1/incidents`: `currentPhase` ACKED/RESOLVED, `transitions[].at` and `by`.

## Configure and run

| Variable                          | What it is                                                                              |
| --------------------------------- | --------------------------------------------------------------------------------------- |
| `PAGER_URL`                       | Config. Base URL of the pager API, https; `https://pager.example.com` by default.       |
| `PAGER_API_TOKEN`                 | Secret. Token that may list teams, send pages and read them.                            |
| `ALEX_ISSUER`                     | Base URL of your Alex install; the plugin fetches its signing keys.                     |
| `ALEX_PLUGIN_AUDIENCE`            | `plugin:<connection id>` of this plugin in Alex.                                        |
| `ALEX_PLUGIN_FIXTURES=1`          | Fixture mode: the built-in demo pager, nobody is paged, no network, secrets not needed. |
| `ALEX_PLUGIN_CALLER=insecure-dev` | Laptop only: no caller token is checked, listens on loopback.                           |
| `PORT`                            | Optional, 8080 by default.                                                              |

The pager is called through `ctx.http`, which allows https only and only the hosts under `egress`. Refusals
carry a stable reason: no approval (`approval_required`), a team the pager does not have (`not_found`), a pager
that rejects the token or answers an error or an unreadable body (`upstream_status`), a pager outside `egress`
(`egress_denied`), and a URL with credentials in it or a plugin without `PAGER_API_TOKEN` (`not_ready`). A page
the pager does not have is an answer, not a refusal: `found: false`, `state: unknown`.

Put your pager host into `egress` and the `PAGER_URL` default in `src/plugin.ts`, then `npm run manifest`.

```sh
npm install && npm run manifest && npm test && npm run check
npm start                                        # node src/main.ts, serves /mcp and /healthz on $PORT
ALEX_PLUGIN_FIXTURES=1 npm start                 # demo: 4 teams, pages PG-1001..1003, results marked source: fixture
ALEX_PLUGIN_FIXTURES=1 alex plugin test --run "node src/main.ts"   # replays fixtures/*.json
```

In fixture mode `page_team` still needs the approval and keeps the page in memory (from `PG-2001`), so a
later `page_status` shows it.

`npm test` runs an end-to-end suite on the SDK test kit (`@f200/alex-plugin/testing`, with HTTP mocks of the
pager), every `fixtures/*.json` in fixture mode, and the manifest checks.
