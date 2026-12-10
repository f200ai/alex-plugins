# Plugin SDK conformance

One suite for every plugin SDK. The files here are data: cases and the result each SDK must give. Each
SDK runs them in its own test runner, with the official MCP client of its language:

| SDK                               | Harness                                   | Run                                |
| --------------------------------- | ----------------------------------------- | ---------------------------------- |
| `@f200/alex-plugin` (`plugin-ts`) | `sdk/plugin-ts/test/conformance.test.ts`  | `npm test` in `sdk/plugin-ts`      |
| `alex-plugin` (`plugin-py`)       | `sdk/plugin-py/tests/test_conformance.py` | `uv run pytest` in `sdk/plugin-py` |

They run in CI in the `release-checks` job of `.github/workflows/ci.yml` (push to `release/**`), and
on the SDK release tags (`plugin-sdk.yml`, `plugin-sdk-python.yml`).

| File            | What it fixes                                                                                 |
| --------------- | --------------------------------------------------------------------------------------------- |
| `tiers.json`    | Tier to MCP annotations and default access; tiers that are refused.                           |
| `manifest.json` | Manifest constants, the manifest generated from a definition, the fields the validator names. |
| `caller.json`   | Caller token verification: accepted callers and the reason of each rejection.                 |
| `served.json`   | A plugin served over HTTP: health, tool listing, manifest resource, calls, logs.              |

Each file starts with a `description` that says how a harness reads it.

## Rules

- A behaviour both SDKs must share gets a case here, not a test in one SDK.
- A case is changed here, never worked around in one harness. A harness has no skips.
- A harness adds no expectations of its own to these cases. Language-specific behaviour is tested in
  that SDK's other tests.
- A new SDK is conformant when its harness runs every case of every file.
