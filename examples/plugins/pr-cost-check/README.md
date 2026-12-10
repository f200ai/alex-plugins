# pr-cost-check

An example Agent Alex plugin, built with the TypeScript SDK (`sdk/plugin-ts`). One read tool prices the
infrastructure plan of a pull request against a rate card and answers pass, fail or unknown against a
monthly threshold. It never changes anything.

| Tool                | Tier   | Default access |
| ------------------- | ------ | -------------- |
| `pull_request_cost` | `read` | `allow`        |

`pull_request_cost` takes `repo` (`owner/name`), `pull_request`, and exactly one of:

- `plan`: an inline summary, `{resources: [{address, type, action: add|change|destroy, size, previous_size?}]}`;
- `plan_ref`: a reference the cost service resolves (`GET /v1/plans/<ref>`, bearer token). The plan it returns
  must name the same repo and pull request, or the call is refused with `invalid_request`.

Optional: `threshold_monthly` (default 200 USD/month, or `PR_COST_THRESHOLD_MONTHLY`) and `top` (default 5).

## What the result says

Every result names its subject (`repo`, `pull_request`, `plan_ref`, `cost_service_host`, `checked_at`, the
rate card version) and `source: live` or `source: fixture`. The verdict is computed in code:

- `pass`: every resource is priced and the monthly delta is at most the threshold;
- `fail`: the delta is over the threshold and no unpriced resource could lower it;
- `unknown` (and `ok: false`): some resources have no price. They are listed in `unpriced`, sorted by
  address, each with the reason (no rate for the type, a missing attribute, a change without the size before).

`top_resources` are sorted by absolute delta, then address. An empty plan passes and says it listed nothing.

## Rate card

`src/rate_card.default.json` is a realistic AWS us-east-1 on-demand card (EC2, EKS, RDS, EBS, ElastiCache,
NAT, load balancers, EIP; IAM and security groups cost nothing). S3 is left out on purpose, so a bucket
shows how an unpriced resource turns the verdict to unknown. Point `PR_COST_RATE_CARD_FILE` at your own
card; the card is read on the first call, and an invalid one refuses every call with `not_ready` naming the
field that is wrong.

## Configuration

| Name                        | Kind    | Meaning                                                                      |
| --------------------------- | ------- | ---------------------------------------------------------------------------- |
| `COST_SERVICE_TOKEN`        | secret  | bearer token of the cost service; never in results or logs                   |
| `COST_SERVICE_URL`          | setting | base URL of the cost service, https; default `https://cost.example.com`      |
| `PR_COST_THRESHOLD_MONTHLY` | setting | threshold when a call gives none, non-negative; unset: 200                   |
| `PR_COST_RATE_CARD_FILE`    | setting | rate card JSON inside the container; unset: the shipped card                 |
| `ALEX_PLUGIN_FIXTURES`      | SDK     | `1` serves three plans from memory; no request leaves, no token needed       |
| `ALEX_PLUGIN_CALLER`        | SDK     | `insecure-dev` accepts calls without a caller token; a laptop, loopback only |

Egress: `cost.example.com` only, through `ctx.http` (https only). Replace it with your cost service host,
together with the default of `COST_SERVICE_URL`, and regenerate `plugin.yaml`.

## Refusals

Every refusal carries a reason Alex can act on: `invalid_request` (both or neither of `plan` and `plan_ref`,
or a plan of another pull request), `not_found` (the cost service has no such plan), `upstream_status` (the
service answered 401/403, which names `COST_SERVICE_TOKEN` but never its value, another non-2xx status, or
a plan in an unexpected shape, named by field path only), `egress_denied` (a host outside egress or plain
http) and `not_ready` (the token unset, a URL with credentials, a negative threshold, an invalid rate card).

## Run

```sh
npm install && npm test                                       # rate card, fixture, manifest and end-to-end tests
ALEX_PLUGIN_FIXTURES=1 ALEX_PLUGIN_CALLER=insecure-dev npm start   # MCP on :8080/mcp, /healthz; PORT overrides
npm run manifest                                              # regenerate plugin.yaml
```

The tests use the SDK's test kit (`@f200/alex-plugin/testing`): it signs a caller token per call and answers
`ctx.http` with a mock of the cost service, so no network is used.

In fixture mode `plan_ref` resolves `example-org/infra-live#412` (pass), `#418` (fail) and `#421` (unknown).
