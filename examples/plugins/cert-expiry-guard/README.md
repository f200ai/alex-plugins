# cert-expiry-guard

An example Agent Alex plugin, built only with [`@f200/alex-plugin`](../../../sdk/plugin-ts/README.md). It
opens a real TLS handshake (`node:tls`) to each configured endpoint, reads the leaf certificate and returns
one verdict over all of them.

| Tool                | Tier | What it answers                                                                 |
| ------------------- | ---- | ------------------------------------------------------------------------------- |
| `cert_expiry_check` | read | Per endpoint: issuer, names, `not_after`, `days_left`, state. One `ok` verdict. |

- **States:** `expired` (at or past `not_after`), `unreachable` (with the reason: refused, DNS, timeout),
  `expiring` (within `within_days`, 30 by default) and `healthy`. The four counts partition `total`.
- **Verdict:** `ok` is true only when every endpoint is `healthy` and its chain and name verify. Unreachable
  is an unknown and counts as not ok; `untrusted` is counted separately and also makes `ok` false. `not_ok`
  names each endpoint that breaks it.
- **Order:** expired, unreachable, expiring, healthy; then untrusted first, fewest days left, host, port.
- **Subject:** every result has `source` (`live` or `fixture`), `checked_at`, `within_days` and `scope`
  (configured, checked, and whether the `hosts` argument narrowed it).
- **Scope is fixed by the admin.** `hosts` may only narrow `CERT_HOSTS`; any other host is refused by name.
  A host outside `egress` is reported unreachable and never contacted. Certificate text is data.
- **Refusals:** a host the admin did not configure is refused with `invalid_request`; an unset or malformed
  `CERT_HOSTS` leaves the plugin not ready (`not_ready`, naming every bad entry).

The plugin speaks TLS, not HTTP, so it does not use `ctx.http`; it checks every host against the declared
`egress` itself before it connects.

## Configure and run

| Variable                          | What it is                                                                  |
| --------------------------------- | --------------------------------------------------------------------------- |
| `CERT_HOSTS`                      | Config, required. Comma separated `host` or `host:port` (443), at most 100. |
| `ALEX_ISSUER`                     | Base URL of your Alex install; its signing keys are fetched there.          |
| `ALEX_PLUGIN_AUDIENCE`            | `plugin:<connection id>` of this plugin in Alex.                            |
| `PORT`                            | Optional, 8080 by default. MCP at `/mcp`, health at `/healthz`.             |
| `ALEX_PLUGIN_FIXTURES=1`          | Fixture mode: no handshake, data from `src/fixture_data.ts`.                |
| `ALEX_PLUGIN_CALLER=insecure-dev` | Laptop only: no caller token is checked, listens on loopback.               |

Put your hosts into `egress` in `src/plugin.ts` (the example lists the fixture hosts), then:

```sh
npm install
npm run manifest   # regenerates plugin.yaml; commit it
npm start          # node src/main.ts
```

## Fixture mode

`ALEX_PLUGIN_FIXTURES=1` answers from seven realistic endpoints (one expired, two expiring, one
unreachable, one self-signed), with dates relative to the call, so `days_left` and every state are the same
on each run. Every result says `source: fixture`. `CERT_HOSTS` is not read. The cases in `fixtures/` follow
the SDK template's convention and run with:

```sh
ALEX_PLUGIN_FIXTURES=1 alex plugin test --run "node src/main.ts"
```

## Tests

`npm test`: unit tests of the probe and the verdict, an end-to-end suite on the SDK test kit
(`@f200/alex-plugin/testing`) that makes real handshakes to TLS servers on 127.0.0.1 with self-signed
certificates generated in the test (healthy, expiring, expired, untrusted, refused, silent), every
`fixtures/*.json` in fixture mode, and the manifest against the SDK schema.
`npm run check` typechecks and checks the format.

The Docker image is in `Dockerfile`; before building it, depend on the published SDK package instead of the
`file:` path.
