# jenkins-executor

An example Agent Alex plugin for a team that runs all Terraform through Jenkins and wants to keep it that
way. Alex still reviews the plan, collects the approval (one or two people), writes the audit and the Calls
log. The plugin does one thing after the approval: it triggers the parameterised Jenkins job, follows the
build, and returns the result and the log so Alex can show them on the change.

It is built only with the public plugin SDK, [`@f200/alex-plugin`](../../../sdk/plugin-ts/README.md), and
is about 600 lines. The second half of this file is a walkthrough: how a customer developer builds the same
plugin with Claude Code, starting from the SDK docs.

## What it does

| Tool                   | Tier   | What it answers                                                                  |
| ---------------------- | ------ | -------------------------------------------------------------------------------- |
| `jenkins_job_trigger`  | change | Queues the job with the given parameters; returns the queue id and the build.    |
| `jenkins_build_status` | read   | Where the build is: `state`, `finished`, `ok`. Polls Jenkins for `wait_seconds`. |
| `jenkins_build_log`    | read   | The last lines of the console log, with the state of the build.                  |

```text
Alex: plan review -> approval -> jenkins_job_trigger ----> Jenkins: POST /job/<job>/buildWithParameters
                                 jenkins_build_status ---> Jenkins: GET  /queue/item/<id>, /job/<job>/<n>
      result on the change <---- state, finished, ok
      log on a failure <-------- jenkins_build_log ------> Jenkins: GET  /job/<job>/<n>/consoleText
```

Rules the plugin holds, each with a test in `test/e2e.test.ts`:

- **No approval, no build.** `jenkins_job_trigger` refuses a call whose caller token has no `approval_id`.
  Alex decides who must approve; the plugin only checks that somebody did.
- **The build names its approval.** Every build gets `ALEX_APPROVAL_ID`, `ALEX_CALL_ID` and
  `ALEX_REQUESTED_BY` as job parameters. A caller cannot set them.
- **A verdict, not raw material.** `ok` is true only for `SUCCESS`. `UNSTABLE`, `ABORTED`, a cancelled queue
  item and a state the plugin does not recognise (`unknown`) are all not ok, and each is named.
- **Every answer names its subject:** the Jenkins host, the job, the build and when Jenkins was asked.
- **Credentials stay out.** The manifest has secret names only; no result, error or log line holds the token.

## Set up Jenkins

1. A parameterised job (a Pipeline is fine) that runs the approved plan, for example `infra/terraform-apply`
   with parameters `TF_WORKSPACE` and `PLAN_COMMIT`. Add the string parameters `ALEX_APPROVAL_ID`,
   `ALEX_CALL_ID` and `ALEX_REQUESTED_BY` if you want them on the build page; Jenkins drops parameters a job
   does not declare.
2. A Jenkins user for Alex with Job/Build and Job/Read on those jobs and nothing else. The user's permissions
   are the limit of what the plugin can start.
3. An API token for that user (user page, Security, Add new token). With an API token Jenkins needs no CSRF
   crumb.

## Configure and run

| Variable                          | What it is                                                                                                  |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `JENKINS_URL`                     | Config. Base URL of Jenkins, https, with the context path if any; `https://jenkins.example.com` by default. |
| `JENKINS_USER`                    | Config, required. The Jenkins user the plugin acts as.                                                      |
| `JENKINS_API_TOKEN`               | Secret. The API token of that user.                                                                         |
| `ALEX_ISSUER`                     | Base URL of your Alex install; the plugin fetches its signing keys there.                                   |
| `ALEX_PLUGIN_AUDIENCE`            | `plugin:<connection id>` of this plugin in Alex.                                                            |
| `ALEX_PLUGIN_FIXTURES=1`          | Fixture mode: the built-in demo Jenkins, no build runs, no network, user and token not needed.              |
| `ALEX_PLUGIN_CALLER=insecure-dev` | Laptop only: no caller token is checked, listens on loopback.                                               |
| `PORT`                            | Optional, 8080 by default.                                                                                  |

Jenkins is called through `ctx.http`, which allows https only and only the hosts under `egress`. Refusals
carry a stable reason: no approval (`approval_required`), an audit parameter set by the caller, a malformed job
name, a status call without a build, or a queue item of another job (`invalid_request`), a job, build or queue
item Jenkins does not have (`not_found`), Jenkins rejecting the credentials, redirecting or answering an error
(`upstream_status`), a Jenkins outside `egress` (`egress_denied`), and a URL with credentials in it or a plugin
without `JENKINS_USER` or `JENKINS_API_TOKEN` (`not_ready`).

Before you deploy, put the host of your Jenkins into `egress` and the `JENKINS_URL` default in
`src/plugin.ts` (both are `jenkins.example.com` here) and regenerate the manifest.

```bash
npm ci
npm run manifest      # rewrites plugin.yaml from src/plugin.ts
npm test              # no Jenkins needed
npm start             # serves MCP at http://0.0.0.0:8080/mcp, health at /healthz
ALEX_PLUGIN_FIXTURES=1 npm start                                  # demo: job infra/terraform-apply, builds 40 and 41
ALEX_PLUGIN_FIXTURES=1 alex plugin test --run "node src/main.ts"  # replays fixtures/*.json
```

In fixture mode `jenkins_job_trigger` still needs the approval. The demo build it starts (queue item 501,
build 42) is running at first and finished with `SUCCESS` on the next look, so a later `jenkins_build_status`
shows it.

Requires Node.js 22.18 or newer (it runs the TypeScript sources directly). Inside this repository the SDK
is a `file:` dependency, so build it once first: `(cd ../../../sdk/plugin-ts && npm ci && npm run build)`.
In your own repository depend on the published `@f200/alex-plugin` instead.

Register the plugin in Alex as a plugin connection with `plugin.yaml`, the two settings and the token, and
allow `jenkins_job_trigger` for the groups that may run changes.

To try it on a laptop without Alex, `ALEX_PLUGIN_CALLER=insecure-dev npm start` checks no caller token and
listens on 127.0.0.1 only. A call there carries no approval, so `jenkins_job_trigger` refuses; the reads work.
Never deploy it that way.

## Limits

- A retried `jenkins_job_trigger` queues a second build. Make the job idempotent on `ALEX_APPROVAL_ID`, or
  let `terraform apply` of an already applied plan be the no-op it is.
- One call waits at most 50 seconds, because an MCP request times out after 60. While `finished` is false,
  call `jenkins_build_status` again.
- Jenkins forgets a queue item about five minutes after its build starts. The trigger returns the build
  number as soon as it has one; ask by `build_number` after that.
- Queue ids are global to Jenkins. `jenkins_build_status` by `queue_id` refuses an item whose task is a
  different job than the one named, so a wrong id never reports another job's build.
- `jenkins_build_log` returns at most 2000 lines and 256 KiB from the end of the log. `truncated` and
  `total_bytes` say when there is more.
- The end-to-end tests answer `ctx.http` with HTTP mocks of Jenkins on the SDK test kit
  (`@f200/alex-plugin/testing`), written from the Jenkins remote access API documentation; `npm test` also
  replays every `fixtures/*.json` in fixture mode and checks the manifest. Run the plugin against your own
  Jenkins before you rely on it.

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
