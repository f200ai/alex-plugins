"""The plugin: one change tool.

It runs only through an approval in Alex (require_approval) and is not idempotent: a repeat opens a second
ticket. TICKETS_API_URL (a setting) is the API's base URL, TICKETS_API_TOKEN (a secret) its bearer token.
`uv run plugin.py` serves MCP on $PORT. `uv run plugin.py manifest` writes plugin.yaml from this definition.
"""

from alex_plugin import (
    ConfigDeclaration,
    SecretDeclaration,
    ToolContext,
    ToolExample,
    ToolRefusal,
    define_plugin,
    define_tool,
    require_approval,
)
from pydantic import BaseModel, Field

DEFAULT_TICKETS_API_URL = "https://tickets.example.com"


def api_url(ctx: ToolContext, path: str) -> str:
    return f"{ctx.config.string('TICKETS_API_URL').rstrip('/')}{path}"


class ChangeTicketCreateInput(BaseModel):
    service: str = Field(
        pattern=r"^[a-z0-9-]{1,63}$", description="Service name: lower-case letters, digits and dashes."
    )
    summary: str = Field(min_length=5, max_length=200, description="What will change, in one line.")


class ChangeTicketCreateOutput(BaseModel):
    ticket_id: str
    service: str
    requested_by: str
    approval_id: str


async def change_ticket_create(args: ChangeTicketCreateInput, ctx: ToolContext) -> ChangeTicketCreateOutput:
    approval_id = require_approval(ctx)
    created = await ctx.http.send_json(
        "POST",
        api_url(ctx, "/api/v1/tickets"),
        {"service": args.service, "summary": args.summary, "requested_by": ctx.caller.sub, "approval_id": approval_id},
        headers={"authorization": f"Bearer {ctx.secrets.get('TICKETS_API_TOKEN')}", "idempotency-key": ctx.call_id},
    )
    if not isinstance(created, dict) or created.get("id") is None:
        raise ToolRefusal("upstream_status", "the tickets API answered without a ticket id")
    return ChangeTicketCreateOutput(
        ticket_id=str(created["id"]),
        service=args.service,
        requested_by=ctx.caller.sub,
        approval_id=approval_id,
    )


def change_ticket_create_fixture(args: ChangeTicketCreateInput, ctx: ToolContext) -> ChangeTicketCreateOutput:
    return ChangeTicketCreateOutput(
        ticket_id="CHG-0001", service=args.service, requested_by=ctx.caller.sub, approval_id=require_approval(ctx)
    )


plugin = define_plugin(
    name="my-plugin",
    version="0.1.0",
    description="Replace with one line on what this plugin does.",
    tools=[
        define_tool(
            name="change_ticket_create",
            title="Open a change ticket",
            description="Opens a change ticket for a service, on behalf of the caller, once the change is approved.",
            tier="change",
            idempotent=False,
            input=ChangeTicketCreateInput,
            output=ChangeTicketCreateOutput,
            examples=[
                ToolExample(
                    arguments={"service": "billing", "summary": "Raise the pod limit to 12"},
                    description="A change ticket for the billing service.",
                )
            ],
            handler=change_ticket_create,
        ),
    ],
    secrets=[SecretDeclaration(name="TICKETS_API_TOKEN", description="Bearer token of the tickets API.")],
    config=[
        ConfigDeclaration(
            name="TICKETS_API_URL",
            description="Base URL of the tickets API. Its host must be in egress.",
            type="string",
            default=DEFAULT_TICKETS_API_URL,
        ),
    ],
    egress=["tickets.example.com"],
    # ALEX_PLUGIN_FIXTURES=1 serves these instead of the handlers. A change fixture still asks for the approval.
    fixtures={"change_ticket_create": change_ticket_create_fixture},
)

# No argument serves MCP. `manifest [file]` writes plugin.yaml. Tests import `plugin` without serving it.
if __name__ == "__main__":
    plugin.run()
