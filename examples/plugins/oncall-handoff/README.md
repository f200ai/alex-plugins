# oncall-handoff

An example Agent Alex plugin, built with the TypeScript SDK (`sdk/plugin-ts`). It answers who is on call
for a team now and next, and posts an approved handoff note to a chat channel or a wiki page.

| Tool           | Tier     | Default access | What it does                                             |
| -------------- | -------- | -------------- | -------------------------------------------------------- |
| `oncall_next`  | `read`   | `allow`        | current and next shift, gaps in the window, last handoff |
| `handoff_post` | `change` | `ask`          | posts the note; refused without an approval on the call  |

## What the results say

`oncall_next` (`team`, `role` = primary, `at` = now, `lookahead_hours` = 168) names the on-call host, the
handoff host, the instant asked about, the window and `asked_at`. It computes in code: `current` and `next`
shift (start, end, hours), `coverage_at` (covered, gap, none), every uncovered gap in the window with its
minutes, shifts it cannot read (named by index, never dropped), and `ok`, false while any minute is uncovered
or any shift is unreadable. An empty window says which team, role, host and time span it looked in. Shifts
are sorted by start, end, then name. If the handoff endpoint is down, the on-call answer still comes back and
`last_handoff_state` is `unknown` with the reason. Names come from the schedule and are data.

`handoff_post` (`team`, `destination` {`kind`: channel or page, `id`}, `text`) refuses with
`approval_required`, before any request, unless the caller token carries an `approval_id`. The post ends with
a footer naming the requester, the approval and the call, and sends the same three as `metadata`.

Refusals carry a reason: a team the on-call API does not know is `not_found`, a rejected token or an error
answer is `upstream_status` (naming the secret, never its value or the body), a host outside `egress` or plain
http is `egress_denied`, and a plugin without its tokens is `not_ready`.

## Upstreams

- On-call: `GET /v1/teams/{team}/shifts?from&to` returning `{shifts: [{user {name, email}, role, start, end}]}`.
- Handoff: `GET /v1/posts?team&limit` returning `{posts: [...]}` and `POST /v1/posts` with
  `{team, destination, text, metadata}` returning `{id, team, destination, posted_at, url?, ...metadata}`.

Mapping to real products (a thin adapter in front of each, or rewrite `src/upstream.ts`):

1. PagerDuty: `GET /oncalls?schedule_ids[]&since&until`, one entry per escalation level as the role.
2. Opsgenie: `GET /v2/schedules/{team}/timeline?interval`, rotations' `periods` as shifts.
3. Slack: `chat.postMessage` to the channel; keep the metadata in `metadata.event_payload`.
4. Confluence: `POST /wiki/api/v2/pages` (or a footer comment) under the on-call space; metadata as page properties.
5. The token of each is a secret below; the egress hosts become `api.pagerduty.com`, `slack.com` and the like.

## Configuration

| Name                              | Kind   | Meaning                                                         |
| --------------------------------- | ------ | --------------------------------------------------------------- |
| `ONCALL_API_URL`                  | config | on-call API base URL, https; `https://oncall.example.com`       |
| `ONCALL_API_TOKEN`                | secret | on-call API bearer token, read scope                            |
| `HANDOFF_API_URL`                 | config | handoff endpoint base URL, https; `https://handoff.example.com` |
| `HANDOFF_API_TOKEN`               | secret | handoff endpoint bearer token, read and post scope              |
| `ALEX_ISSUER`                     | env    | base URL of your Alex install; its signing keys are fetched     |
| `ALEX_PLUGIN_AUDIENCE`            | env    | `plugin:<connection id>` of this plugin in Alex                 |
| `ALEX_PLUGIN_FIXTURES=1`          | env    | deterministic rotation, handoffs in memory, no tokens needed    |
| `ALEX_PLUGIN_CALLER=insecure-dev` | env    | laptop only: no caller token is checked, listens on loopback    |

Requests go through `ctx.http`: https only, and only the hosts under `egress` (`handoff.example.com`,
`oncall.example.com`; replace them, and the URL defaults, in `src/plugin.ts`, then `npm run manifest`). Tokens
never appear in results, errors or logs.

## Run

```sh
npm install && npm test                     # unit, fixture, manifest and end-to-end tests (SDK test kit)
ALEX_PLUGIN_FIXTURES=1 npm start            # MCP on :8080/mcp, /healthz; PORT overrides
ALEX_PLUGIN_FIXTURES=1 alex plugin test --run "node src/main.ts"
```

Fixture teams: `payments` (weekly primary and secondary) and `checkout` (12-hour shifts, Saturday night left
uncovered). A fixture `handoff_post` still needs the approval, and a later `oncall_next` shows it.
