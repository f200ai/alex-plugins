# Claude Code

The rules of this repository are in AGENTS.md. Read them before any change.

@AGENTS.md

## Before you say the work is done

Run these in order and fix what they report:

1. `uv run ruff check .`
2. `uv run pytest`
3. `uv run plugin.py manifest`
4. `alex plugin validate`
5. `alex plugin test`

The work is done only when `alex plugin test` ends with `alex plugin test: ok`. Quote that line in your answer.
If `alex` is not on PATH, stop and say so; do not replace the check with your own script.
