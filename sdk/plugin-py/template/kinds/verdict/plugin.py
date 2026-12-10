"""The plugin: one verdict tool.

It answers a yes/no question with the partition behind it: what passed, what failed and what could not be
read (unknown counts as not ok). The rule is code, never a model. `uv run plugin.py` serves MCP on $PORT.
`uv run plugin.py manifest` writes plugin.yaml from this definition.
"""

from collections.abc import Sequence

from alex_plugin import ToolContext, ToolExample, Verdict, VerdictItem, define_plugin, define_tool, verdict
from pydantic import BaseModel, Field

MAX_AGE_DAYS = 90


class SecretItem(BaseModel):
    name: str = Field(min_length=1, description="Secret name.")
    rotated_days_ago: int | None = Field(
        default=None, ge=0, description="Days since the last rotation; absent when unknown."
    )


class SecretRotationCheckInput(BaseModel):
    secrets: list[SecretItem] = Field(min_length=1, max_length=500, description="The secrets to check.")


def rotation_verdict(secrets: Sequence[SecretItem], max_age_days: int) -> Verdict:
    """The rule: a secret passes when it was rotated within max_age_days; an unknown age is unknown, not a pass."""
    passed: list[str] = []
    failed: list[VerdictItem] = []
    unknown: list[VerdictItem] = []
    for secret in secrets:
        if secret.rotated_days_ago is None:
            unknown.append(VerdictItem(id=secret.name, reason="the last rotation is not known"))
        elif secret.rotated_days_ago > max_age_days:
            reason = f"rotated {secret.rotated_days_ago} days ago, over {max_age_days}"
            failed.append(VerdictItem(id=secret.name, reason=reason))
        else:
            passed.append(secret.name)
    return verdict(f"rotation of {len(secrets)} secret(s), at most {max_age_days} days", passed, failed, unknown)


def secret_rotation_check(args: SecretRotationCheckInput, _ctx: ToolContext) -> Verdict:
    return rotation_verdict(args.secrets, MAX_AGE_DAYS)


plugin = define_plugin(
    name="my-plugin",
    version="0.1.0",
    description="Replace with one line on what this plugin does.",
    tools=[
        define_tool(
            name="secret_rotation_check",
            title="Check secret rotation",
            description=(
                "Answers whether every given secret was rotated within the allowed age, with the ones that were not."
            ),
            tier="read",
            idempotent=True,
            input=SecretRotationCheckInput,
            output=Verdict,
            examples=[
                ToolExample(
                    arguments={
                        "secrets": [
                            {"name": "db-password", "rotated_days_ago": 12},
                            {"name": "api-key", "rotated_days_ago": 200},
                        ]
                    },
                    description="One secret in time, one overdue.",
                )
            ],
            handler=secret_rotation_check,
        ),
    ],
    # ALEX_PLUGIN_FIXTURES=1 serves these instead of the handlers. The rule needs no upstream, so the fixture runs it.
    fixtures={"secret_rotation_check": secret_rotation_check},
)

# No argument serves MCP. `manifest [file]` writes plugin.yaml. Tests import `plugin` without serving it.
if __name__ == "__main__":
    plugin.run()
