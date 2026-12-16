# maintenance-notes

A plugin bundle with a **change tool**. `notes_list` (tier `read`) lists the maintenance notes of a
service; `note_add` (tier `change`) adds one with a POST. A change tool's default access is `ask`:
a call returns a pending approval, a human approves it, and only then does Alex send the request.

| File | What it is |
| --- | --- |
| `bundle.yaml` | the bundle |
| `fixtures/notes_list.json` | a recorded read and the answer it must map to |
| `fixtures/note_add.json` | the POST the change tool must send (URL, headers, JSON body) and its answer |
| `fixtures/note_add_refused.json` | an upstream 422: the tool's error must carry the upstream's own message |

```
alex bundle validate --file bundle.yaml
alex bundle test --file bundle.yaml                 # replays the three fixtures, no network, nothing is changed
alex bundle upload --file bundle.yaml               # needs "alex login"; prints the steps left
```

`alex bundle test --live` sends the real request with no approval in between: use it for
`notes_list`, not for `note_add`.

After upload, over MCP:

```
mcp_connection_run action=secret_set connection=maintenance-notes secret=NOTES_TOKEN   # one-time link to the form
mcp_connection_run action=bundle_test bundle=<text> tool=notes_list arguments={"service":"billing-api"}   # dry run of the read tool; a change tool is refused here
mcp_connection_run action=bundle_enable connection=maintenance-notes
mcp_connection_show view=calls connection=maintenance-notes                             # the calls made, each with its outcome
```
