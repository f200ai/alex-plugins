"""maintenance-window: lists maintenance windows and creates one once a person has approved it.

`maintenance_window_list` (tier read) reads the maintenance API at MAINTENANCE_API_URL through ctx.http, page by
page. `maintenance_window_create` (tier change, so default_access ask) creates a window: Alex holds the call
until a person approves it and only then calls the plugin, with the approval id in the caller token. The
handler still refuses a call without one (require_approval), so the plugin never acts on an unapproved call.
MAINTENANCE_API_TOKEN (a secret) is sent as a bearer token.

`uv run plugin.py` serves MCP on $PORT. `uv run plugin.py manifest` writes plugin.yaml from this definition.
"""

from collections.abc import Mapping
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import urlsplit

from alex_plugin import (
    ConfigDeclaration,
    Envelope,
    HttpRequest,
    NextCursor,
    SecretDeclaration,
    ToolContext,
    ToolExample,
    ToolRefusal,
    define_plugin,
    define_tool,
    require_approval,
)
from pydantic import AwareDatetime, BaseModel, Field

DEFAULT_MAINTENANCE_API_URL = "https://maintenance.example.com"
SERVICE_PATTERN = r"^[a-z0-9][a-z0-9-]{0,62}$"


class MaintenanceWindow(BaseModel):
    id: str
    service: str
    starts_at: str
    ends_at: str
    reason: str


class MaintenanceWindowListInput(BaseModel):
    service: str | None = Field(
        default=None, pattern=SERVICE_PATTERN, description="Only the windows of this service; every service if unset."
    )


class MaintenanceWindowListOutput(Envelope):
    count: int
    windows: list[MaintenanceWindow]


class MaintenanceWindowCreateInput(BaseModel):
    service: str = Field(pattern=SERVICE_PATTERN, description="Service name: lower-case letters, digits and dashes.")
    starts_at: AwareDatetime = Field(description="Start of the window, ISO 8601 with a time zone.")
    duration_minutes: int = Field(ge=5, le=1440, description="Length of the window in minutes, 5 to 1440.")
    reason: str = Field(min_length=5, max_length=200, description="Why the window is needed, in one line.")


class MaintenanceWindowCreateOutput(BaseModel):
    window_id: str
    service: str
    starts_at: str
    ends_at: str
    requested_by: str
    approval_id: str


def _iso(moment: datetime) -> str:
    return moment.astimezone(UTC).isoformat().replace("+00:00", "Z")


def api_base(ctx: ToolContext) -> str:
    return ctx.config.string("MAINTENANCE_API_URL").rstrip("/")


def _auth(ctx: ToolContext) -> dict[str, str]:
    return {"authorization": f"Bearer {ctx.secrets.get('MAINTENANCE_API_TOKEN')}"}


def _window(item: Mapping[str, Any]) -> MaintenanceWindow | None:
    fields = ("id", "service", "starts_at", "ends_at")
    if not all(isinstance(item.get(name), str) and item[name] for name in fields):
        return None
    reason = item.get("reason")
    return MaintenanceWindow(
        id=item["id"],
        service=item["service"],
        starts_at=item["starts_at"],
        ends_at=item["ends_at"],
        reason=reason if isinstance(reason, str) else "",
    )


def _items(body: Any) -> list[Mapping[str, Any]]:
    items = body.get("items") if isinstance(body, dict) else None
    return [item for item in items if isinstance(item, dict)] if isinstance(items, list) else []


def _cursor(body: Any) -> str | None:
    cursor = body.get("next_cursor") if isinstance(body, dict) else None
    return cursor if isinstance(cursor, str) and cursor else None


def sorted_windows(windows: list[MaintenanceWindow]) -> list[MaintenanceWindow]:
    return sorted(windows, key=lambda window: (window.starts_at, window.id))


def _subject(service: str | None) -> str:
    return f"maintenance windows of {service}" if service else "maintenance windows of every service"


async def maintenance_window_list(args: MaintenanceWindowListInput, ctx: ToolContext) -> MaintenanceWindowListOutput:
    base = api_base(ctx)
    paged = await ctx.http.paginate(
        f"{base}/api/v1/windows",
        items=_items,
        next=NextCursor(param="cursor", cursor=_cursor),
        request=HttpRequest(headers=_auth(ctx), query={"service": args.service}),
    )
    windows = sorted_windows([window for item in paged.items if (window := _window(item)) is not None])
    return MaintenanceWindowListOutput(
        **ctx.envelope(_subject(args.service), urlsplit(base).netloc, complete=paged.complete).model_dump(),
        count=len(windows),
        windows=windows,
    )


async def maintenance_window_create(
    args: MaintenanceWindowCreateInput, ctx: ToolContext
) -> MaintenanceWindowCreateOutput:
    approval_id = require_approval(ctx)
    starts_at = _iso(args.starts_at)
    ends_at = _iso(args.starts_at + timedelta(minutes=args.duration_minutes))
    created = await ctx.http.send_json(
        "POST",
        f"{api_base(ctx)}/api/v1/windows",
        {
            "service": args.service,
            "starts_at": starts_at,
            "ends_at": ends_at,
            "reason": args.reason,
            "requested_by": ctx.caller.sub,
            "approval_id": approval_id,
        },
        headers={**_auth(ctx), "idempotency-key": ctx.call_id},
    )
    if not isinstance(created, dict) or not created.get("id"):
        raise ToolRefusal("upstream_status", "the maintenance API answered without a window id")
    return MaintenanceWindowCreateOutput(
        window_id=str(created["id"]),
        service=args.service,
        starts_at=starts_at,
        ends_at=ends_at,
        requested_by=ctx.caller.sub,
        approval_id=approval_id,
    )


DEMO_WINDOWS = [
    MaintenanceWindow(
        id="mw-102",
        service="search",
        starts_at="2027-01-09T01:00:00Z",
        ends_at="2027-01-09T02:00:00Z",
        reason="Reindex",
    ),
    MaintenanceWindow(
        id="mw-101",
        service="billing",
        starts_at="2027-01-05T02:00:00Z",
        ends_at="2027-01-05T03:30:00Z",
        reason="Database minor version upgrade",
    ),
]
"""Fixture mode's maintenance API."""


def maintenance_window_list_fixture(args: MaintenanceWindowListInput, ctx: ToolContext) -> MaintenanceWindowListOutput:
    windows = sorted_windows([w for w in DEMO_WINDOWS if args.service is None or w.service == args.service])
    return MaintenanceWindowListOutput(
        **ctx.envelope(_subject(args.service), "fixture", complete=True).model_dump(),
        count=len(windows),
        windows=windows,
    )


def maintenance_window_create_fixture(
    args: MaintenanceWindowCreateInput, ctx: ToolContext
) -> MaintenanceWindowCreateOutput:
    return MaintenanceWindowCreateOutput(
        window_id="mw-0001",
        service=args.service,
        starts_at=_iso(args.starts_at),
        ends_at=_iso(args.starts_at + timedelta(minutes=args.duration_minutes)),
        requested_by=ctx.caller.sub,
        approval_id=require_approval(ctx),
    )


plugin = define_plugin(
    name="maintenance-window",
    version="0.1.0",
    description="Lists maintenance windows and creates one after a person approves it.",
    tools=[
        define_tool(
            name="maintenance_window_list",
            title="List maintenance windows",
            description=(
                "Lists the maintenance windows the maintenance API knows, for one service or all, sorted by start, "
                "with their count and whether the listing is complete."
            ),
            tier="read",
            idempotent=True,
            timeout_seconds=30,
            input=MaintenanceWindowListInput,
            output=MaintenanceWindowListOutput,
            examples=[ToolExample(arguments={"service": "billing"}, description="The windows of the billing service.")],
            handler=maintenance_window_list,
        ),
        define_tool(
            name="maintenance_window_create",
            title="Create a maintenance window",
            description=(
                "Creates a maintenance window for a service, on behalf of the caller, once a person has approved "
                "the call. A repeat creates a second window."
            ),
            tier="change",
            idempotent=False,
            timeout_seconds=30,
            input=MaintenanceWindowCreateInput,
            output=MaintenanceWindowCreateOutput,
            examples=[
                ToolExample(
                    arguments={
                        "service": "billing",
                        "starts_at": "2027-01-05T02:00:00Z",
                        "duration_minutes": 90,
                        "reason": "Database minor version upgrade",
                    },
                    description="A 90-minute window for the billing service.",
                )
            ],
            handler=maintenance_window_create,
        ),
    ],
    secrets=[SecretDeclaration(name="MAINTENANCE_API_TOKEN", description="Bearer token of the maintenance API.")],
    config=[
        ConfigDeclaration(
            name="MAINTENANCE_API_URL",
            description="Base URL of the maintenance API. Its host must be in egress.",
            type="string",
            default=DEFAULT_MAINTENANCE_API_URL,
        ),
    ],
    egress=["maintenance.example.com"],
    # ALEX_PLUGIN_FIXTURES=1 serves these instead of the handlers. The change fixture still asks for the approval.
    fixtures={
        "maintenance_window_list": maintenance_window_list_fixture,
        "maintenance_window_create": maintenance_window_create_fixture,
    },
)

# No argument serves MCP. `manifest [file]` writes plugin.yaml. Tests import `plugin` without serving it.
if __name__ == "__main__":
    plugin.run()
