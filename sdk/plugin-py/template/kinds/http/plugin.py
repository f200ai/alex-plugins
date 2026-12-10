"""The plugin: one read tool over an HTTPS API.

STATUS_API_URL (a setting) is the API's base URL, STATUS_API_TOKEN (a secret) its bearer token; every host
called is in egress. `uv run plugin.py` serves MCP on $PORT. `uv run plugin.py manifest` writes plugin.yaml
from this definition.
"""

from urllib.parse import urlsplit

from alex_plugin import (
    ConfigDeclaration,
    Envelope,
    SecretDeclaration,
    ToolContext,
    ToolExample,
    define_plugin,
    define_tool,
)
from pydantic import BaseModel, Field

DEFAULT_STATUS_API_URL = "https://status.example.com"


def api_url(ctx: ToolContext, path: str) -> str:
    return f"{ctx.config.string('STATUS_API_URL').rstrip('/')}{path}"


class ServiceStatusGetInput(BaseModel):
    service: str = Field(
        pattern=r"^[a-z0-9-]{1,63}$", description="Service name: lower-case letters, digits and dashes."
    )


class ServiceStatusGetOutput(Envelope):
    service: str
    healthy: bool
    status: str


async def service_status_get(args: ServiceStatusGetInput, ctx: ToolContext) -> ServiceStatusGetOutput:
    await ctx.progress(0.1, "asking the status API")
    body = await ctx.http.get_json(
        api_url(ctx, f"/api/v1/services/{args.service}/status"),
        headers={"authorization": f"Bearer {ctx.secrets.get('STATUS_API_TOKEN')}"},
    )
    status = str(body.get("status") or "unknown") if isinstance(body, dict) else "unknown"
    source = urlsplit(api_url(ctx, "/")).netloc
    return ServiceStatusGetOutput(
        **ctx.envelope(f"service {args.service}", source, complete=True).model_dump(),
        service=args.service,
        healthy=status == "ok",
        status=status,
    )


def service_status_get_fixture(args: ServiceStatusGetInput, ctx: ToolContext) -> ServiceStatusGetOutput:
    return ServiceStatusGetOutput(
        **ctx.envelope(f"service {args.service}", "fixture", complete=True).model_dump(),
        service=args.service,
        healthy=True,
        status="ok",
    )


plugin = define_plugin(
    name="my-plugin",
    version="0.1.0",
    description="Replace with one line on what this plugin does.",
    tools=[
        define_tool(
            name="service_status_get",
            title="Get the status of a service",
            description="Returns the status of a service as the status API reports it, with the source and its age.",
            tier="read",
            idempotent=True,
            input=ServiceStatusGetInput,
            output=ServiceStatusGetOutput,
            examples=[ToolExample(arguments={"service": "billing"}, description="The status of the billing service.")],
            handler=service_status_get,
        ),
    ],
    secrets=[SecretDeclaration(name="STATUS_API_TOKEN", description="Bearer token of the status API.")],
    config=[
        ConfigDeclaration(
            name="STATUS_API_URL",
            description="Base URL of the status API. Its host must be in egress.",
            type="string",
            default=DEFAULT_STATUS_API_URL,
        ),
    ],
    egress=["status.example.com"],
    # ALEX_PLUGIN_FIXTURES=1 serves these instead of the handlers; `alex plugin test` turns it on when fixtures/ has
    # files.
    fixtures={"service_status_get": service_status_get_fixture},
)

# No argument serves MCP. `manifest [file]` writes plugin.yaml. Tests import `plugin` without serving it.
if __name__ == "__main__":
    plugin.run()
