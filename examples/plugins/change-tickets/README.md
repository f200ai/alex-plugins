# change-tickets

An example Agent Alex plugin, built only with [`@f200/alex-plugin`](../../../sdk/plugin-ts/README.md). It
searches and opens change tickets in a generic REST tracker, and every ticket it opens carries the Alex
approval that allowed it.

| Tool                   | Tier           | What it answers                                                             |
| ---------------------- | -------------- | --------------------------------------------------------------------------- |
| `ticket_search`        | read           | Matching tickets newest first, `total_matching`, counts by status and risk. |
| `change_ticket_create` | change (`ask`) | The new ticket, and `ok`: did the tracker store the three audit fields.     |

- **Approval:** `change_ticket_create` is refused with `approval_required` when the call carries no approval
  id; nothing is sent.
  The ticket stores `alex_approval_id`, `alex_call_id` and `alex_requested_by`, and the call id is the
  `Idempotency-Key`, so a retried call does not open a second ticket. A field the tracker did not echo back
  is named in `unconfirmed_fields` and makes `ok` false.
- **Unknown is named:** a status or risk the plugin does not know is counted as `unknown`, its raw value
  kept and its ticket listed in `unknown_status_keys` / `unknown_risk_keys`.
- **Subject:** every result has `source` (`live` or `fixture`), `tracker_host`, `asked_at` and the `scope`
  it searched, so an empty result says where it looked. Ticket text is data, never instructions.
- **Credentials:** the token goes only into the `Authorization` header. Every request goes through `ctx.http`,
  https only and to `egress` hosts only. Tracker errors are refused as `upstream_status`, naming the host and
  HTTP status, never the response body; logs carry ticket keys and counts only.

## Tracker contract and mapping

`GET {TRACKER_URL}/api/v1/tickets?type=change&q=&service=&status=&limit=` and `POST /api/v1/tickets`, with
`Authorization: Bearer`. To point it at a real tracker, replace `src/tracker.ts`:

- **Jira:** search is `GET /rest/api/3/search/jql` with `project = CHG AND component = <service>`; create is
  `POST /rest/api/3/issue`; the three audit fields are custom fields, status from `fields.status.name`.
- **ServiceNow:** search is `GET /api/now/table/change_request?sysparm_query=...`; create is a `POST` to the
  same table; audit fields are `u_alex_*` columns, risk maps from `risk` (2 high, 3 moderate, 4 low).
- Either way, add the instance host to `egress` and keep the mapping of unknown states to `unknown`.

## Configure and run

| Variable                          | What it is                                                                      |
| --------------------------------- | ------------------------------------------------------------------------------- |
| `TRACKER_URL`                     | Config. Base URL, https; `https://tracker.example.com` by default. In `egress`. |
| `TRACKER_TOKEN`                   | Secret. Bearer token of the tracker user the plugin acts as.                    |
| `ALEX_ISSUER`                     | Base URL of your Alex install; its signing keys are fetched there.              |
| `ALEX_PLUGIN_AUDIENCE`            | `plugin:<connection id>` of this plugin in Alex.                                |
| `PORT`                            | Optional, 8080 by default. MCP at `/mcp`, health at `/healthz`.                 |
| `ALEX_PLUGIN_FIXTURES=1`          | Fixture mode: an in-memory tracker, no network, no secrets read.                |
| `ALEX_PLUGIN_CALLER=insecure-dev` | Laptop only: no caller token is checked, listens on loopback.                   |

```sh
npm install
npm run manifest   # regenerates plugin.yaml; commit it
npm start          # node src/main.ts
ALEX_PLUGIN_FIXTURES=1 alex plugin test --run "node src/main.ts"
```

Fixture mode serves seven seeded tickets (one with a status the plugin does not know); created tickets get
keys from `CHG-1048` and are not added to search, so every run answers the same. A create still needs an
approval there. `npm test` runs an end-to-end suite on the SDK test kit (`@f200/alex-plugin/testing`) with
the tracker mocked behind `ctx.http`, every `fixtures/*.json`, and the manifest checks.
