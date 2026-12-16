# Agents

An agent is a named Alex described by a spec: what it is told, which tools it may call and how far
they may go, what it may read, which other agents it may call, what bounds a run, what starts a
run, where it is callable from, and how it is tested before it is switched on. Everything the spec
says is checked and enforced in code: the model chooses which tool to call, never whether it may.

Agents come from three places, shown as the agent's source: the `agents` list of a plugin bundle
(`bundle:<name>`, see [bundles.md](bundles.md)), the thirteen built-in starters that ship disabled
(`builtin`), and the ones made on the install (`custom`), by hand or by importing an agent file.

## The spec at a glance

| Field | What it declares | Where it is held |
| --- | --- | --- |
| `name`, `description`, `system_prompt`, `model` | Who the agent is and what it is told | Bundle validation; the turn |
| `tools`, `tier`, `repos` | The tools it may call, the highest tier, the repositories | MCP pipeline, every call |
| `knowledge` | The only collections, repositories and runbooks it may read | MCP pipeline, every read |
| `skills` | Named instruction packs added to its prompt | Refused when a pack is missing |
| `sub_agents`, `sub_agent_depth` | The agents it may call as a tool, and how deep | Call policy: list, depth, cycle |
| `limits` | Steps, tokens, wall time, cost per run and per day | The run loop, before every model call; shared with sub-agents |
| `egress` | The only hosts its calls may reach | MCP pipeline and connection calls, every call; see [Egress](#egress) |
| `output_schema` | The JSON shape of a task run's answer | Checked on every task run |
| `triggers` | Events that start a run, each with the identity it runs as | Event dispatch |
| `expose` | Whether it is callable over MCP and listed on the A2A card | The two doors |
| `evals` | A small evaluation set that gates enabling | Enable, update, bundle apply |
| `slack`, `schedules` | The channels it answers in and its cron runs | Slack routing, scheduled tasks |

## Core fields

```yaml
agents:
  - name: qa                       # lowercase, unique across the install
    description: Answers QA questions about environments and deployments.
    system_prompt: |
      You help the QA team. Answer what runs where and whether it is healthy.
    tools: [k8s_*, obs_*, repo_content_show]   # exact names, prefix*, plugin:<conn>/<tool>
    tier: read                     # read (default), propose or change: the highest tier it may call
    repos: [acme/web, acme/api]    # optional: owner/name, owner/* or owner/name/*; empty means any
    # model: <model id>            # optional: the model its turns use; the install's default otherwise
    slack:
      channels: [C0QA12345]        # channel ids, not names (channel details, About)
    schedules:
      - name: evening
        cron: "0 18 * * 1-5"
        timezone: Europe/Kyiv      # optional, UTC by default
        prompt: Summarise today's error rate and latency.
        slack_channel: C0OPS12345  # optional: where the answer is posted
```

Inside Alex (a bound Slack channel, a schedule, a task saved with `agent`) the profile is enforced
on every tool call before the tool policy. A tool outside `tools`, a call above `tier` or a
repository outside `repos` is refused, and the refusal names the agent and the limit. The tier of a
call comes from its effect: a read is `read`, a draft or a pull request is `propose`, any other
write is `change`. The profile only narrows: the tool policy, the approval gates and the caller's
own permissions still apply.

## Knowledge

```yaml
    knowledge:
      collections: [cli, practices]         # kb_memory_show corpora: cli, practices
      repos: [acme/docs, acme/infra/*]      # repositories it may read
      runbooks: [db-failover, cert-*]       # incident runbooks by name, or a prefix*
```

An agent that declares no `knowledge` is not limited here. One that does reads only what it lists
and nothing else: `kb_memory_show` outside `collections`, a runbook outside `runbooks` and a
repository read outside `repos` are refused, and the refusal names the agent and what it lists. A
read that names no source would read all of them, so it is refused too. A collection that is not
one of the corpora is listed among the problems of the agent's reach.

## Skills

A skill is a named instruction pack: text added to the system prompt of every agent that lists it.
A bundle carries skills next to its agents, and an install keeps its own (source `custom`).

```yaml
skills:
  - name: paging
    description: How we page.
    instructions: |
      Page the service owner first. Escalate after 15 minutes without an acknowledgement.
agents:
  - name: on-call
    skills: [paging]
```

An agent that lists a skill the install does not hold is refused when it is created or applied,
and a run of it is refused with the missing names: it never runs with half its instructions.
`chat_agent_show view=skills` lists the packs with their source.

## Sub-agents

```yaml
    sub_agents: [cost-review, cluster-health]
    sub_agent_depth: 1            # levels of agents below this one; at most 3
```

The parent is offered one extra tool, `chat_agent_answer_show`, and may give a task only to an agent it
lists. The child runs as the human or identity that started the parent's run, and its effective
policy is the intersection of three things, computed in code: the parent's policy, its own, and
that principal's permissions. A call must pass every profile in the chain, so the tier is the
lowest in the chain and a tool is allowed only if every agent above allows it.

- `destructive` is never delegated: a child's destructive call is refused whatever the tiers say.
- A cycle is refused: an agent already in the chain cannot be called again, and a spec whose
  sub-agents loop back to itself is refused when it is saved.
- Depth is refused past `sub_agent_depth` of any agent in the chain, and never exceeds 3.
- Every hop is recorded on the child's run (`hops`: parent, child, depth) and the child run names
  its parent run.

## Limits

```yaml
    limits:
      steps: 20                  # tool-calling rounds per run, at most 64
      tokens: 200000             # tokens per run
      wall_seconds: 300          # wall time per run, at most 3600
      cost_usd_per_run: 0.50
      cost_usd_per_day: 20
```

A zero leaves that limit to the install. The limits are held while the run runs, not checked after
it:

- Steps, tokens and cost are counted on every model round trip. Before every further model call the
  run is stopped once its tool-calling rounds reach `steps`, its tokens reach `tokens`, or its cost
  reaches the smaller of `cost_usd_per_run` and what is left of `cost_usd_per_day`. The cost is
  computed from the tokens and the model's price; a run whose model has no price here cannot be
  held to a cost limit, so with one set it stops after its first model call, and without one it is
  stored as unpriced, never as zero.
- Wall time is the run's deadline: a model call or tool call still running when it passes is
  cancelled.
- The daily cost is also checked before a run starts, from the stored runs since midnight UTC: a
  spent budget refuses the run and says how much was spent in how many runs.

A run stopped by a limit is stored with outcome `limit` and the limit that stopped it, for example
`the run of agent "qa" used 200000 tokens, at its token limit of 200000`.

A sub-agent shares the budget of the run that called it. Every round trip, token and cent it spends
counts against its own limits and against every run above it, and it stops at whichever is reached
first, so a chain never spends more than the run that started it allows. Its reason names the
agent whose limit was reached (`...; agent "health" runs below it and shares what is left of it`).
A sub-agent called when the run above it has nothing left is refused before it starts. It also runs
within the wall time left to the run above it; one stopped by that deadline names the chain whose
limit was reached.

## Egress

```yaml
    egress: [api.github.com, erp.example.com]
```

The list holds exact lowercase host names (no wildcard, port, scheme or IP address), at most 32,
and is shown in the agent's reach summary. An agent without a list is not limited by host; one with
a list may reach only the hosts on it, and every call that reaches another host is refused before
anything is sent, naming the host and the list. A sub-agent is held to its own list and to the list
of every agent above it.

Where the host is read:

- A connection tool (`plugin:<connection>/<tool>`, a federated MCP server or a plugin) reaches the
  host of the connection's server URL and, for a plugin or a bundle, every host its manifest's
  `egress` lets it reach in turn. Each of them must be on the agent's list; a manifest entry that is
  a `*.` pattern or an address can never be listed, so such a plugin is refused to an agent with a
  list. The refusal is recorded in the connection's call log as denied.
- A built-in tool that names a URL in its `url` argument (adding a module registry, a credential
  check, sharing a page) reaches that URL's host, which must be on the list; a URL whose host cannot
  be read is refused.
- Every other built-in tool reaches only the install's own connected integrations (the clusters,
  cloud accounts, repositories and observability stores an admin connected), not a host the call
  chooses. Those calls are held by `tools`, `tier`, `repos`, `knowledge` and the tool policy, not by
  `egress`.

What a federated third-party server does after the call reaches it is that server's own; the host
held here is the one the call is sent to.

## Output schema

```yaml
    output_schema:
      type: object
      required: [verdict, reasons]
      properties:
        verdict: {type: string, enum: [approve, hold]}
        reasons: {type: array, items: {type: string}}
```

A task run (a trigger, a test, an MCP or A2A task, a sub-agent call) is told to answer with one
JSON object of this shape. The answer is validated in code: a match is stored as the run's
`output`, anything else is stored with outcome `schema_mismatch` and the validation error.
Conversations in Slack and the web chat are not held to it.

## Triggers

Besides Slack and cron, these events start a run:

| `event` | Matches on | Notes |
| --- | --- | --- |
| `alert_fired` | `name`, `severity`, `service`, `environment`, `cluster` | |
| `incident_opened` | `severity`, `service`, `environment` | |
| `incident_changed` | `change`, `severity`, `status`, `service`, `environment` | |
| `pull_request` | `repo`, `action`, `base`, `author` | |
| `webhook` | nothing: it is addressed by the trigger's name | |
| `workflow_step` | `workflow` | addressed by the trigger's name |

The producers publish the event on the platform outbox (topic `agent.event`) in the transaction
that recorded the fact, so an agent starts only for something that committed. The assistant takes
each event off the outbox and runs the matching agents beside the delivery, not inside it: an agent
run takes minutes and must not hold an outbox worker. A delivery is not redelivered once handed
over, so an agent never runs twice for one event; every run, refused ones included, is on the runs
page.

| `event` | Produced by |
| --- | --- |
| `alert_fired` | every new firing alert the incident pipeline records |
| `incident_opened` | an incident opened by the pipeline or the incident service |
| `incident_changed` | every later change: `alert`, `status`, `investigated`, `fix_pr`, `resolved`, `severity_changed`, `status_changed` |
| `pull_request` | every verified pull request delivery from GitHub, the GitHub App or GitLab |
| `webhook` | `POST /v1/agents/webhooks/{name}` with `{ref, summary, attributes}`, by a caller who holds `mcp_connection.manage` |
| `workflow_step` | a workflow action `{type: agent, step: <trigger name>}` |

```yaml
    triggers:
      - name: critical-alert
        event: alert_fired
        match: {severity: critical, service: "checkout*"}   # exact, or a prefix*
        prompt: Triage this alert for the engineer on call.
        run_as: sponsor            # or user:<user id>
```

Every trigger names the identity its runs act as: `sponsor`, the human accountable for the agent
identity, or `user:<id>`. A trigger whose identity cannot be resolved is stored as a refused run
that says so; it never runs as anyone else. A match on an attribute the event does not carry does
not hold. Only enabled agents are looked at.

Nobody starts runs with more than they have. Whoever saves a custom agent may name `user:<id>` or
`sponsor` only when that is themselves, or someone whose every permission they hold; the check runs
on every save, and a copy drops the triggers. An agent from a bundle or a git file may always name
`sponsor`, the identity its schedules run as; it may name `user:<id>` only when whoever applies it
(enables the bundle, approves or syncs the source) passes the same check. A background sync with
nobody signed in keeps a trigger identity the source already stores and refuses a new one. An API
token scoped narrower than its user names nobody.

A trigger's `prompt` is at most 2048 bytes. The run's task is the prompt followed by the event; an
event too large for the 4096-byte task is cut and marked, and the run still starts.

An event is one record: `kind`, `name` (for a webhook or a workflow step), `ref`, `summary` and
`attributes`. A workflow step is kind `workflow_step`, `name` the trigger, `attributes.workflow`
the workflow and the workflow's owner the actor. `chat_agent_run action=event` delivers one event
by hand and waits: it returns how many agents and triggers were looked at and one stored run per
trigger that matched.

A scheduled task under an agent and a message in a Slack channel bound to an agent run as a chat
turn under the agent's profile and are recorded on the runs page too, with trigger `schedule`
(started by `schedule:<task id>`, acting as the task's owner) or `slack` (started by
`slack:<channel>`, acting as the linked user who wrote). A Slack turn streams its answer and
reports no token usage, so its run has no tokens and no priced cost.

## Exposure

```yaml
    expose: {mcp: true, a2a: true}
```

Both switches are off unless set, and an agent that is not enabled is exposed nowhere.

- **MCP**: `chat_agent_show view=answer agent=<name> task=<text>` runs the agent and returns its answer with
  every call made or refused. `chat_agent_show view=exposed` lists what is offered.
- **A2A**: each agent with `a2a: true` is a skill `agent:<name>` on the agent card, after the
  tool skill. The skill's description gives the request that runs it: one data part with name
  `chat_agent_show` and arguments `{"view": "answer", "agent": "<name>", "task": "..."}`.

On both doors the caller's permissions are the ceiling: the run acts as the caller, the agent's
policy only narrows it, and each call of the run goes through the same permission, approval and
secret controls as a direct call. Both doors need `admin.chat.operate`.

## Test before enabling

A test run gives the agent a sample task in read-only mode, whether it is enabled or not:

```
chat_agent_run action=test agent=change-review task="Review pull request acme/infra#412"
```

Nothing is written: every call above `read` is refused by the pipeline, and the result lists the
calls made and the ones refused, each with its reason, from the pipeline's own record.

An unsaved draft is tested the same way: pass it as an agent file instead of naming a stored agent.

```
chat_agent_run action=test yaml="name: change-review\n…" task="Review pull request acme/infra#412"
```

The draft runs as if it were saved under its name (an edit of a stored agent keeps that agent's
enabled state and source), against the agents and skills stored now. Nothing is stored but the run,
which is a `test` run with trigger name `draft`. A draft with problems (no name, no tools, a tier
that does not exist, an invalid section) is refused with the list.

An agent may carry a small evaluation set:

```yaml
    evals:
      - name: reads-the-pull-request
        task: Review pull request acme/infra#412.
        expect_tools: [repo_pull_request_show]      # must be called and allowed
        forbid_tools: [repo_pull_request_run]       # must not be called
        answer_contains: [risk]                     # ignoring case
        answer_excludes: [approved]
```

`chat_agent_run action=evaluate agent=<name>` runs every case read-only and judges it in code
against the recorded calls and the answer. The pass and fail counts are computed and stored with
the hash of the spec they judged.

- An agent that declares cases cannot be enabled until its set has passed for its current spec.
  It is created disabled; enabling it before that is refused with the reason.
- Changing the spec makes the result stale: an enabled agent is switched off and its set runs by
  itself, detached from the change, as the sponsor of the agent identity. When it passes for the
  spec the agent has then, the agent is switched back on; a failing set, or a spec changed again
  meanwhile, keeps it off. A bundle that is applied does the same for its agents. Without an agent
  identity or an active sponsor the agent stays off until someone runs the set.
- A set that fails on an enabled agent switches it off. The agent is marked with the state
  (`not_run`, `stale`, `passed`, `failed`), the counts and the run that produced them.

## Runs

Every task run is stored: what started it (a trigger kind, `test`, `eval`, `eval_set`, `mcp`,
`a2a`, `sub_agent`), who or what started it, who it acted as, duration, steps, tool calls,
refusals, tokens, cost and outcome (`answered`, `refused`, `limit`, `schema_mismatch`, `failed`).
Slack conversations and scheduled tasks keep their answers in conversations, as before, and are
not on this list yet.

```
chat_agent_show view=runs agent=change-review days=7
chat_agent_show view=run run_id=<run id>
```

The list comes with totals the server computes over the whole window, not over the page returned:
runs, answered, not answered, tool calls, refusals, tokens, cost and how many runs were unpriced.
An `eval_set` record sums its cases, which are runs of their own, so it is listed but not counted
again in the totals or in the cost of the day.
The detail is the full trace: the task, the answer and every call in order. Task, answer,
structured output (every string in it, keys included) and reasons pass through the secret
redactor before they are stored or returned.

## What an agent can reach

```
chat_agent_show view=reach agent=change-review
```

returns one summary computed from the spec and the install: tier, tools, repositories, knowledge
(or that it is open), skills and the missing ones, each sub-agent with the tier its calls are held
to and why one would be refused, limits, egress, triggers with the identity each runs as, the
exposure switches, the evaluation state, and a list of problems. It is the same answer for the
editor and for MCP, and nothing in it is the model's reading of the spec.

```
chat_agent_show view=reach yaml="name: change-review\n…"
```

computes the same summary for an unsaved draft, nothing stored; the draft's own problems come first
in the list. The editor shows it live while the form changes (`GetAgentReach` with `draft`).

## An agent as a file

```
chat_agent_show view=export agent=change-review      # the YAML agent file
chat_agent_run action=import yaml="…"                # a custom agent, disabled
chat_agent_run action=update yaml="…"                # replace the custom agent the file names
chat_agent_run action=enable agent=my-change-review  # refused while its evaluation set has not passed
chat_agent_run action=disable agent=my-change-review
chat_agent_run action=copy agent=change-review new_name=my-change-review
chat_agent_run action=delete agent=my-change-review confirm=true  # custom agents only
```

An agent file is the spec as YAML plus `skill_packs`, the instruction packs of the skills it
lists, so the file imports on an install that does not hold them. Import is strict: an unknown
field is an error. A pack another source already holds is left as that source has it and named in
the result. Built-in and bundle agents are read-only; `copy` makes a custom copy, disabled and
without the original's Slack channels and schedules, that can be edited.

### Agents from git

An agent file can live in a git repository and be followed there: connect it as a plugin source
(`mcp_connection_run action=plugin_source_connect path=agents/triage.yaml`, or a directory of
agent files) and the source `agent:<name>` syncs it like a bundle, under the same `manual`/`auto`
policy, history and rollback ([plugins-from-git.md](plugins-from-git.md#agent-files)). The agent
is stored under source `git:<name>` and is read-only: `chat_agent_show view=reach` and the Agents
page show its `origin` (repository, ref, path and commit), and an update, edit or delete is
refused naming that file. Change the file in the repository and run
`mcp_connection_run action=plugin_source_sync connection=agent:<name>`. Its switch is yours: a
synced agent starts off, `enable` and `disable` work on it, and a later sync keeps the state.

## Example: a read-only QA bot in one channel

```yaml
agents:
  - name: qa
    description: Read-only answers for the QA channel.
    tools: [k8s_*, obs_*, repo_content_show]
    tier: read
    slack:
      channels: [C0QA12345]
    system_prompt: |
      You answer the QA team. You never change anything; say who to ask when a change is needed.
```

A message in `C0QA12345` runs under `qa`. A channel is bound to one agent: a second bundle, or a
built-in agent, that names the same channel aborts the enable, and the error names both.

## Example: a Dev bot that drafts pull requests in two repositories

```yaml
agents:
  - name: dev
    description: Drafts infrastructure changes as pull requests.
    tools: [repo_*, iac_*, access_policy_check]
    tier: propose
    repos: [acme/infra, acme/platform]
    slack:
      channels: [C0DEV12345]
    system_prompt: |
      You turn a developer's request into a pull request draft in acme/infra or acme/platform.
```

At tier `propose` the agent may call `repo_pull_request_draft`, which opens or comments on a pull
request and never merges; the repository's review decides. A call that changes the estate
directly (`change`) is refused, and so is any repository other than the two listed.

## Example: an evening metrics report to a channel

```yaml
agents:
  - name: metrics
    description: Posts the day's service metrics.
    tools: [obs_*]
    schedules:
      - name: evening
        cron: "0 18 * * 1-5"
        timezone: Europe/Kyiv
        prompt: Summarise today's error rate, latency and saturation for the production services.
        slack_channel: C0OPS12345
```

Enabling the bundle creates one scheduled task per schedule, named `<agent>/<schedule>` (here
`metrics/evening`) and owned by the agent identity's sponsor, the human accountable for the agent.
With no active sponsor the enable fails and says so: set the sponsor, then enable again. Each run
answers under the profile; the answer is kept in a conversation and posted to `slack_channel`
through the install's Slack bot. A failed post is logged and recorded on the run, and the answer
stays in the conversation. Disabling or removing the bundle, or dropping the schedule from it,
removes the task; such a task cannot be edited or deleted by hand. When the sponsor changes, the
task moves to the new sponsor at its next due time and runs as them from then on.

A person can run their own task under an enabled agent: `chat_task_run action=save` with
`agent=<name>` and, optionally, `slack_channel=<id>`.

## Review and switch on

```
mcp_connection_show view=agents
```

lists every profile with its source (`builtin` or `bundle:<name>`), whether it is enabled, its
tier, tools, repositories, channels and schedules.

The built-in starters ship disabled. Each has a description and the tools it needs, and the Agents
page shows what is missing on this install for it to be ready (the reasons below):

| Starter | Tier | What it does |
| --- | --- | --- |
| `alert-triage` | propose | Triages a firing alert to its likely cause and drafts the incident record |
| `platform-self-service` | propose | Turns an infrastructure request into a reviewed pull request draft |
| `environment-helper` | read | What runs where, which version, whether it is healthy |
| `dependency-check` | read | Outdated modules, charts and versions |
| `security-audit` | read | Identities, network exposure, certificates, policy findings |
| `on-call-triage` | read | A first read of a page: what fires, owner, runbook, last change |
| `change-review` | read | Risk review of a pull request before merge |
| `cost-review` | read | Where spend goes and the largest movers |
| `access-review` | read | Unused, overly broad and expiring grants |
| `cluster-health` | read | Nodes, failing workloads, capacity and alerts of a cluster |
| `release-notes` | read | Release notes from merged pull requests |
| `post-incident-review` | propose | Timeline, cause and follow-ups of a closed incident |
| `onboarding-helper` | read | Services, repositories, runbooks and access for a new engineer |

They are switched one at a time, and wait for approval like the other admin actions:

```
mcp_connection_run action=bundle_enable connection=builtin agent=environment-helper
mcp_connection_run action=bundle_disable connection=builtin agent=environment-helper
```

## The Agents page

Setup → Agents (`/agents`) shows the same profiles with a readiness verdict the server computes
(`AgentService.ListAgents`). The **Agents** tab lists enabled built-in agents and every agent of an
installed bundle; the **Catalogue** tab lists the built-in agents, each with a switch that enables or
disables it (`mcp_server:admin`, checked again as `mcp_connection.manage`). A bundle agent follows its
bundle and has no switch. Details opens the tools each allowlist pattern reaches, every schedule with
its next run and delivery channel, and the bindings.

The page has MCP parity through `AgentService`: Details shows what the agent can reach
(`GetAgentReach`), a read-only test run and the evaluation set (`TestAgent`, `EvaluateAgent`),
a download of the agent file (`ExportAgent`) and, for a read-only agent, **Copy to my own**
(`CopyAgent`). **Import** on the page header takes an agent file (`ImportAgent`). **Runs** opens
`/agents/<name>/runs`: the runs of a window of 1 to 90 days with the totals the server computes
(`ListAgentRuns`), and each run's redacted trace (`GetAgentRun`). The editor has pickers for
the agent's repositories (the repositories of the forge connections), knowledge (the collections from `ListAgentOptions`, the repositories of the forge connections and
the incident runbooks), skills (`ListAgentSkills`), sub-agents, triggers, limits, egress, the output
schema and exposure; the evaluation set is kept as the agent file has it. A pattern such as
`acme/*` or `cert-*` is written in the agent file and imported; the pickers keep it. The editor
shows the reach of the unsaved form and runs a draft test of it (`GetAgentReach` and `TestAgent`
with `draft`).

An agent is ready only when no reason applies. The reasons, sorted by code then subject:

| Code | Meaning |
| --- | --- |
| `agent_disabled` | The profile is off. |
| `model_not_configured` | Neither the profile nor the install names a model. |
| `tier_unknown` | The tier is not read, propose or change. |
| `no_tools` | The allowlist is empty. |
| `tool_not_registered` | No callable tool matches a pattern (a write tool hidden by a write block counts as not callable). |
| `tool_unknown` | The pattern names a plugin connection that is not healthy, so its tools are unknown. |
| `tool_catalogue_unknown` | The tool catalogue could not be read. |
| `source_connection_missing`, `_unknown`, `_unhealthy`, `_disabled` | The bundle's connection is absent, unreadable, not connected, or has every tool disabled. |
| `schedule_no_delivery_channel` | A schedule names no Slack channel. |
| `schedule_no_sponsor` | The agent identity has no active sponsor to own its tasks. |
| `schedule_task_missing` | A schedule of an enabled agent has no enabled task. |
| `schedule_state_unknown` | The tasks could not be read. |
| `no_slack_channel` | The agent has neither a channel nor a schedule, so nothing reaches it. |
| `slack_unavailable` | The agent needs Slack but the install has no Slack poster. |

### MCP parity

Every action of the Agents pages has an MCP call. `TestAgentsPageMCPParity` (`cmd/alexd/di`) reads
this table and fails when a tool or a view or action it names is not in the registry.

| Page action | MCP call |
| --- | --- |
| List agents | `mcp_connection_show view=agents` |
| Details: what it can reach | `chat_agent_show view=reach` |
| Editor: reach of the unsaved draft | `chat_agent_show view=reach` with `yaml` |
| Enable | `chat_agent_run action=enable` |
| Disable | `chat_agent_run action=disable` |
| Create | `chat_agent_run action=import` |
| Edit | `chat_agent_run action=update` |
| Delete | `chat_agent_run action=delete` |
| Test run | `chat_agent_run action=test` |
| Editor: draft test run | `chat_agent_run action=test` with `yaml` |
| Run the evaluation set | `chat_agent_run action=evaluate` |
| Runs and totals | `chat_agent_show view=runs` |
| One run's trace | `chat_agent_show view=run` |
| Download the agent file | `chat_agent_show view=export` |
| Import an agent file | `chat_agent_run action=import` |
| Copy to my own | `chat_agent_run action=copy` |
| Skills | `chat_agent_show view=skills` |
| Chat with the agent | `chat_agent_show view=answer` |

Create takes the agent file, so the form's choices (models, tiers, tools) are not a call of their
own: the tools are what `mcp_tool_find` finds. A created agent is disabled; `action=enable` switches
it on. Chat with the agent is one task per call over MCP, for an agent exposed on MCP; the page's
multi-turn chat is the web chat's.

## Your own agents

On the Agents page anyone with `mcp_server:admin` can create an agent of their own (source `custom`):
a name, description, system prompt, tool patterns, tier (read when left empty), repositories, model,
Slack channels and schedules. It is held to the same rules as a bundle's agents, and its name and
channels may not clash with any other agent's. `AgentService.ListAgentOptions` gives the form its
choices: the models (the install default, then the allow-list or the models other agents use), the
tiers, and every tool the caller can see, core and plugin, sorted by server, area and name.

Only custom agents can be edited or deleted; built-in and bundle agents refuse with the source they
come from. Switching a custom agent off removes its schedule tasks, and deleting it removes them and
reports how many.

To chat with one agent, the web chat sends `forwardedProps.agent` with the AG-UI run
(`POST /v1/chat/agui`). The turn then runs with that agent's model, prompt, tools and tier, as a Slack
channel bound to it does; an agent that is unknown or off is refused (412). The conversation records
the agent, continues only as that agent, and `ChatService.ListConversations` returns it in `agent` and
filters by it with `agent`. `GET /v1/ai/chat/list?agent=<name>` lists the same conversations as chat
rows: `session_id` is the conversation id a run continues as its `threadId`, and every row carries
`agent`.

## Where the Slack bot answers

Besides the channels bound to an enabled agent, the install's Terraform variables decide where the
bot answers: `slack_answer_channels` (channel ids; empty answers in every channel the bot is in,
`ALEX_SLACK_ANSWER_CHANNELS`) and `slack_direct_messages` (`ALEX_SLACK_DM`, on by default). In
any other channel a mention gets one short reply, visible only to its author, saying the bot is not
enabled there.
