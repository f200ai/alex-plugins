# upgrade-rules

An example Agent Alex plugin that answers one question in code: are these manifests and Helm charts ready
for Kubernetes version X? Built only with the public plugin SDK [`@f200/alex-plugin`](../../../sdk/plugin-ts/README.md),
in the layout of [`jenkins-executor`](../jenkins-executor/README.md). Read-only, no secrets.

| Tool                      | Tier | Access | What it answers                                                      |
| ------------------------- | ---- | ------ | -------------------------------------------------------------------- |
| `upgrade_readiness_rules` | read | allow  | One verdict per object and chart, counts, `ok`, the not-ok subjects. |

Input: `target_version` (`1.29`, `v1.29.3`, `1.30.4-eks-…`) and either inline `manifests`
(`{apiVersion, kind, name, namespace}`) and `charts` (`{chart, version, release, namespace}`), or a
`manifests_index_url` serving `{cluster, generated_at, manifests: [...], charts: [...]}`.

Rules, each with a test in `test/`:

- **API check** (`src/rules.ts`): `fail` when the target removed the API version (the result names the
  replacement and the release), or does not serve it yet (`autoscaling/v2` before 1.23); `pass` when served,
  with a deprecation note when it goes away later; `unknown` for a built-in group version the table does not
  know, and for every API when the target is outside the table (1.16 to 1.32). Unknown is never pass.
- **Custom resources** (any group the API server does not serve itself, `cert-manager.io/v1`) take the verdict
  of the checked chart that serves them per the matrix, otherwise `unknown`.
- **Chart check** (`src/matrix.ts`, data in `src/matrix.json`): `pass` or `fail` by the chart version's
  `min_k8s`..`max_k8s`; a failing chart gets `suggested_version`, the lowest matrix version that supports the
  target. A chart or version the matrix lacks is `unknown`.
- `ok` is true only when there is at least one check and all pass. Checks are sorted fail, unknown, pass, then
  API before chart, then subject. Nothing to check: `ok: false` and `scope` says where it looked.
- The index is fetched through `ctx.http`: the host must be in `egress`, the URL https and free of
  credentials; results and errors name the host only, never the path or query (a signed URL is a
  credential). Index entries are data; unreadable ones are counted in `skipped_index_entries`.
- **Refusals** carry a stable reason: `invalid_request` (a target that is not a version, inline input together
  with an index, credentials in the URL), `egress_denied` (another host, or http), `upstream_status` (the index
  answered an error or is not an index), `response_too_large` (more than 5000 entries or 5 MiB).

The removed-API table follows the Kubernetes deprecation guide: 1.16 (apps/extensions workloads), 1.22 (v1beta1
webhooks, CRD, Ingress, RBAC, storage, ...), 1.25 (CronJob, PDB, PSP, EndpointSlice, Event, RuntimeClass
v1beta1, HPA v2beta1), 1.26 (flowcontrol v1beta1, HPA v2beta2), 1.27 (CSIStorageCapacity v1beta1), 1.29
(flowcontrol v1beta2), 1.32 (flowcontrol v1beta3). Extend `COVERAGE` only together with the table.

`src/matrix.json` is an example built from the vendors' support tables (argo-cd, cert-manager,
cluster-autoscaler, ingress-nginx, metrics-server) as of 2026-11-30: replace it with your own, or pass
`matrix` to `upgradeRules()`.

## Configure and run

| Variable                          | What it is                                                    |
| --------------------------------- | ------------------------------------------------------------- |
| `ALEX_ISSUER`                     | Base URL of your Alex install.                                |
| `ALEX_PLUGIN_AUDIENCE`            | `plugin:<connection id>` of this plugin in Alex.              |
| `ALEX_PLUGIN_FIXTURES=1`          | Fixture mode: a fixed index of cluster `prod-eu-1`; no fetch. |
| `ALEX_PLUGIN_CALLER=insecure-dev` | Laptop only: no caller token is checked, listens on loopback. |
| `PORT`                            | Optional, 8080 by default.                                    |

```bash
(cd ../../../sdk/plugin-ts && npm ci && npm run build)   # once: the SDK is a file: dependency here
npm ci && npm run manifest && npm test
npm start                                                # MCP at http://0.0.0.0:8080/mcp, /healthz
```

Replace `manifests.example.com` in `EGRESS` (`src/plugin.ts`) with your index host, then `npm run manifest`.

**Fixture mode**: `ALEX_PLUGIN_FIXTURES=1 npm start`; any `manifests_index_url` on the egress host returns the
fixed index (10 objects, 5 charts). For 1.29 it gives 9 pass, 5 fail, 1 unknown. Every result says
`source: fixture`; the caller token is still checked. `fixtures/*.json` are the `alex plugin test` cases.
`npm test` runs them in fixture mode, an end-to-end suite on the SDK test kit (`@f200/alex-plugin/testing`,
with HTTP mocks of the index host), the rule tables and the manifest checks.
