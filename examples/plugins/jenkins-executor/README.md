# jenkins-executor

An example Agent Alex plugin for a team that runs all Terraform through Jenkins and wants to keep it that
way. Alex still reviews the plan, collects the approval (one or two people), writes the audit and the Calls
log. After the approval the plugin runs the change in Jenkins: it starts the plan build, applies exactly the
approved plan, follows the build, answers its input steps with the Alex approval, and returns the result, the
plan digest and summary, and the masked log so Alex can show them on the change.

It is built only with the public plugin SDK, [`@f200/alex-plugin`](../../../sdk/plugin-ts/README.md), and
is about 2500 lines of source. The second half of this file is a walkthrough: how a customer developer builds
the first version of the same plugin with Claude Code, starting from the SDK docs.

## What it does

| Tool                   | Tier   | Approval | What it answers                                                                                           |
| ---------------------- | ------ | -------- | --------------------------------------------------------------------------------------------------------- |
| `jenkins_job_trigger`  | change | required | Queues the job with the given parameters; returns the queue id and the build. Idempotent on the approval. |
| `jenkins_build_status` | read   | no       | Where the build is: `state`, `finished`, `ok`, and the input steps that wait. Polls for `wait_seconds`.   |
| `jenkins_build_log`    | read   | no       | The last lines of the console log, secrets masked (`masked` counts them), with the state of the build.    |
| `jenkins_plan_start`   | change | no       | Queues the plan job. Changes no infrastructure, but queueing a build is a side effect, so not `read`.     |
| `jenkins_apply_start`  | change | required | Queues the apply job only after the plan build succeeded and its plan file has the approved digest.       |
| `jenkins_build_result` | read   | no       | State, `ok`, the change the build ran for (read from the build), artifacts, plan digest and summary.      |
| `jenkins_build_abort`  | change | no       | Stops a running build or cancels a queue item, then says whether it is `aborted` and, if not, why.        |
| `jenkins_input_answer` | change | required | Proceeds or aborts a Pipeline input step; only the approval the build was started for may answer it.      |

Every tool takes `job` (`folder/job`) and an optional `branch`: the branch job of a multibranch project is
`<job>/<branch>`, the branch one segment, `feature/x` written `feature%2Fx` (and `feature%252Fx` in the URL).
Outputs name `job` and `branch` as given.

### The executor contract

| Step           | Tool                   | What the plugin computes                                                                                               |
| -------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Plan           | `jenkins_plan_start`   | Queue item and build; `start_timed_out` and `next_step` when the build does not leave the queue in time.               |
| Read the plan  | `jenkins_build_result` | `plan_digest`: lowercase SHA-256 of the plan file. `plan_summary`: add, change, destroy, replace, no-op, read.         |
| Approve        | (Alex)                 | The approval binds `plan_digest`.                                                                                      |
| Apply          | `jenkins_apply_start`  | Refuses unless the plan build succeeded and its digest equals `plan_digest` ("expected X, found Y").                   |
| Wait for input | `jenkins_build_status` | `pending_inputs` (sorted by id) and `waiting_for_input`.                                                               |
| Answer input   | `jenkins_input_answer` | Refuses without an approval, and for a build started for another approval.                                             |
| Result         | `jenkins_build_result` | `ok` only for `SUCCESS`; `requested_by`, `approval_id`, `change_id`, `pull_request`, `causes` read from the build.     |
| Why it failed  | `jenkins_build_log`    | The log tail with tokens, keys, passwords, bearer/basic credentials and private keys masked.                           |
| Stop           | `jenkins_build_abort`  | `aborted`, or `not_aborted_reason`: `already_finished`, `still_running`, `finished_otherwise`, `cancel_not_confirmed`. |

```text
Alex: jenkins_plan_start ----------> Jenkins: POST <plan job>/buildWithParameters
      jenkins_build_result --------> Jenkins: GET  <plan job>/<n>/api/json, <n>/artifact/tfplan.b64, tfplan.json
      approval of plan_digest
      jenkins_apply_start ---------> Jenkins: GET  <plan job>/<n>/..., then POST <apply job>/buildWithParameters
      jenkins_build_status --------> Jenkins: GET  /queue/item/<id>, <apply job>/<n>, <n>/wfapi/pendingInputActions
      jenkins_input_answer --------> Jenkins: POST <apply job>/<n>/input/<id>/proceedEmpty
      jenkins_build_result / _log -> Jenkins: GET  <apply job>/<n>/api/json, <n>/consoleText
```

Rules the plugin holds, each with a test against the fake Jenkins in `test/`:

- **No approval, no build.** `jenkins_job_trigger`, `jenkins_apply_start` and `jenkins_input_answer` refuse a
  call whose caller token has no `approval_id`. Alex decides who must approve; the plugin only checks that
  somebody did.
- **The applied plan is the approved plan.** `jenkins_apply_start` reads the plan file of the named plan
  build and compares its SHA-256 with `plan_digest` before it queues anything, and passes `ALEX_PLAN_DIGEST`,
  `ALEX_PLAN_JOB` and `ALEX_PLAN_BUILD` so the job checks again (see `Jenkinsfile.example`).
- **One approval, one build.** A retry with the same approval finds the queue item or build (one of the last 50) that carries its `ALEX_APPROVAL_ID` and returns it with `reused: true`; nothing is queued.
- **The build names its change.** Every build gets `ALEX_REQUESTED_BY`, `ALEX_CALL_ID`, and when given
  `ALEX_APPROVAL_ID`, `ALEX_CHANGE_ID`, `ALEX_PULL_REQUEST`, `ALEX_PROJECT_DIR` and `ALEX_WORKSPACE`; a plan
  or apply start also sets `ALEX_STAGE`. Any `ALEX_*` name or `cause` from the caller is refused.
  `jenkins_build_result` reads them back from the build, not from the call. With `pull_request` as
  `host/owner/name#number`, Alex records the build as a run on its Changes runs page.
- **A verdict, not raw material.** `ok` is true only for `SUCCESS`. `UNSTABLE`, `ABORTED`, a cancelled queue
  item and a state the plugin does not recognise (`unknown`) are all not ok, and each is named. A plan digest
  the plugin cannot compute exactly is absent and the reason is named in `plan_unknown`; it is never guessed.
- **Every answer names its subject:** the Jenkins host, the job, the branch, the build and when Jenkins was asked.
- **Credentials stay out.** The manifest has secret names only; no result, error or log line holds the token
  or the CSRF crumb, and the log text returned is masked.

## Set up Jenkins

1. A parameterised job (a Pipeline is fine) that runs the approved plan, for example `infra/terraform-apply`
   with parameters `TF_WORKSPACE` and `PLAN_COMMIT`. Declare the string parameters `ALEX_APPROVAL_ID`,
   `ALEX_CALL_ID`, `ALEX_REQUESTED_BY`, `ALEX_CHANGE_ID`, `ALEX_PULL_REQUEST`, `ALEX_PROJECT_DIR`,
   `ALEX_WORKSPACE`, `ALEX_STAGE`, `ALEX_PLAN_DIGEST`, `ALEX_PLAN_JOB` and `ALEX_PLAN_BUILD`: Jenkins drops parameters a job does not declare, and the plugin's
   idempotency and `jenkins_build_result` read them back from the build. `Jenkinsfile.example` has them all.
2. The plan build archives the plan file `tfplan`, a base64 copy `tfplan.b64` (`base64 tfplan > tfplan.b64`)
   and the plan JSON `tfplan.json` (`terraform show -json tfplan`). Other names: `JENKINS_PLAN_FILE`,
   `JENKINS_PLAN_JSON`.
3. A Jenkins user for Alex with these permissions on those jobs and nothing else; they are the limit of what
   the plugin can do:
   - Overall/Read;
   - Job/Read and Job/Build (trigger, status, log, queue);
   - Job/Cancel (`jenkins_build_abort`);
   - Run/Artifacts read access, which is Job/Read unless an authorization plugin separates it (plan digest);
   - an input step's `submitter` must include this user, or `jenkins_input_answer` gets 403.
4. An API token for that user (user page, Security, Add new token). Jenkins exempts API-token requests from
   the CSRF crumb; the plugin still fetches `/crumbIssuer/api/json` before its first POST and sends the crumb,
   so a Jenkins that demands one works too. A crumb issuer answering 404 means CSRF protection is off.
5. For `pending_inputs`, the Pipeline REST API plugin (`wfapi`). Without it `inputs_known` is false and
   `jenkins_input_answer` refuses.

## Configure and run

| Variable                          | What it is                                                                                                  |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `JENKINS_URL`                     | Config. Base URL of Jenkins, https, with the context path if any; `https://jenkins.example.com` by default. |
| `JENKINS_USER`                    | Config, required. The Jenkins user the plugin acts as.                                                      |
| `JENKINS_API_TOKEN`               | Secret. The API token of that user.                                                                         |
| `JENKINS_PLAN_FILE`               | Config. Artifact name of the plan file, `tfplan` by default. Its base64 copy `<name>.b64` is read first.    |
| `JENKINS_PLAN_JSON`               | Config. Artifact name of the plan JSON, `tfplan.json` by default.                                           |
| `ALEX_ISSUER`                     | Base URL of your Alex install; the plugin fetches its signing keys there.                                   |
| `ALEX_PLUGIN_AUDIENCE`            | `plugin:<connection id>` of this plugin in Alex.                                                            |
| `ALEX_PLUGIN_FIXTURES=1`          | Fixture mode: the built-in demo Jenkins, no build runs, no network, user and token not needed.              |
| `ALEX_PLUGIN_CALLER=insecure-dev` | Laptop only: no caller token is checked, listens on loopback.                                               |
| `PORT`                            | Optional, 8080 by default.                                                                                  |

Jenkins is called through `ctx.http`, which allows https only and only the hosts under `egress`. Refusals
carry a stable reason: no approval (`approval_required`), an `ALEX_*` or `cause` parameter set by the caller, a
malformed job or branch name, a status call without a build, a queue item of another job, a plan build that
did not succeed, a plan digest that differs, an input answered with another build's approval or one that asks
for values (`invalid_request`), a job, build, queue item or input Jenkins does not have (`not_found`), Jenkins
rejecting the credentials or a stale crumb twice, redirecting or answering an error (`upstream_status`), a
Jenkins outside `egress` (`egress_denied`), and a URL with credentials in it or a plugin without
`JENKINS_USER` or `JENKINS_API_TOKEN` (`not_ready`). A build that stays queued is not an error: the answer is
`state: queued`, `start_timed_out: true`, the `queue_reason` Jenkins gives, and `next_step`.

Before you deploy, put the host of your Jenkins into `egress` and the `JENKINS_URL` default in
`src/plugin.ts` (both are `jenkins.example.com` here) and regenerate the manifest.

```bash
npm ci
npm run manifest      # rewrites plugin.yaml from src/plugin.ts
npm test              # no Jenkins needed
npm start             # serves MCP at http://0.0.0.0:8080/mcp, health at /healthz
ALEX_PLUGIN_FIXTURES=1 npm start                                  # demo Jenkins, see below
ALEX_PLUGIN_FIXTURES=1 alex plugin test --run "node src/main.ts"  # replays fixtures/*.json
```

In fixture mode the approvals are still required. The demo Jenkins has the apply job `infra/terraform-apply`
(build 38 waits on input `ApplyGate` for approval `apr-fixture-3`, 39 runs, 40 failed, 41 succeeded and
carries the change mapping) and the plan job `infra/terraform-plan` (11 failed, 12 succeeded with a plan
whose digest is `75d57d45…4c3d`). A build it starts (queue item 501, build 42 onwards) is running at first and
finished with `SUCCESS` on the next look, so a later `jenkins_build_status` shows it.

Requires Node.js 22.18 or newer (it runs the TypeScript sources directly). Inside this repository the SDK
is a `file:` dependency, so build it once first: `(cd ../../../sdk/plugin-ts && npm ci && npm run build)`.
In your own repository depend on the published `@f200/alex-plugin` instead.

Register the plugin in Alex as a plugin connection with `plugin.yaml`, the settings and the token, and allow
the change tools for the groups that may run changes.

To try it on a laptop without Alex, `ALEX_PLUGIN_CALLER=insecure-dev npm start` checks no caller token and
listens on 127.0.0.1 only. A call there carries no approval, so `jenkins_job_trigger` refuses; the reads work.
Never deploy it that way.

## Limits

- Idempotency looks at the queue and the last 50 builds of the job. A retry after 50 newer builds, or of a
  build Jenkins deleted, queues again. Two calls with the same approval at the same instant can both queue:
  Jenkins has no conditional trigger. `jenkins_plan_start` carries no approval and is not idempotent.
- The requester is sent as the `cause` form field, but Jenkins honours `cause` only for a trigger with the
  job's remote build token (`?token=`). An API-token trigger records "Started by user <plugin user>", so the
  requester is read from `ALEX_REQUESTED_BY`, not from `causes`.
- `ctx.http` returns response text, not bytes. The plan digest is therefore computed from the base64 copy
  `<plan file>.b64`. Without it the plugin hashes the plain file only when the text decoded without a
  replacement character and its length matches `Content-Length`; otherwise `plan_unknown` says
  `not_exact_bytes`. A plain file starting with a UTF-8 byte order mark is exact only when Jenkins sends
  `Content-Length`.
- Size caps: plan file 16 MiB (its base64 copy accordingly), plan JSON 32 MiB; over the cap is `too_large`,
  no digest. An artifact manager that redirects to object storage answers `redirected`: the plugin does not
  follow redirects off the Jenkins host.
- `jenkins_input_answer` answers only inputs without parameters (`proceedEmpty`) and needs the Pipeline REST
  API plugin; the input's `submitter` must include the plugin user.
- One call waits at most 50 seconds, because an MCP request times out after 60. While `finished` is false,
  call `jenkins_build_status` again.
- Jenkins forgets a queue item about five minutes after its build starts. The trigger returns the build
  number as soon as it has one; ask by `build_number` after that.
- Queue ids are global to Jenkins. `jenkins_build_status` by `queue_id` refuses an item whose task is a
  different job than the one named, so a wrong id never reports another job's build.
- `jenkins_build_log` returns at most 2000 lines and 256 KiB from the end of the log. `truncated` and
  `total_bytes` say when there is more.
- The end-to-end tests answer `ctx.http` with a fake Jenkins (`test/fake_jenkins.ts`) on the SDK test kit
  (`@f200/alex-plugin/testing`), written from the Jenkins remote access API documentation: queue, builds,
  crumb issuer, artifacts, stop, cancelItem and `wfapi` inputs. `npm test` also replays every
  `fixtures/*.json` in fixture mode and checks the manifest. Run the plugin against your own Jenkins before
  you rely on it.

## Walkthrough: build it with Claude Code

This is how the plugin above was made, and how you make your own. You need Node.js 22.18 or newer, Claude
Code, and the SDK docs. You do not need the Alex sources.

### 1. Start from the SDK

```bash
mkdir jenkins-executor && cd jenkins-executor
npm init -y && npm pkg set type=module
npm install @f200/alex-plugin zod
npm install -D typescript vitest prettier @types/node ajv yaml
claude
```

Give Claude Code the contract first, so that it does not guess it:

> Read node_modules/@f200/alex-plugin/README.md and the type declarations in
> node_modules/@f200/alex-plugin/dist. We are writing an Agent Alex plugin with this SDK and nothing else.
> Summarise what definePlugin, defineTool, tiers, secrets, config, fixtures, ctx.http, ctx.caller,
> ToolRefusal and requireApproval give us. Do not write code yet.

Read the summary. If it invents an API, the next steps inherit the mistake.

### 2. Say what the plugin is for, and what it must never do

> Our Terraform runs only through Jenkins. Alex keeps the plan review, the approval and the audit. Write a
> plugin `jenkins-executor` with three tools: `jenkins_job_trigger` (tier change) queues a parameterised
> job and returns the queue id; `jenkins_build_status` (tier read) answers state, finished and ok for a
> build number or a queue id and can poll for up to 50 seconds; `jenkins_build_log` (tier read) returns the
> last N lines of the console log.
>
> Rules: JENKINS_URL and JENKINS_USER are config, JENKINS_API_TOKEN is a secret read with ctx.secrets,
> never logged and never in an error. The trigger calls requireApproval first and passes the approval id,
> the call id and the requester to the job as parameters the caller cannot override. Every business
> refusal is a ToolRefusal with a reason. `ok` is true only for SUCCESS; a state you do not recognise is
> `unknown` and not ok. Every result names the Jenkins host, the job and the build. Call Jenkins only
> through ctx.http, no Jenkins library. Add fixtures that answer from an in-memory demo Jenkins. Keep the
> Jenkins client in src/jenkins.ts and the tools in src/plugin.ts.

The rules matter more than the tool list. A model writes the happy path unasked; the refusals, the verdict
and the secret handling are what you have to ask for.

### 3. Make it prove itself

> Write test/e2e.test.ts on startTestPlugin from @f200/alex-plugin/testing. Its HTTP mocks play Jenkins:
> buildWithParameters answers 201 and a Location of the queue item, the queue item has `why` or
> `executable`, the build has `building` and `result`, consoleText returns the log, and every route checks
> the basic auth header. Each build follows a script: how many polls it stays queued, how many it runs, its
> result and its log. Cover: trigger then success; trigger then failure then the log; a call without an
> approval; a forged ALEX_APPROVAL_ID parameter; wrong Jenkins credentials, asserting that the token
> appears in no result and no log line. Then test/fixtures.test.ts, which replays fixtures/*.json the way
> `alex plugin test` does.

Run `npx vitest --run` and let Claude Code fix what fails. Then read the tests yourself. They are the
specification you will show to your security team, so a test that asserts nothing is worse than none.

### 4. Generate the manifest and review it

> Add src/main.ts that calls plugin.run(), an npm script `manifest` that writes plugin.yaml, and tests
> that fail when plugin.yaml differs from what the plugin generates or does not validate against the
> manifest v1 JSON Schema the SDK ships (`@f200/alex-plugin/plugin.schema.json`, checked with ajv).

```bash
npm run manifest
git diff plugin.yaml
```

Never edit `plugin.yaml` by hand. It is manifest v1: `name`, `version`, `sdk: "1.0"`, `tools`, `secrets`,
`config`, `egress` and `audit`. The tool schemas are not in it; Alex reads them from `tools/list` and checks them
against the manifest. Check these things in it:

- the tiers: `change` for the trigger, `read` for the other two;
- `default_access`, which is what happens to a call before an admin sets a policy: `ask` for the
  trigger and `allow` for the reads, the defaults of their tiers;
- `secrets` holding names and descriptions, no values, and `config` holding the URL and the user;
- `egress` holding your Jenkins host as a plain host name and nothing else;
- `audit.arguments: hash`, so Alex keeps the SHA-256 of the job parameters, not the parameters.

This file is what an Alex administrator reads before they allow the plugin.

### 5. Try it against your Jenkins

```bash
export JENKINS_URL=https://jenkins.your-company.example JENKINS_USER=alex-bot JENKINS_API_TOKEN=...
ALEX_PLUGIN_CALLER=insecure-dev npm start
```

Connect any MCP client to `http://127.0.0.1:8080/mcp` (the MCP Inspector works) and ask for the status and
log of a past build; the trigger needs an approval, so try it through Alex on a harmless job. Compare what the three tools say with the Jenkins page of the build. Fix the differences with Claude
Code the same way: describe what Jenkins did, what the tool said, and ask for a test first.

### 6. Hand it to Alex

Deploy the server where Alex can reach it, set the variables above, register it as a plugin connection with
`plugin.yaml`, and grant `jenkins_job_trigger` to the groups that may run changes. From then on an approved
change in Alex ends in a Jenkins build, and the build's result and log come back to the change.
