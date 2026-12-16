# queue-depth

A read-only plugin bundle with an **agent**. `queues_depth` reads every queue with its depth and
the age of its oldest message; the agent `queue-backlog` may call that tool and nothing else, and
reports the queues with a backlog. The thresholds live in the agent's prompt; the numbers come from
the tool.

| File | What it is |
| --- | --- |
| `bundle.yaml` | the bundle: the tool and the agent |
| `fixtures/queues_depth.json` | a recorded call of `queues_depth` and the answer it must map to |

```
alex bundle validate --file bundle.yaml             # also checks that the agent lists only tools that exist
alex bundle test --file bundle.yaml                 # replays the fixture, no network
alex bundle upload --file bundle.yaml               # needs "alex login"; prints the steps left
```

After upload, over MCP:

```
mcp_connection_run action=bundle_enable connection=queue-depth   # enables the tool and installs the agent
mcp_connection_show view=bundle connection=queue-depth           # the tools, the agents and ready
```

The agent fields (Slack channels, schedules, repositories) are in [docs/agents.md](../../../docs/agents.md).
