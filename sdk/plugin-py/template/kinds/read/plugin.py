"""The plugin: one file that defines the tools and serves them.

`uv run plugin.py` serves MCP on $PORT. `uv run plugin.py manifest` writes plugin.yaml from this definition.
"""

from alex_plugin import ToolContext, ToolExample, define_plugin, define_tool
from pydantic import BaseModel, Field


class StatusGetInput(BaseModel):
    service: str = Field(min_length=1, description="Service name.")


class StatusGetOutput(BaseModel):
    service: str
    healthy: bool
    checked_by: str


def status_get(args: StatusGetInput, ctx: ToolContext) -> StatusGetOutput:
    return StatusGetOutput(service=args.service, healthy=True, checked_by=ctx.caller.sub)


def status_get_fixture(args: StatusGetInput, ctx: ToolContext) -> StatusGetOutput:
    return StatusGetOutput(service=args.service, healthy=True, checked_by=ctx.caller.sub)


plugin = define_plugin(
    name="my-plugin",
    version="0.1.0",
    description="Replace with one line on what this plugin does.",
    tools=[
        define_tool(
            name="status_get",
            title="Get the status of a service",
            description="Returns the status of a service and who asked for it.",
            tier="read",
            idempotent=True,
            input=StatusGetInput,
            output=StatusGetOutput,
            examples=[ToolExample(arguments={"service": "billing"}, description="The status of the billing service.")],
            handler=status_get,
        ),
    ],
    # ALEX_PLUGIN_FIXTURES=1 serves these instead of the handlers; `alex plugin test` turns it on when fixtures/ has
    # files.
    fixtures={"status_get": status_get_fixture},
)

# No argument serves MCP. `manifest [file]` writes plugin.yaml. Tests import `plugin` without serving it.
if __name__ == "__main__":
    plugin.run()
