# Example: a repository that is the source of bundles

```
plugins/
  status-desk/
    bundle.yaml       # one bundle document: tools and agents
  cert-audit/
    bundle.json       # YAML or JSON; bundle.yaml, bundle.yml, bundle.json are tried in that order
    modules/          # optional Terraform modules the bundle's agents use (modules_path)
```

Connect the directory and each subdirectory becomes one source, named after the `name` in its
document:

```
mcp_connection_run action=plugin_source_connect forge_connection=<id> repo=<owner>/<repo> ref=main path=plugins
mcp_connection_show view=plugin_source
```

Connect one bundle and pin it to a tag:

```
mcp_connection_run action=plugin_source_connect forge_connection=<id> repo=<owner>/<repo> ref=v1.0.0 path=plugins/status-desk
```

Check now, install the newest commit, and roll back:

```
mcp_connection_show view=plugin_source_diff connection=status-desk
mcp_connection_run action=plugin_source_sync connection=status-desk
mcp_connection_show view=plugin_source_history connection=status-desk
mcp_connection_run action=plugin_source_rollback connection=status-desk commit=<sha from the history>
```

`plugin_source_diff` answers with a verdict: `passed` is `does_not_widen`; `failed` lists what
widens, or `invalid_bundle` with the findings, each carrying its `rule` and `doc`.
