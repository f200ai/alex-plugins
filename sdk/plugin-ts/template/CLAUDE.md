# Claude Code

The rules of this repository are in AGENTS.md. Read them before any change.

@AGENTS.md

## Before you say the work is done

Run these in order and fix what they report:

1. `npm run typecheck`
2. `alex plugin validate`
3. `alex plugin lint`
4. `alex plugin test`

The work is done only when the last line of `alex plugin test` is `alex plugin test: ok`. Quote that line
in your answer. `--json` gives the same verdict as `{command, subject, ok, findings}` for a script.
If `alex` is not on PATH, stop and say so; do not replace the check with your own script.
