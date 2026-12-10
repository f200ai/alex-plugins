"""backup-freshness: answers "are the declared backups fresh?" as a verdict.

The tool reads the backup API at BACKUP_API_URL through ctx.http, page by page, and computes the verdict in
code: a backup passes when its last successful run is at most MAX_AGE_HOURS old. A backup the API does not
list is unknown, which counts as not ok. BACKUP_API_TOKEN is optional: when set it is sent as a bearer token.

`uv run plugin.py` serves MCP on $PORT. `uv run plugin.py manifest` writes plugin.yaml from this definition.
"""

from collections.abc import Mapping, Sequence
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any
from urllib.parse import urlsplit

from alex_plugin import (
    ConfigDeclaration,
    Envelope,
    HttpRequest,
    NextCursor,
    SecretDeclaration,
    ToolContext,
    ToolExample,
    Verdict,
    VerdictItem,
    define_plugin,
    define_tool,
    verdict,
)
from pydantic import BaseModel, Field

BackupId = Annotated[str, Field(pattern=r"^[a-z0-9][a-z0-9-]{0,62}$")]


class BackupFreshnessCheckInput(BaseModel):
    backups: list[BackupId] = Field(
        min_length=1,
        max_length=200,
        description="Ids of the backups that must be fresh, as the backup API names them.",
    )


class BackupFreshnessCheckOutput(Envelope):
    max_age_hours: float
    verdict: Verdict


def _parse_time(value: object) -> datetime | None:
    if not isinstance(value, str) or value == "":
        return None
    try:
        moment = datetime.fromisoformat(value)
    except ValueError:
        return None
    return moment if moment.tzinfo is not None else moment.replace(tzinfo=UTC)


def freshness_verdict(
    declared: Sequence[str], last_success: Mapping[str, datetime | None], max_age_hours: float, now: datetime
) -> Verdict:
    """The rule. Fresh: a successful run within max_age_hours. A listed backup with no readable successful run
    fails; a declared backup the API does not list is unknown."""
    limit = timedelta(hours=max_age_hours)
    passed: list[str] = []
    failed: list[VerdictItem] = []
    unknown: list[VerdictItem] = []
    for backup in sorted(set(declared)):
        if backup not in last_success:
            unknown.append(VerdictItem(id=backup, reason="the backup API does not list this backup"))
            continue
        at = last_success[backup]
        if at is None:
            failed.append(VerdictItem(id=backup, reason="no successful run is recorded"))
            continue
        age = now - at
        if age > limit:
            hours = int(age.total_seconds() // 3600)
            failed.append(VerdictItem(id=backup, reason=f"last success {hours} hours ago, over {max_age_hours:g}"))
            continue
        passed.append(backup)
    subject = f"freshness of {len(set(declared))} backup(s), at most {max_age_hours:g} hours old"
    return verdict(subject, passed, failed, unknown)


def _items(body: Any) -> list[Mapping[str, Any]]:
    items = body.get("items") if isinstance(body, dict) else None
    return [item for item in items if isinstance(item, dict)] if isinstance(items, list) else []


def _cursor(body: Any) -> str | None:
    cursor = body.get("next_cursor") if isinstance(body, dict) else None
    return cursor if isinstance(cursor, str) and cursor else None


async def backup_freshness_check(args: BackupFreshnessCheckInput, ctx: ToolContext) -> BackupFreshnessCheckOutput:
    base = ctx.config.string("BACKUP_API_URL").rstrip("/")
    max_age_hours = float(ctx.config.number("MAX_AGE_HOURS"))
    headers: dict[str, str] = {}
    if ctx.secrets.has("BACKUP_API_TOKEN"):
        headers["authorization"] = f"Bearer {ctx.secrets.get('BACKUP_API_TOKEN')}"
    await ctx.progress(0.1, "listing backups")
    paged = await ctx.http.paginate(
        f"{base}/api/v1/backups",
        items=_items,
        next=NextCursor(param="cursor", cursor=_cursor),
        request=HttpRequest(headers=headers),
    )
    last_success = {str(item["id"]): _parse_time(item.get("last_success_at")) for item in paged.items if "id" in item}
    result = freshness_verdict(args.backups, last_success, max_age_hours, datetime.now(UTC))
    return BackupFreshnessCheckOutput(
        **ctx.envelope(result.subject, urlsplit(base).netloc, complete=paged.complete).model_dump(),
        max_age_hours=max_age_hours,
        verdict=result,
    )


DEMO_HOURS_AGO: dict[str, float | None] = {"orders-db": 3, "billing-db": 49, "media-bucket": None}
"""Fixture mode's backup API: hours since the last successful run, None for a backup that never succeeded."""


def backup_freshness_check_fixture(args: BackupFreshnessCheckInput, ctx: ToolContext) -> BackupFreshnessCheckOutput:
    now = datetime.now(UTC)
    max_age_hours = float(ctx.config.number("MAX_AGE_HOURS"))
    last_success = {
        backup: None if hours is None else now - timedelta(hours=hours) for backup, hours in DEMO_HOURS_AGO.items()
    }
    result = freshness_verdict(args.backups, last_success, max_age_hours, now)
    return BackupFreshnessCheckOutput(
        **ctx.envelope(result.subject, "fixture", complete=True).model_dump(),
        max_age_hours=max_age_hours,
        verdict=result,
    )


plugin = define_plugin(
    name="backup-freshness",
    version="0.1.0",
    description="Answers whether the declared backups had a successful run recently enough.",
    tools=[
        define_tool(
            name="backup_freshness_check",
            title="Check backup freshness",
            description=(
                "Answers whether every given backup had a successful run within MAX_AGE_HOURS, as the backup API "
                "reports it, with the stale and unknown ones and the reason for each."
            ),
            tier="read",
            idempotent=True,
            timeout_seconds=30,
            input=BackupFreshnessCheckInput,
            output=BackupFreshnessCheckOutput,
            examples=[
                ToolExample(
                    arguments={"backups": ["orders-db", "billing-db"]},
                    description="Two database backups that must be fresh.",
                )
            ],
            handler=backup_freshness_check,
        ),
    ],
    secrets=[
        SecretDeclaration(
            name="BACKUP_API_TOKEN",
            description="Bearer token of the backup API. Leave unset when the API needs none.",
            optional=True,
        )
    ],
    config=[
        ConfigDeclaration(
            name="BACKUP_API_URL",
            description="Base URL of the backup API, such as https://backups.example.com. Its host must be in egress.",
            type="string",
            required=True,
        ),
        ConfigDeclaration(
            name="MAX_AGE_HOURS",
            description="The oldest a last successful run may be, in hours, for the backup to count as fresh.",
            type="number",
            default=26,
        ),
    ],
    egress=["backups.example.com"],
    fixtures={"backup_freshness_check": backup_freshness_check_fixture},
)

# No argument serves MCP. `manifest [file]` writes plugin.yaml. Tests import `plugin` without serving it.
if __name__ == "__main__":
    plugin.run()
