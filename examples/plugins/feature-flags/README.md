# feature-flags

An example Agent Alex plugin over a generic feature flag REST API, built only with the public plugin SDK
[`@f200/alex-plugin`](../../../sdk/plugin-ts/README.md). Same layout and house rules as
[`jenkins-executor`](../jenkins-executor/README.md).

| Tool           | Tier   | Access | What it answers                                                                                                                                       |
| -------------- | ------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `flag_list`    | read   | allow  | Flags of one project and environment, state `on`/`off`/`unknown`, counts per state.                                                                   |
| `flag_history` | read   | allow  | Changes in a window, newest first, with who and when. `around` + `window_minutes`: only the flips near that moment, with a count and minutes from it. |
| `flag_switch`  | change | ask    | Turns one flag on or off. Refused without an approval, refused as a no-op.                                                                            |

Rules, each with a test in `test/`: no approval id on the caller token, no switch (refusal
`approval_required`); a switch to the current state is refused as `invalid_request` and nothing is sent; an
unknown flag or project is `not_found`; an error of the flag service is `upstream_status` with its HTTP status; the change carries `approval_id`, `call_id` and `requested_by`; a state
that is not a boolean is `unknown`, counted and named in `unknown_flags`; every result names `source`,
`upstream_host`, project, environment and `checked_at`; an empty result says where it looked; the token never
appears in a result, error or log; names and comments from the flag service are data.

## Upstream API

`GET /api/v1/projects/{p}/environments/{e}/flags`, `GET .../changes?from&to[&flag]`,
`PUT .../flags/{key}/state` with `{ enabled, approval_id, call_id, requested_by, reason }`. Map it onto yours:

- **LaunchDarkly**: project/environment are the same; list is `GET /api/v2/flags/{project}?env={env}`, the switch is a semantic patch `turnFlagOn`/`turnFlagOff` with `comment`, history is `GET /api/v2/auditlog`.
- **Unleash**: project is the project, environment the environment; list `GET /api/admin/projects/{p}/features`, switch `POST .../features/{key}/environments/{e}/on|off`, history `GET /api/admin/events`.
- **Flagsmith**: project is the project, environment is an environment key; list `GET /api/v1/environments/{key}/featurestates/`, switch `PATCH` of a feature state's `enabled`, history from the audit log.
- Put the approval and call ids into the change comment or tags when the service has no metadata field.
- Write a thin adapter in `src/flags.ts` (`createHttpFlagService`); the tools in `src/plugin.ts` stay as they are.

## Configure and run

| Name                              | Kind   | What it is                                                               |
| --------------------------------- | ------ | ------------------------------------------------------------------------ |
| `FLAGS_API_URL`                   | config | Base URL of the flag API, https; `https://flags.example.com` by default. |
| `FLAGS_API_TOKEN`                 | secret | Token of a service account that may read and switch flags.               |
| `ALEX_ISSUER`                     | env    | Base URL of your Alex install.                                           |
| `ALEX_PLUGIN_AUDIENCE`            | env    | `plugin:<connection id>` of this plugin in Alex.                         |
| `ALEX_PLUGIN_FIXTURES=1`          | env    | Fixed demo data in memory; no flag service, no token needed.             |
| `ALEX_PLUGIN_CALLER=insecure-dev` | env    | Laptop only: no caller token is checked, listens on loopback.            |
| `PORT`                            | env    | Optional, 8080 by default.                                               |

All requests go through `ctx.http`, which refuses plain http and any host not under `egress`
(`flags.example.com`). Before you deploy, replace `FLAGS_HOST` in `src/plugin.ts` with your host and run
`npm run manifest`.

```bash
(cd ../../../sdk/plugin-ts && npm ci && npm run build)   # once: the SDK is a file: dependency here
npm ci && npm run manifest && npm test
ALEX_PLUGIN_FIXTURES=1 npm start                         # MCP at :8080/mcp, /healthz
ALEX_PLUGIN_FIXTURES=1 alex plugin test --run "node src/main.ts"
```

## Fixture mode

`ALEX_PLUGIN_FIXTURES=1 npm start` serves project `checkout` with environments `production` and `staging`, seven
flags and a change log with two flips at 14:02 and 14:09 on 2026-11-30 (try `around: 2026-11-30T14:05:00Z`).
Every result says `source: fixture`. Caller tokens are still checked and `flag_switch` still needs an
approval; a switch changes the in-memory data, so a later `flag_list` and `flag_history` show it, with the
approval and call ids. `fixtures/*.json` are the `alex plugin test` cases; `test/fixtures.test.ts` runs them.
