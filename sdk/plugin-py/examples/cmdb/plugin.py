"""The cmdb example plugin: a read and an approved change against a CMDB.

The port of `sdk/plugin-ts/examples/cmdb/plugin.ts`: the same tools, manifest, CMDB calls and fixtures.
`uv run plugin.py manifest` writes plugin.yaml; `uv run plugin.py` serves. CMDB_URL (a setting) is the
CMDB's base URL, CMDB_TOKEN (a secret) its bearer token. ALEX_PLUGIN_FIXTURES=1 serves the fixtures below
instead. README.md has the rest.
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from typing import Any

from pydantic import BaseModel, Field

from alex_plugin import (
    CallerSetting,
    ConfigDeclaration,
    LogSink,
    Plugin,
    SecretDeclaration,
    ToolContext,
    ToolExample,
    ToolRefusal,
    define_plugin,
    define_tool,
    require_approval,
)
from alex_plugin.log import stdout_sink

DEFAULT_CMDB_URL = "https://cmdb.example.com"

_SERVICE_NAME = Field(
    pattern=r"^[a-z0-9-]{1,63}$",
    description="Service name as the CMDB spells it: lower-case letters, digits and dashes.",
)


def _cmdb_url(ctx: ToolContext, path: str) -> str:
    return ctx.config.string("CMDB_URL").rstrip("/") + path


def _headers(ctx: ToolContext) -> dict[str, str]:
    return {"authorization": f"Bearer {ctx.secrets.get('CMDB_TOKEN')}", "x-request-id": ctx.call_id}


class Owner(BaseModel):
    team: str
    email: str
    on_call: str
    tier: str


class ServiceOwnerFindInput(BaseModel):
    service: str = _SERVICE_NAME


class ServiceOwnerFindOutput(BaseModel):
    service: str
    found: bool = Field(description="False when the CMDB has no such service; owner is then null.")
    owner: Owner | None = None
    source: str = Field(description="The CMDB that answered, or fixture.")
    asked_by: str


class ChangeTicketCreateInput(BaseModel):
    service: str = _SERVICE_NAME
    summary: str = Field(min_length=5, max_length=200, description="What will change, in one line.")


class ChangeTicketCreateOutput(BaseModel):
    ticket_id: str
    status: str
    service: str
    requested_by: str
    approval_id: str


async def service_owner_find(args: ServiceOwnerFindInput, ctx: ToolContext) -> ServiceOwnerFindOutput:
    source = ctx.config.string("CMDB_URL")
    answer = await ctx.http.request(_cmdb_url(ctx, f"/api/v1/services/{args.service}"), headers=_headers(ctx))
    if answer.status == 404:
        return ServiceOwnerFindOutput(service=args.service, found=False, source=source, asked_by=ctx.caller.sub)
    if not answer.ok:
        raise ToolRefusal("upstream_status", f"the CMDB answered HTTP {answer.status} for service {args.service}")
    body = answer.json()
    owner = Owner(
        team=str(body.get("owner_team")),
        email=str(body.get("owner_email")),
        on_call=str(body.get("on_call")),
        tier=str(body.get("tier")),
    )
    return ServiceOwnerFindOutput(service=args.service, found=True, owner=owner, source=source, asked_by=ctx.caller.sub)


async def change_ticket_create(args: ChangeTicketCreateInput, ctx: ToolContext) -> ChangeTicketCreateOutput:
    approval_id = require_approval(ctx)
    created = await ctx.http.send_json(
        "POST",
        _cmdb_url(ctx, "/api/v1/change-tickets"),
        {"service": args.service, "summary": args.summary, "requested_by": ctx.caller.sub, "approval_id": approval_id},
        headers=_headers(ctx),
    )
    return ChangeTicketCreateOutput(
        ticket_id=str(created.get("id")),
        status=str(created.get("status")),
        service=args.service,
        requested_by=ctx.caller.sub,
        approval_id=approval_id,
    )


def _service_owner_fixture(args: ServiceOwnerFindInput, ctx: ToolContext) -> dict[str, Any]:
    return {
        "service": args.service,
        "found": True,
        "owner": {
            "team": "payments",
            "email": "payments@example.com",
            "on_call": "olena@example.com",
            "tier": "tier-1",
        },
        "source": "fixture",
        "asked_by": ctx.caller.sub,
    }


def _change_ticket_fixture(args: ChangeTicketCreateInput, ctx: ToolContext) -> dict[str, Any]:
    return {
        "ticket_id": "CHG-0001",
        "status": "new",
        "service": args.service,
        "requested_by": ctx.caller.sub,
        "approval_id": require_approval(ctx),
    }


def create_cmdb_plugin(
    *,
    caller: CallerSetting | None = None,
    env: Mapping[str, str] | None = None,
    log_sink: LogSink = stdout_sink,
) -> Plugin:
    """The plugin; `caller`, `env` and `log_sink` go to define_plugin unchanged."""
    return define_plugin(
        name="acme-cmdb",
        version="0.2.0",
        tools=[
            define_tool(
                name="service_owner_find",
                title="Find the owner of a service",
                description=(
                    "Finds who owns a service in the CMDB: the team, its mailbox, the person on call and the tier."
                ),
                tier="read",
                idempotent=True,
                input=ServiceOwnerFindInput,
                output=ServiceOwnerFindOutput,
                examples=[ToolExample(arguments={"service": "checkout"}, description="Who owns the checkout service.")],
                handler=service_owner_find,
            ),
            define_tool(
                name="change_ticket_create",
                title="Open a change ticket",
                description="Opens a change ticket for a service in the CMDB, on behalf of the caller.",
                tier="change",
                input=ChangeTicketCreateInput,
                output=ChangeTicketCreateOutput,
                examples=[
                    ToolExample(
                        arguments={"service": "checkout", "summary": "Raise the pod limit to 12"},
                        description="A change ticket for the checkout service.",
                    )
                ],
                handler=change_ticket_create,
            ),
        ],
        secrets=[SecretDeclaration(name="CMDB_TOKEN", description="Bearer token of the CMDB API.")],
        config=[
            ConfigDeclaration(
                name="CMDB_URL",
                description="Base URL of the CMDB API. Its host must be in egress.",
                type="string",
                default=DEFAULT_CMDB_URL,
            )
        ],
        egress=["cmdb.example.com"],
        fixtures={"service_owner_find": _service_owner_fixture, "change_ticket_create": _change_ticket_fixture},
        caller=caller,
        env=env,
        log_sink=log_sink,
    )


# CMDB_PLUGIN_CALLER=insecure-dev serves without checking caller tokens, on loopback only: for a dev
# install on the same host that does not sign caller tokens yet. Alex still gates the change.
plugin = create_cmdb_plugin(caller="insecure-dev" if os.environ.get("CMDB_PLUGIN_CALLER") == "insecure-dev" else None)

if __name__ == "__main__":
    plugin.run()
