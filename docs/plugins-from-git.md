# Plugins from git

A [plugin bundle](bundles.md) can live in a GitHub or GitLab repository (self-managed GitLab
included). Alex tracks a branch, a tag or a commit there, tells you when the bundle in the
repository differs from the installed one, shows exactly what changed, and installs it under the
sync policy an admin chose. Alex reads the repository through an existing Git provider connection
(Integrations, Git providers), so no new credential is stored. There is no archive upload: the
repository is the bundle's truth.

The diff, the widening verdict and every state below are computed by Alex in Go. No model is
asked whether a change is safe.

## Repository layout

`path` names one of three things:

| `path` | What Alex reads |
|---|---|
| a file, e.g. `plugins/tls-guard/bundle.yaml` | that bundle document |
| a directory with `bundle.yaml`, `bundle.yml` or `bundle.json` (tried in that order) | that file |
| a directory without one, e.g. `plugins/` | the bundle file of every subdirectory: one source per bundle |
| an agent file, e.g. `agents/triage.yaml` | that one agent: source `agent:triage` |
| a directory of agent files, e.g. `agents/` | every `.yaml`/`.yml` file in it that is an agent file: one source per agent |

```
plugins/
  tls-guard/
    bundle.yaml
  cert-audit/
    bundle.json
    modules/          # optional Terraform modules the bundle's agents use (modules_path)
```

Connecting `path=plugins` creates two sources, `tls-guard` and `cert-audit`, each named after the
`name` in its document. Each is tracked, synced and rolled back on its own. The bundle format is
the one in [bundles.md](bundles.md) and [manifest.md](manifest.md); the public SDK repository
`f200ai/alex-plugins` uses the same layout.

### Agent files

A repository can also hold agents on their own, without a bundle: each `.yaml` or `.yml` file is
one agent in the agent file format (`chat_agent_show view=export` writes it; see
[agents.md](agents.md#an-agent-as-a-file)). A file named `bundle.*` is never read as an agent
file, and a file that is neither a bundle nor an agent file is skipped with both reasons.

```
agents/
  triage.yaml       # name: triage
  health.yml        # name: health
```

Connecting `path=agents` creates two sources, `agent:health` and `agent:triage`. In the list and
show views such a source has `kind: agent` and `agent: <name>` (a bundle source has
`kind: bundle`). Everything else is the same as for a bundle: ref kinds, the `manual`/`auto`
policy, the widening kinds of an agent (`agent_added`, `agent_tier_raised`, `agent_tool_added`,
`agent_repo_added`, `agent_reach_widened`), the history and the rollback. A sync stores the agent under source
`git:<name>` with its origin: the source, repository, ref, path and the installed commit.

- The agent is read-only on the install. `chat_agent_run action=update`, an edit or delete on the
  Agents page are refused, naming the file and commit: change the file in the repository and sync
  the source, or `chat_agent_run action=copy` it to make your own.
- A new agent starts switched off, as an imported one does; switch it on with
  `chat_agent_run action=enable` or on the Agents page. A later sync keeps whether it is on.
- A commit whose file names another agent is invalid and installs nothing: an agent is renamed by
  connecting the new file and disconnecting the old source.
- Disconnecting an agent source removes the agent with it, since it cannot be edited or deleted
  here. To keep it, copy it first.

## Ref kinds and pins

`ref` is a branch, a tag or a full commit SHA (40 or 64 hex characters). Empty means the default
branch. Alex asks the forge what the ref is and stores the kind (`ref_kind`: `branch`, `tag` or
`commit`); a branch wins over a tag of the same name, as in git.

- **Branch**: follows the newest commit that touches the bundle file.
- **Tag**: pins a release. If the tag is moved to another commit, Alex reports it: the status reads
  "tag v1.0.0 moved from `<old>` to `<new>`" and `tag_moved` names the commit it pointed at before.
  A moved tag is never installed automatically, under either policy; a sync acknowledges it.
- **Commit**: pins one commit. It never changes, so the source stays in sync until you connect a
  different ref.

## Sync policy

Each source has a policy, set by an admin. The default is `manual`.

| Policy | What happens to a new commit |
|---|---|
| `manual` | It shows as "Update available". It is installed only by a sync, which passes the same approval and four-eyes rules as a bundle upload. |
| `auto` | A commit that does not widen the bundle is installed by the background job without an approval request. A widening commit opens an approval request and shows as "Awaiting approval". |
| `approval` | Every new commit opens an approval request (kind `plugin_source.update`) in the approval hub and shows as "Awaiting approval"; the job installs it once the request is granted. |

Setting `auto` is the consent to those installs, so it needs the change approval permission
(`ChangeApproval.Decide`). The source records who set it (`policy_set_by`) and when. If that person
loses the permission, the auto policy pauses and says so until an approver sets it again. Setting
`manual` or `approval` needs no extra permission: both only narrow what installs on its own.

### The widening rule

A commit that widens the bundle's reach (see below) is installed only with a person's approval,
whatever the policy:

- under `auto` and `approval` the job opens one approval request per commit and installs the commit
  when the request is granted; a rejected or expired request keeps it out and is not opened again;
- a manual `plugin_source_sync` of a widening update that no person approved at the run tool is held,
  writes a `held` record to the audit ledger and opens the same request, which the job then follows;
- a sync approved at the run tool installs it at once.

The approvers of a granted request are recorded in the audit ledger (mode `approved`, `approved_by`,
`approval_id`) and shown in the history. A first install is not held by this rule: it passes the
approval of a bundle upload. Without an approval hub wired, the source names that and waits for an
approved sync.

### What widens

Alex compares the installed bundle with the bundle at the new commit and classifies the change.
A change widens the bundle when it does any of the following (the `kind` is what the answers and
the audit ledger show, as `kind subject`):

| Kind | Meaning |
|---|---|
| `egress_host_added` | a new egress host |
| `write_tool_added` | a new tool whose tier is above read |
| `tool_tier_raised` | a tool's tier goes up |
| `default_access_loosened` | a tool's default access goes from deny to ask, or from ask to allow |
| `secret_added` | a new declared secret (names only, never values) |
| `agent_added` | a new agent profile |
| `agent_tier_raised` | an agent's tier ceiling goes up |
| `agent_tool_added` | an agent may call a new tool |
| `agent_repo_added` | an agent may touch a new repository, or is no longer limited to repositories |
| `agent_reach_widened` | an agent reaches a new egress host or every host, reads other knowledge, uses a new skill or sub-agent or delegates deeper, has a run limit raised or removed, gains a new or changed trigger, or is switched on for the MCP or A2A door |
| `workflow_added` | a new workflow |
| `workflow_tool_added` | a workflow calls a new tool (an http_tool as `plugin:<bundle>/<tool>`) |
| `recipe_added` | a new recipe |
| `recipe_tool_added` | a recipe calls a new tool (an http_tool as `plugin:<bundle>/<tool>`) |

Everything else does not widen: a removed host, tool, secret, agent, workflow or recipe, a lowered tier, new read
tools, a changed description, schedule, workflow or recipe starting state or setting, and text-only edits. The diff still lists them:
tools, agents, schedules, workflows and recipes added, removed and changed (with the changed fields), egress hosts,
secrets, settings schema, the version, and a unified diff of the bundle file. The `summary` reads
"No change: the two documents are identical.", "Does not widen: …" or "Widens (…): …". Notification
templates the bundle carries are listed added, removed and changed by key.

### Update summary and notifications

Once a new commit is compared, the source carries `update_summary`: the commit, tools added, removed
and changed, hosts added, secrets added (names only), config settings added, permissions changed
(tools whose tier or default access changed, and write tools added), `widens`, and one line of text
such as "1 hosts added; widens the bundle's reach".

The source's owners (who connected it and who set its policy) get one notification per new commit,
topic `plugin_source_update`, with the summary, the state and a link to the console. It is a warning
when the commit widens the bundle or its signature is refused, otherwise info.

## Signature verification

Off by default. One switch turns it on per source:

```
mcp_connection_run action=plugin_source_set_policy connection=tls-guard require_signed=true signer_keys=["ssh-ed25519 AAAA… release@acme", "-----BEGIN PGP PUBLIC KEY BLOCK-----…"]
```

- `signer_keys` are SSH public keys (authorized_keys lines) or armored GPG public keys; at most 50.
  Turning signing on needs at least one key.
- With signing on, a version installs only when its commit, or for a tag source the annotated tag, is
  signed by one of the keys. Alex reads the signature and the signed payload from the forge (GitHub
  commit and tag verification, GitLab signature API) and verifies it itself: GPG with
  ProtonMail/go-crypto, SSH as SSHSIG in namespace `git`. When the forge returns only its own verdict
  and a key id, the version passes only if the forge verified it and the key id is a configured key
  (`method: forge_attested`).
- An unsigned version, an unknown signer, a bad signature, an x509 signature or a forge that cannot be
  read is refused: the state is `signature_refused`, the status names the reason, the installed bundle
  stays, and a manual sync is refused the same way.
- Turning signing off or changing the keys of a source that requires signing needs the change approval
  permission, as setting `auto` does.

## States

| State | Badge | Meaning |
|---|---|---|
| `in_sync` | In sync | the installed commit is the newest commit of the bundle file |
| `update_available` | Update available | a newer commit exists; a sync installs it |
| `awaiting_approval` | Awaiting approval | the newer commit waits for its approval request (approval policy, or a widening commit), the request was rejected or expired, or under auto the tag moved |
| `signature_refused` | Signature refused | signing is required and the newer commit is unsigned or signed by an unknown key |
| `never_installed` | Not installed | connected, never installed |
| `source_unreachable` | Source unreachable | the forge did not answer or refused the lookup |
| `invalid_bundle` | Invalid bundle | the newest commit does not validate; its findings are listed and the installed bundle stays |
| `unknown` | Unknown | never checked, rate-limited, or the last check is too old (the job is not running) |

`in_sync` is true only for `in_sync`; every other state counts as not in sync. Each source carries
`installed_sha`, `remote_sha`, `checked_at`, `age_seconds`, `policy`, `policy_note`, `widening`,
`widening_rule`, `update_summary`, `require_signed`, `signer_keys` (fingerprints), `signature`,
`approval` (id, state, link, approvers) and `owners`. Text read from the repository is marked `data_origin: repo`.

An invalid bundle never replaces the working one, whether it arrives by sync, by the auto policy or
by rollback.

## When Alex checks

- **On push.** A forge push webhook for the repository and branch or tag of a source triggers a
  check at once.
- **On a schedule.** Every five minutes a job checks every source not checked in the last four
  minutes, at most four at a time. One check is one commit lookup; the bundle file is fetched only
  for a commit not classified before. A rate limit from the forge stops the round, and the remaining
  sources wait for the next one.

The push check and the round share one cross-replica lock, so a source is never checked twice at
once.

## MCP calls

```
# connect: one bundle, or a directory of bundles
mcp_connection_run action=plugin_source_connect forge_connection=<id> repo=acme/plugins ref=main path=plugins/tls-guard
mcp_connection_run action=plugin_source_connect forge_connection=<id> repo=acme/plugins ref=v1.4.0 path=plugins modules_path=modules

# list and show: the verdict of every source, or of one
mcp_connection_show view=plugin_source
mcp_connection_show view=plugin_source connection=tls-guard

# check now and show the classified diff from the installed bundle to the newest commit
mcp_connection_show view=plugin_source_diff connection=tls-guard

# install the newest commit (approval and four-eyes as for a bundle upload)
mcp_connection_run action=plugin_source_sync connection=tls-guard

# sync policy
mcp_connection_run action=plugin_source_set_policy connection=tls-guard policy=auto
mcp_connection_run action=plugin_source_set_policy connection=tls-guard policy=manual
mcp_connection_run action=plugin_source_set_policy connection=tls-guard policy=approval
mcp_connection_run action=plugin_source_set_policy connection=tls-guard require_signed=true signer_keys=[...]

# history and rollback
mcp_connection_show view=plugin_source_history connection=tls-guard
mcp_connection_run action=plugin_source_rollback connection=tls-guard commit=<sha from the history>

# stop tracking (the installed bundle stays; bundle_remove removes it)
mcp_connection_run action=plugin_source_disconnect connection=tls-guard

# a directory of agent files: one source per agent, named agent:<name>
mcp_connection_run action=plugin_source_connect forge_connection=<id> repo=acme/agents path=agents
mcp_connection_run action=plugin_source_sync connection=agent:triage
# stop tracking an agent source: the agent is removed with it
mcp_connection_run action=plugin_source_disconnect connection=agent:triage
```

`plugin_source_diff` reads the source now: it is the "check now" call. Its answer has a verdict:
`failed` lists the widening kinds, or `invalid_bundle` with the findings under `check`; `passed` is
`does_not_widen`. `next_step` says what to do.

The write actions are admin writes (`mcp.connection.plugin_source_*`, product reach) and go
through the same approval rules as the other `mcp_connection_run` actions. The HTTP routes are
under `/v1/mcp-connections/plugin-sources`: `GET` (list), `POST` (connect), `GET /{bundle}/diff`,
`GET /{bundle}/history`, `POST /{bundle}/sync`, `POST /{bundle}/rollback`, `PUT /{bundle}/policy`,
`DELETE /{bundle}`.

## In the console

Integrations, MCP servers, panel **Plugin bundles from git**.

- **Connect a git repository**: **Git connection**, **Repository**, **Branch or tag** (a full
  commit SHA pins a commit), **Bundle path**, **Modules directory**, then **Connect**.
- Each source row shows its origin (`repo@ref:path`), a badge (**In sync**, **Update available**,
  **Awaiting approval**, **Not installed**, **Source unreachable**, **Invalid bundle**, **Unknown**),
  the status line, a moved tag, what widens, and the last error.
- **Sync now** installs the newest commit (labelled **Install** while the bundle was never
  installed). When the call needs approval, the row shows **Open approval** with the request.
- **Show diff** opens the classified diff (**Widens**, **Does not widen** or **Invalid bundle**)
  with every changed file as a unified diff.
- **History** lists the installs, newest first; **Roll back to this commit** is on every earlier
  applied commit.
- **Sync policy**: **Manual**, **Auto (non-widening only)** or **Always through approval**, with what
  the policy means and the widening rule below it.
- The row shows the update summary of the newest commit ("Commit `<sha>`: 1 hosts added; widens the
  bundle's reach"), the approval request it waits on with its state, approvers and **Open approval**
  link, and a refused signature with its reason (badge **Signature refused**).
- **Require signed versions** turns signing on; it stays disabled until a trusted key is given.
  **Trusted signer keys** takes SSH public keys one per line or armored GPG keys; **Save keys**
  replaces the keys (and turns signing on when the source had none). The configured keys are listed
  by fingerprint.
- **History** names who approved each install (`approved by …`).
- **Disconnect** stops tracking the source.

## Audit ledger

Every install from a source, manual, automatic or rollback, writes a call record with tool
`plugin_source:sync`: the source, repository, ref and ref kind, path, old and new commit, mode
(`manual`, `auto`, `approved` or `rollback`), who requested it, the approvers and the approval id, for an
automatic install who set the auto policy and when, the diff summary, what widened, and the
outcome. An automatic install runs as caller `plugin_source_auto:<policy_set_by>`.

An automatic install writes its record first: if that write fails, nothing is installed and the
source pauses with that error until its policy is set again. If the install then fails, a second
record with outcome `failed` follows and the history does not count the first one as applied.
Manual and rollback syncs, which a person approved, are recorded after the install; if that record
cannot be written, the source pauses the same way.

## Rollback

`plugin_source_history` reads the installs of a source back from the audit ledger, newest first;
`current` marks the installed commit and `can_roll_back` every other applied commit. A rollback
installs the bundle at that commit, through the same validation and approval as a sync; a commit
prefix of at least seven characters is enough. Rolling back to the installed commit installs
nothing.

After a rollback, the commit it stepped back from shows as an update, and the auto policy does not
reinstall it. The next approved sync clears that.

## Uploads

Uploading a bundle (`bundle_upload`) keeps working for bundles no source installs. A bundle a
source installs shows its origin (`origin: repo@ref:path`) and an upload over it is refused: change
the bundle in the repository and sync, or disconnect the source first.
