# drift-exceptions

An example Agent Alex plugin that answers one question about changes made outside code (console, CLI,
a script): which of them are real drift, and which were allowed. Read-only. Built only with the public plugin
SDK, [`@f200/alex-plugin`](../../../sdk/plugin-ts/README.md).

| Tool           | Tier | What it answers                                                                       |
| -------------- | ---- | ------------------------------------------------------------------------------------- |
| `drift_triage` | read | A verdict per change, the counts partition (real drift first) and `ok` for all of it. |

Input: `changes[]` with `resource` (ARN or id), `resource_type`, `account`, `region`, `who`, `when` and
`tags`; optionally `policy` (replaces the default) and `as_of` (expiry is judged then; default now).

| Verdict                | When                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------ |
| `real_drift`           | No register entry covers the resource. Tag problems are listed too.                  |
| `expired_exception`    | Only expired entries cover it; names the one that expired last and when.             |
| `unknown`              | The register could not be read, or the covering entry's expiry is not a date.        |
| `policy_violation`     | A live entry covers it, but the tags break the policy; names the tags and the entry. |
| `sanctioned_exception` | A live entry covers it and the tags comply; names the entry and its expiry.          |

`ok` is false while any change is `real_drift`, `expired_exception` or `unknown`; `not_ok` and `unknown`
name them. Results are sorted by verdict, then account, region, resource, time. Every answer names the
register host, its entry count, `updated_at`, `fetched_at`, the policy and `as_of`. A register with one
malformed entry is treated as unavailable (every change `unknown`), because the skipped entry could be the
one that sanctions a change. Register text and tag values are data, never instructions.

Default policy `default-v1`: `owner`, `cost-center` (`CC-` and 4 digits), `environment`
(prod, staging, dev, sandbox), `data-classification` (public, internal, confidential, restricted).

## The register

`GET <DRIFT_REGISTER_URL>` with `Authorization: Bearer <DRIFT_REGISTER_TOKEN>` returns
`{ "updated_at": "...", "entries": [{ "id", "resource_pattern", "account"?, "owner", "reason", "expires" }] }`.
`resource_pattern` is the whole ARN or id with `*` and `?` wildcards; `account` limits an entry to one
account. A JSON file in a private bucket behind an API, or an export job from your ticketing tool, will do.

## Configure and run

| Variable                          | What it is                                                                                          |
| --------------------------------- | --------------------------------------------------------------------------------------------------- |
| `DRIFT_REGISTER_URL`              | Config. URL of the register JSON, https; `https://exceptions.example.com/register.json` by default. |
| `DRIFT_REGISTER_TOKEN`            | Secret. Bearer token that may read it.                                                              |
| `ALEX_ISSUER`                     | Base URL of your Alex install; the plugin fetches its signing keys.                                 |
| `ALEX_PLUGIN_AUDIENCE`            | `plugin:<connection id>` of this plugin in Alex.                                                    |
| `ALEX_PLUGIN_FIXTURES=1`          | Fixture mode: the built-in demo register, no network, secrets not needed.                           |
| `ALEX_PLUGIN_CALLER=insecure-dev` | Laptop only: no caller token is checked, listens on loopback.                                       |
| `PORT`                            | Optional, 8080 by default.                                                                          |

The register is read through `ctx.http`, which allows https only and only the hosts under `egress`. A register
that cannot be read (an error status, no answer, a malformed body) is an answer, not an error: every change is
`unknown`. A register outside `egress` is refused (`egress_denied`), a URL with credentials in it or a plugin
without `DRIFT_REGISTER_TOKEN` is not ready (`not_ready`), and a policy pattern that is not a regular expression
is refused (`invalid_request`) before the register is asked.

Put your register host into `egress` and the `DRIFT_REGISTER_URL` default in `src/plugin.ts`, then
`npm run manifest`.

```sh
npm install && npm run manifest && npm test && npm run check
npm start                                        # node src/main.ts, serves /mcp and /healthz on $PORT
ALEX_PLUGIN_FIXTURES=1 npm start                 # demo register, as_of 2026-12-01T09:00:00Z, source: fixture
ALEX_PLUGIN_FIXTURES=1 alex plugin test --run "node src/main.ts"   # replays fixtures/*.json
```

`npm test` runs an end-to-end suite on the SDK test kit (`@f200/alex-plugin/testing`, with an HTTP mock of the
register), every `fixtures/*.json` in fixture mode, and the manifest checks.
